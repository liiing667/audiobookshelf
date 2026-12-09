const EventEmitter = require('events')
const Path = require('path')
const Logger = require('../Logger')
const SocketAuthority = require('../SocketAuthority')

const fs = require('../libs/fsExtra')

const { buildHlsTranscodeArgs } = require('../utils/audioTranscodePlan')
const { startFfmpeg, killProcess } = require('../utils/audioTranscodeProcess')
const AudioTrack = require('./files/AudioTrack')

class Stream extends EventEmitter {
  constructor(sessionId, streamPath, user, libraryItem, episodeId, startTime, transcodeOptions = {}) {
    super()

    this.id = sessionId
    this.user = user
    /** @type {import('../models/LibraryItem')} */
    this.libraryItem = libraryItem
    this.episodeId = episodeId

    this.transcodeOptions = transcodeOptions

    this.segmentLength = 6
    this.maxSeekBackTime = 30
    this.streamPath = Path.join(streamPath, this.id)
    this.concatFilesPath = Path.join(this.streamPath, 'files.txt')
    this.playlistPath = Path.join(this.streamPath, 'output.m3u8')
    this.finalPlaylistPath = Path.join(this.streamPath, 'final-output.m3u8')
    this.startTime = startTime
    this.baseTime = Number(startTime) || 0

    this.ffmpeg = null
    this.loop = null
    this.isResetting = false
    this.isClientInitialized = false
    this.isTranscodeComplete = false
    this.segmentsCreated = new Set()
    this.furthestSegmentCreated = 0
    this.expectedNumSegments = 0

    this.closed = false
    this.closePromise = null
    this.transcodeGeneration = 0
    this.resetChain = Promise.resolve()
    this.pendingSeekTime = null
    this.firstSegmentPoll = null
    this.playlistTimer = null
    this.playlistUpdateChain = Promise.resolve()
    this.firstSegmentReadyPromise = null
    this.resolveFirstSegmentReady = null
    this.stderrBuffer = ''
  }

  /**
   * @returns {import('../models/PodcastEpisode') | null}
   */
  get episode() {
    if (!this.libraryItem.isPodcast) return null
    return this.libraryItem.media.podcastEpisodes.find((ep) => ep.id === this.episodeId)
  }
  get mediaTitle() {
    return this.libraryItem.media.getPlaybackTitle(this.episodeId)
  }
  get totalDuration() {
    return this.libraryItem.media.getPlaybackDuration(this.episodeId)
  }
  get tracks() {
    return this.libraryItem.getTrackList(this.episodeId)
  }
  get tracksAudioFileType() {
    if (!this.tracks.length) return null
    return this.tracks[0].metadata.ext.slice(1)
  }
  get tracksMimeType() {
    if (!this.tracks.length) return null
    return this.tracks[0].mimeType
  }
  get tracksCodec() {
    if (!this.tracks.length) return null
    return this.tracks[0].codec
  }
  get userToken() {
    return this.user.token
  }
  // Fmp4 does not work on iOS devices: https://github.com/advplyr/audiobookshelf-app/issues/85
  get hlsSegmentType() {
    return 'mpegts'
  }
  get segmentBasename() {
    return 'output-%d.ts'
  }
  get segmentStartNumber() {
    return 0
  }
  get numSegments() {
    if (this.expectedNumSegments > 0) return this.expectedNumSegments
    var numSegs = Math.floor(this.totalDuration / this.segmentLength)
    if (this.totalDuration - numSegs * this.segmentLength > 0) {
      numSegs++
    }
    return numSegs
  }
  get clientPlaylistUri() {
    return `/hls/${this.id}/output.m3u8`
  }

  toJSON() {
    return {
      id: this.id,
      userId: this.user.id,
      libraryItem: this.libraryItem.toOldJSONExpanded(),
      episode: this.episode ? this.episode.toOldJSONExpanded(this.libraryItem.id) : null,
      segmentLength: this.segmentLength,
      playlistPath: this.playlistPath,
      clientPlaylistUri: this.clientPlaylistUri,
      startTime: this.startTime,
      baseTime: this.baseTime,
      segmentStartNumber: this.segmentStartNumber,
      isTranscodeComplete: this.isTranscodeComplete
    }
  }

  /**
   * Missing fragments are normal while a new generation is starting. HLS.js retries
   * them. Explicit bookmark and chapter positioning goes through requestSeek.
   */
  async checkSegmentNumberRequest(segNum) {
    Logger.debug(`[STREAM] Segment #${segNum} requested while resetting=${this.isResetting} complete=${this.isTranscodeComplete}`)
    return false
  }

  async generatePlaylist() {
    await fs.ensureDir(this.streamPath)
    await this.writeBootstrapPlaylist()
    return this.clientPlaylistUri
  }

  async writeBootstrapPlaylist() {
    const bootstrapPlaylist = [
      '#EXTM3U',
      '#EXT-X-VERSION:3',
      `#EXT-X-TARGETDURATION:${this.segmentLength}`,
      '#EXT-X-MEDIA-SEQUENCE:0',
      '#EXT-X-ALLOW-CACHE:NO',
      '#EXT-X-PLAYLIST-TYPE:EVENT',
      ''
    ].join('\n')
    await fs.writeFile(this.playlistPath, bootstrapPlaylist)
  }

  async checkFiles() {
    try {
      var files = await fs.readdir(this.streamPath)
      files.forEach((file) => {
        var extname = Path.extname(file)
        if (extname === '.ts') {
          var basename = Path.basename(file, extname)
          var num_part = basename.split('-')[1]
          var part_num = Number(num_part)
          if (Number.isFinite(part_num)) this.segmentsCreated.add(part_num)
        }
      })

      if (!this.segmentsCreated.size) {
        Logger.warn('No Segments')
        return
      }

      if (this.segmentsCreated.size > 6 && !this.isClientInitialized) {
        this.isClientInitialized = true
        Logger.info(`[STREAM] ${this.id} notifying client that stream is ready`)
        this.clientEmit('stream_open', this.toJSON())
      }

      var chunks = []
      var current_chunk = []
      var last_seg_in_chunk = -1

      var segments = Array.from(this.segmentsCreated).sort((a, b) => a - b)
      var lastSegment = segments[segments.length - 1]
      if (lastSegment > this.furthestSegmentCreated) {
        this.furthestSegmentCreated = lastSegment
      }

      segments.forEach((seg) => {
        if (!current_chunk.length || last_seg_in_chunk + 1 === seg) {
          last_seg_in_chunk = seg
          current_chunk.push(seg)
        } else {
          if (current_chunk.length === 1) chunks.push(current_chunk[0])
          else chunks.push(`${current_chunk[0]}-${current_chunk[current_chunk.length - 1]}`)
          last_seg_in_chunk = seg
          current_chunk = [seg]
        }
      })
      if (current_chunk.length) {
        if (current_chunk.length === 1) chunks.push(current_chunk[0])
        else chunks.push(`${current_chunk[0]}-${current_chunk[current_chunk.length - 1]}`)
      }

      var perc = ((this.segmentsCreated.size * 100) / this.numSegments).toFixed(2) + '%'
      Logger.info('[STREAM-CHECK] Check Files', this.segmentsCreated.size, 'of', this.numSegments, perc, `Furthest Segment: ${this.furthestSegmentCreated}`)
      await this.updateClientPlaylist()

      this.clientEmit('stream_progress', {
        stream: this.id,
        percent: perc,
        chunks,
        numSegments: this.numSegments
      })
    } catch (error) {
      Logger.error('Failed checking files', error)
    }
  }

  startLoop() {
    this.clientEmit('stream_progress', { stream: this.id, chunks: [], numSegments: 0, percent: '0%' })

    clearInterval(this.loop)
    var intervalId = setInterval(() => {
      if (!this.isTranscodeComplete) {
        this.checkFiles()
      } else {
        Logger.info(`[Stream] ${this.mediaTitle} sending stream_ready`)
        this.clientEmit('stream_ready')
        clearInterval(intervalId)
      }
    }, 2000)
    this.loop = intervalId
  }

  async start() {
    return this.startTranscode()
  }

  async removeGeneratedArtifacts() {
    let entries = []
    try {
      entries = await fs.readdir(this.streamPath)
    } catch {
      return
    }

    await Promise.all(
      entries.map(async (name) => {
        const isSegment = /^output-\d+\.ts$/.test(name)
        const isPlaylist = ['output.m3u8', 'output.m3u8.tmp', 'final-output.m3u8', 'files.txt'].includes(name)
        if (!isSegment && !isPlaylist) return
        await fs.remove(Path.join(this.streamPath, name)).catch((error) => {
          Logger.warn(`[STREAM] Failed to remove generated file "${name}"`, error.message)
        })
      })
    )
  }

  handleFfmpegStderr(line) {
    this.stderrBuffer = (this.stderrBuffer + String(line)).slice(-20000)
    String(line)
      .split(/[\r\n]+/)
      .map((entry) => entry.trim())
      .filter(Boolean)
      .forEach((entry) => Logger.info(`[FFMPEG] ${entry}`))
  }

  stopFirstSegmentWatch() {
    if (this.firstSegmentPoll) {
      clearInterval(this.firstSegmentPoll)
      this.firstSegmentPoll = null
    }
  }

  stopPlaylistUpdater() {
    if (this.playlistTimer) {
      clearInterval(this.playlistTimer)
      this.playlistTimer = null
    }
  }

  startPlaylistUpdater(generation) {
    this.stopPlaylistUpdater()
    this.playlistTimer = setInterval(() => {
      this.updateClientPlaylist(generation).catch((error) => {
        Logger.debug(`[STREAM] Playlist update failed: ${error.message}`)
      })
    }, 500)
    this.playlistTimer.unref?.()
  }

  /**
   * The client reads output.m3u8. FFmpeg writes its own final-output.m3u8 because
   * its playlist timing depends on the build and muxer. The server publishes the
   * contiguous segment set as soon as files exist.
   */
  updateClientPlaylist(generation = this.transcodeGeneration) {
    const update = this.playlistUpdateChain.then(() => this.writeClientPlaylist(generation))
    this.playlistUpdateChain = update.catch(() => {})
    return update
  }

  async writeClientPlaylist(generation = this.transcodeGeneration) {
    if (this.closed || generation !== this.transcodeGeneration) return 0

    let entries = []
    try {
      entries = await fs.readdir(this.streamPath)
    } catch {
      return 0
    }

    const segments = entries
      .map((name) => {
        const match = name.match(/^output-(\d+)\.ts$/)
        return match ? Number(match[1]) : null
      })
      .filter((segmentNumber) => Number.isFinite(segmentNumber))
      .sort((a, b) => a - b)

    const isComplete = this.isTranscodeComplete && generation === this.transcodeGeneration
    if (!segments.length) return 0
    // The highest-numbered segment can still be open for writing. Publish only
    // finalized segments while active; completion publishes the final segment.
    const publishedSegments = isComplete ? segments : segments.slice(0, -1)
    const lines = [
      '#EXTM3U',
      '#EXT-X-VERSION:3',
      `#EXT-X-TARGETDURATION:${this.segmentLength}`,
      '#EXT-X-MEDIA-SEQUENCE:0',
      '#EXT-X-ALLOW-CACHE:NO',
      `#EXT-X-PLAYLIST-TYPE:${isComplete ? 'VOD' : 'EVENT'}`
    ]

    for (const segmentNumber of publishedSegments) {
      lines.push(`#EXTINF:${this.segmentLength},`)
      lines.push(`output-${segmentNumber}.ts`)
    }
    if (isComplete) lines.push('#EXT-X-ENDLIST')

    const playlistTempPath = Path.join(this.streamPath, 'output.m3u8.tmp')
    await fs.writeFile(playlistTempPath, `${lines.join('\n')}\n`)
    await fs.move(playlistTempPath, this.playlistPath, { overwrite: true })
    return publishedSegments.length
  }

  watchFirstSegment(generation) {
    this.stopFirstSegmentWatch()
    const startedAt = Date.now()

    this.firstSegmentPoll = setInterval(async () => {
      if (this.closed || generation !== this.transcodeGeneration) {
        this.stopFirstSegmentWatch()
        return
      }

      try {
        const entries = await fs.readdir(this.streamPath)
        const hasSegment = entries.some((name) => /^output-\d+\.ts$/.test(name))
        if (hasSegment) {
          const publishedCount = await this.updateClientPlaylist(generation)
          if (publishedCount > 0) {
            this.stopFirstSegmentWatch()
            const ready = { ready: true, time: this.startTime, baseTime: this.baseTime, generation }
            this.clientEmit('stream_seek_ready', ready)
            this.resolveFirstSegmentReady?.(ready)
          } else if (Date.now() - startedAt > 3000) {
            this.stopFirstSegmentWatch()
            this.resolveFirstSegmentReady?.({ ready: false, reason: 'first finalized segment timeout', generation })
          }
        } else if (Date.now() - startedAt > 3000) {
          this.stopFirstSegmentWatch()
          this.resolveFirstSegmentReady?.({ ready: false, reason: 'first segment timeout', generation })
        }
      } catch (error) {
        Logger.debug(`[STREAM] First segment watch failed: ${error.message}`)
      }
    }, 100)
    this.firstSegmentPoll.unref?.()
  }

  attachProcessEvents(child, generation) {
    child.on('error', (error) => {
      if (this.ffmpeg === child) this.ffmpeg = null
      if (this.closed || this.isResetting || generation !== this.transcodeGeneration) return
      Logger.error('[FFMPEG] Process error', error)
      this.close(error.message)
    })

    child.on('exit', (code, signal) => {
      if (this.ffmpeg === child) this.ffmpeg = null
      this.stopFirstSegmentWatch()
      this.stopPlaylistUpdater()
      clearInterval(this.loop)

      if (this.closed || this.isResetting || generation !== this.transcodeGeneration) return

      if (code === 0) {
        Logger.info('[FFMPEG] Transcoding ended')
        if (!this.isClientInitialized) {
          this.isClientInitialized = true
          Logger.info(`[STREAM] ${this.id} notifying client that stream is ready`)
          this.clientEmit('stream_open', this.toJSON())
        }
        this.isTranscodeComplete = true
        this.updateClientPlaylist(generation).catch((error) => {
          Logger.debug(`[STREAM] Final playlist update failed: ${error.message}`)
        })
        this.clientEmit('stream_ready')
        this.resolveFirstSegmentReady?.({ ready: true, complete: true, generation })
      } else {
        const detail = this.stderrBuffer.slice(-2000)
        const message = `ffmpeg exited with code ${code} signal ${signal}${detail ? `\n${detail}` : ''}`
        Logger.error(`[FFMPEG] Transcode failed: ${message}`)
        this.close(message)
      }
    })
  }

  async startTranscode() {
    if (this.closed) return

    const generation = ++this.transcodeGeneration
    this.stopFirstSegmentWatch()
    this.stderrBuffer = ''
    this.isTranscodeComplete = false
    this.segmentsCreated.clear()
    this.furthestSegmentCreated = 0
    this.expectedNumSegments = 0
    this.firstSegmentReadyPromise = new Promise((resolve) => {
      this.resolveFirstSegmentReady = resolve
    })

    try {
      await fs.ensureDir(this.streamPath)
      await this.removeGeneratedArtifacts()
      await this.writeBootstrapPlaylist()

      const logLevel = process.env.NODE_ENV === 'production' ? 'error' : 'warning'
      const command = buildHlsTranscodeArgs({
        tracks: this.tracks,
        startTime: this.startTime,
        segmentLength: this.segmentLength,
        playlistPath: this.finalPlaylistPath,
        segmentFilename: Path.join(this.streamPath, this.segmentBasename),
        logLevel
      })

      this.baseTime = command.plan.baseTime
      this.expectedNumSegments = command.plan.expectedSegmentCount
      Logger.info(
        `[STREAM] START NORMALIZED TRANSCODE ${this.id} generation=${generation} start=${this.startTime} base=${this.baseTime} ` +
          `tracks=${command.plan.includedTracks.length} segments≈${this.expectedNumSegments}`
      )
      Logger.debug(`[STREAM] FFMPEG ARGS: ${command.args.join(' ')}`)

      const { child } = startFfmpeg(command.args, {
        onStderr: (line) => this.handleFfmpegStderr(line)
      })
      this.ffmpeg = child
      this.attachProcessEvents(child, generation)
      this.startLoop()
      this.startPlaylistUpdater(generation)
      this.watchFirstSegment(generation)

      await new Promise((resolve, reject) => {
        child.once('spawn', resolve)
        child.once('error', reject)
      })
    } catch (error) {
      Logger.error(`[STREAM] Failed to start transcode ${this.id}`, error)
      await this.close(error.message || 'Failed to start transcode')
    }
  }

  async stopCurrentProcess() {
    this.stopFirstSegmentWatch()
    this.stopPlaylistUpdater()
    const child = this.ffmpeg
    if (!child) return
    this.ffmpeg = null
    await killProcess(child, 'SIGKILL', 1000)
  }

  /**
   * Serialize restarts and always use the latest requested time. A seek arriving
   * while a restart is in progress is stored and applied by the next restart.
   */
  reset(time) {
    const target = Math.max(0, Number.isFinite(Number(time)) ? Number(time) : 0)
    this.pendingSeekTime = target
    this.resetChain = this.resetChain.catch(() => {}).then(() => this.runReset(this.pendingSeekTime ?? target))
    return this.resetChain
  }

  async runReset(time) {
    if (this.closed) return
    this.isResetting = true
    try {
      this.startTime = Math.max(0, Number(time) || 0)
      await this.stopCurrentProcess()
      await this.startTranscode()
    } catch (error) {
      Logger.error(`[STREAM] Reset failed for ${this.id}`, error)
      await this.close(error.message)
    } finally {
      this.isResetting = false
    }
  }

  async requestSeek(time) {
    const target = Math.max(0, Number.isFinite(Number(time)) ? Number(time) : 0)
    this.pendingSeekTime = target
    await this.reset(target)

    const readyPromise = this.firstSegmentReadyPromise || Promise.resolve({ ready: false })
    let timeoutTimer = null
    const timeoutPromise = new Promise((resolve) => {
      timeoutTimer = setTimeout(() => resolve({ ready: false, reason: 'first segment timeout' }), 3000)
    })
    const ready = await Promise.race([readyPromise, timeoutPromise])
    clearTimeout(timeoutTimer)

    return {
      ok: Boolean(ready?.ready),
      time: this.startTime,
      baseTime: this.baseTime,
      ready
    }
  }

  async close(errorMessage = null) {
    if (this.closePromise) return this.closePromise

    this.closed = true
    clearInterval(this.loop)
    this.stopFirstSegmentWatch()
    this.stopPlaylistUpdater()

    this.closePromise = (async () => {
      const child = this.ffmpeg
      if (child) {
        this.ffmpeg = null
        await killProcess(child, 'SIGKILL', 1000)
      }

      await fs
        .remove(this.streamPath)
        .then(() => {
          Logger.info('Deleted session data', this.streamPath)
        })
        .catch((err) => {
          Logger.error('Failed to delete session data', err)
        })

      if (errorMessage) {
        this.clientEmit('stream_error', { id: this.id, error: (errorMessage || '').trim() })
      } else {
        this.clientEmit('stream_closed', this.id)
      }

      this.emit('closed')
    })()

    return this.closePromise
  }

  cancelTranscode() {
    this.stopCurrentProcess().catch((error) => {
      Logger.error(`[STREAM] Cancel transcode failed for ${this.id}`, error)
    })
  }

  async waitCancelTranscode() {
    for (let i = 0; i < 20; i++) {
      if (!this.ffmpeg) return true
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    Logger.error('[STREAM] Transcode never closed...')
    return false
  }

  clientEmit(evtName, data) {
    SocketAuthority.clientEmitter(this.user.id, evtName, data)
  }

  getAudioTrack() {
    const newAudioTrack = new AudioTrack()
    newAudioTrack.setFromStream(this.mediaTitle, this.totalDuration, this.clientPlaylistUri, this.startTime)
    return newAudioTrack
  }
}
module.exports = Stream
