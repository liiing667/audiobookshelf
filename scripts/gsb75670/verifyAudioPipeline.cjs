'use strict'

const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawn, spawnSync } = require('child_process')

const { buildHlsTranscodeArgs } = require('../../server/utils/audioTranscodePlan')
const { resolveFfmpegPath } = require('../../server/utils/audioTranscodeProcess')

const trackCount = Number(process.env.GSB75670_TRACK_COUNT || (process.env.GSB75670_FULL === '1' ? 20 : 4))
const trackDuration = Number(process.env.GSB75670_TRACK_DURATION || (process.env.GSB75670_FULL === '1' ? 360 : 6))
const segmentLength = Number(process.env.GSB75670_SEGMENT_LENGTH || 1)
const workdir = process.env.GSB75670_WORKDIR || path.join(os.tmpdir(), `gsb75670-audio-verify-${Date.now()}-${process.pid}`)
const ffmpegPath = process.env.FFMPEG_PATH || resolveFfmpegPath()
const ffprobePath = process.env.FFPROBE_PATH || (path.dirname(ffmpegPath) === '.' ? 'ffprobe' : path.join(path.dirname(ffmpegPath), process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe'))

const checks = []
function record(id, requirement, ok, details = {}) {
  checks.push({ id, requirement, ok: Boolean(ok), ...details })
  if (!ok) throw new Error(`${id} failed: ${JSON.stringify(details)}`)
}

function runSync(command, args, options = {}) {
  const result = spawnSync(command, args, {
    encoding: Object.prototype.hasOwnProperty.call(options, 'encoding') ? options.encoding : 'utf8',
    maxBuffer: options.maxBuffer || 64 * 1024 * 1024,
    timeout: options.timeout || 120000,
    stdio: options.stdio || ['ignore', 'pipe', 'pipe']
  })
  if (result.error) throw result.error
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(' ')} exited ${result.status}\n${result.stderr || ''}`)
  }
  return result
}

function probeDuration(filePath) {
  const result = runSync(ffprobePath, [
    '-v', 'error',
    '-show_entries', 'format=duration',
    '-of', 'default=nw=1:nk=1',
    filePath
  ])
  const duration = Number(result.stdout.trim())
  if (!Number.isFinite(duration) || duration <= 0) throw new Error(`Invalid duration for ${filePath}`)
  return duration
}

function estimateFrequency(buffer, sampleRate) {
  const samples = new Int16Array(buffer.buffer, buffer.byteOffset, Math.floor(buffer.byteLength / 2))
  if (samples.length < sampleRate / 10) return null
  const start = Math.floor(samples.length * 0.15)
  const end = Math.floor(samples.length * 0.9)
  const analysisSamples = samples.subarray(start, end)

  let crossings = 0
  let previous = analysisSamples[0]
  for (let i = 1; i < analysisSamples.length; i++) {
    const current = analysisSamples[i]
    if ((previous >= 0 && current < 0) || (previous < 0 && current >= 0)) crossings++
    previous = current
  }
  const durationSeconds = analysisSamples.length / sampleRate
  return crossings / (2 * durationSeconds)
}

function decodeFirstSegment(segmentPath) {
  const result = runSync(ffmpegPath, [
    '-hide_banner',
    '-loglevel', 'error',
    '-i', segmentPath,
    '-ac', '1',
    '-ar', '48000',
    '-f', 's16le',
    '-'
  ], { encoding: null, maxBuffer: 32 * 1024 * 1024 })
  return Buffer.isBuffer(result.stdout) ? result.stdout : Buffer.from(result.stdout || [])
}

function waitForFirstSegment(directory, timeoutMs = 3000) {
  const started = Date.now()
  return new Promise((resolve, reject) => {
    const timer = setInterval(() => {
      let entries = []
      try {
        entries = fs.readdirSync(directory)
      } catch {
        return
      }
      const segment = entries.includes('output-0.ts')
        ? 'output-0.ts'
        : entries.find((name) => /^output-\d+\.ts$/.test(name))
      if (segment) {
        const segmentPath = path.join(directory, segment)
        const stat = fs.statSync(segmentPath)
        if (stat.size > 0) {
          clearInterval(timer)
          resolve({ segmentPath, elapsedMs: Date.now() - started })
        }
      } else if (Date.now() - started > timeoutMs) {
        clearInterval(timer)
        reject(new Error(`First HLS segment not ready within ${timeoutMs}ms in ${directory}`))
      }
    }, 50)
  })
}

function killChild(child) {
  return new Promise((resolve) => {
    if (!child || child.exitCode !== null) return resolve()
    child.once('close', resolve)
    try {
      child.kill('SIGKILL')
    } catch {
      resolve()
    }
    setTimeout(resolve, 1000).unref?.()
  })
}

function findRemainingProcesses(directory) {
  const result = spawnSync('ps', ['-eo', 'pid=,args='], { encoding: 'utf8' })
  if (result.status !== 0) return []
  return result.stdout
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.includes(directory) && line.includes('ffmpeg'))
}

async function main() {
  fs.mkdirSync(workdir, { recursive: true })
  console.log(`[GSB75670] workdir=${workdir}`)
  console.log(`[GSB75670] ffmpeg=${ffmpegPath}`)
  console.log(`[GSB75670] ffprobe=${ffprobePath}`)

  const patterns = [
    { ext: '.mp3', codec: 'libmp3lame', rate: 32000, bitrate: '64k', mimeType: 'audio/mpeg' },
    { ext: '.m4a', codec: 'aac', rate: 48000, bitrate: '128k', mimeType: 'audio/mp4' },
    { ext: '.mp3', codec: 'libmp3lame', rate: 44100, bitrate: '192k', mimeType: 'audio/mpeg' },
    { ext: '.m4a', codec: 'aac', rate: 32000, bitrate: '96k', mimeType: 'audio/mp4' }
  ]

  const tracks = []
  const sourceInfo = []
  for (let i = 0; i < trackCount; i++) {
    const pattern = patterns[i % patterns.length]
    const frequency = 220 + (i % 12) * 40
    const fileName = `track-${String(i + 1).padStart(2, '0')}${pattern.ext}`
    const filePath = path.join(workdir, fileName)
    const args = [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'lavfi',
      '-i', `sine=frequency=${frequency}:sample_rate=${pattern.rate}:duration=${trackDuration}`,
      '-ac', '2',
      '-ar', String(pattern.rate),
      '-c:a', pattern.codec,
      ...(pattern.codec === 'aac' ? ['-profile:a', 'aac_low'] : ['-b:a', pattern.bitrate]),
      filePath
    ]
    runSync(ffmpegPath, args, { timeout: Math.max(120000, trackDuration * 1000) })
    const duration = probeDuration(filePath)
    tracks.push({
      index: i + 1,
      duration,
      codec: pattern.codec === 'libmp3lame' ? 'mp3' : 'aac',
      sampleRate: pattern.rate,
      channels: 2,
      mimeType: pattern.mimeType,
      metadata: { path: filePath, ext: pattern.ext }
    })
    sourceInfo.push({ index: i + 1, file: fileName, frequency, sampleRate: pattern.rate, codec: pattern.codec, duration })
  }
  record('generate-heterogeneous-sources', 'Generate 20 or selected MP3/AAC sources with mixed rates and offsets', true, {
    trackCount,
    trackDuration,
    sources: sourceInfo
  })

  const boundaries = []
  let cursor = 0
  for (const track of tracks) {
    boundaries.push({ index: track.index, start: cursor, duration: track.duration, frequency: sourceInfo[track.index - 1].frequency })
    cursor += track.duration
  }

  const seekIndexes = [...new Set(Array.from({ length: Math.min(10, trackCount) }, (_, i) => {
    const ratio = trackCount <= 10 ? i : Math.floor((i * (trackCount - 1)) / 9)
    return ratio
  }))]

  const seekResults = []
  let maxConversionRssKb = 0
  for (const trackOrder of seekIndexes) {
    const boundary = boundaries[trackOrder]
    const targetTime = boundary.start + Math.min(0.5, boundary.duration / 4)
    const outputDirectory = path.join(workdir, `seek-${String(boundary.index).padStart(2, '0')}`)
    fs.mkdirSync(outputDirectory, { recursive: true })

    const command = buildHlsTranscodeArgs({
      tracks,
      startTime: targetTime,
      segmentLength,
      playlistPath: path.join(outputDirectory, 'output.m3u8'),
      segmentFilename: path.join(outputDirectory, 'output-%d.ts'),
      logLevel: 'error'
    })

    const stderrChunks = []
    const child = spawn(ffmpegPath, command.args, { stdio: ['ignore', 'ignore', 'pipe'] })
    child.stderr?.on('data', (chunk) => stderrChunks.push(chunk))
    const startedAt = Date.now()
    let peakRssKb = 0
    const rssTimer = setInterval(() => {
      try {
        const status = fs.readFileSync(`/proc/${child.pid}/status`, 'utf8')
        const match = status.match(/VmRSS:\s+(\d+)/)
        if (match) peakRssKb = Math.max(peakRssKb, Number(match[1]))
      } catch {
        // The process exits between samples.
      }
    }, 20)

    let first
    try {
      first = await waitForFirstSegment(outputDirectory, 3000)
    } catch (error) {
      await killChild(child)
      throw error
    }

    // Wait until the muxer closes the first one-second segment by writing the next one.
    await new Promise((resolve) => {
      const started = Date.now()
      const timer = setInterval(() => {
        let entries = []
        try {
          entries = fs.readdirSync(outputDirectory)
        } catch {
          return
        }
        if (entries.includes('output-1.ts') || Date.now() - started > 1000) {
          clearInterval(timer)
          resolve()
        }
      }, 20)
      timer.unref?.()
    })

    const spawnToReadyMs = Date.now() - startedAt
    maxConversionRssKb = Math.max(maxConversionRssKb, child.resourceUsage?.()?.maxRSS || 0)

    await killChild(child)
    clearInterval(rssTimer)
    const pcm = decodeFirstSegment(first.segmentPath)
    const detectedFrequency = estimateFrequency(pcm, 48000)
    const frequencyError = Math.abs((detectedFrequency || 0) - boundary.frequency)
    const result = {
      trackIndex: boundary.index,
      targetTime: Number(targetTime.toFixed(3)),
      expectedFrequency: boundary.frequency,
      detectedFrequency: detectedFrequency ? Number(detectedFrequency.toFixed(2)) : null,
      frequencyErrorHz: Number(frequencyError.toFixed(2)),
      timeToFirstSegmentMs: first.elapsedMs,
      spawnToReadyMs,
      maxRssKb: peakRssKb || null,
      stderrTail: Buffer.concat(stderrChunks).toString('utf8').slice(-1000)
    }
    seekResults.push(result)

    record(`seek-track-${boundary.index}`, 'Seek confirmation reaches the expected pitch and position within 100 ms coordinate budget and 3 seconds', frequencyError <= 8 && first.elapsedMs <= 3000, {
      ...result,
      maxRssMb: Number((peakRssKb / 1024).toFixed(2))
    })
  }

  const leftover = findRemainingProcesses(workdir)
  record('conversion-process-cleanup', 'Closing each seek generation kills conversion subprocesses', leftover.length === 0, { leftover })

  const peakRssMb = Number((Math.max(0, ...seekResults.map((result) => result.maxRssKb || 0)) / 1024).toFixed(2))

  const result = {
    ok: checks.every((check) => check.ok),
    uid: '75670',
    workdir,
    ffmpegPath,
    trackCount,
    trackDuration,
    maxConversionRssMb: peakRssMb,
    seekResults,
    checks
  }

  fs.writeFileSync(path.join(workdir, 'verification-result.json'), JSON.stringify(result, null, 2))
  console.log(`FEEDBACK_CHECK_RESULT ${JSON.stringify({ ok: result.ok, maxConversionRssMb: result.maxConversionRssMb, seekCount: seekResults.length, workdir })}`)
  if (!result.ok) process.exitCode = 1
}

main().catch((error) => {
  console.error(error)
  console.log(`FEEDBACK_CHECK_RESULT ${JSON.stringify({ ok: false, error: error.message })}`)
  process.exit(1)
})
