const DEFAULT_OUTPUT_SAMPLE_RATE = 48000
const DEFAULT_OUTPUT_CHANNELS = 2
const DEFAULT_AAC_BITRATE = '128k'
const DEFAULT_SEGMENT_LENGTH = 6

function toFiniteNumber(value, fallback = 0) {
  const number = Number(value)
  return Number.isFinite(number) ? number : fallback
}

function getTrackDuration(track) {
  const duration = Number(track?.duration)
  return Number.isFinite(duration) && duration > 0 ? duration : null
}

function getTrackPath(track) {
  return track?.metadata?.path || track?.path || null
}

function orderTracks(tracks) {
  return [...tracks]
    .filter(Boolean)
    .map((track, order) => ({
      track,
      order,
      index: Number.isInteger(Number(track.index)) ? Number(track.index) : order + 1
    }))
    .sort((a, b) => a.index - b.index || a.order - b.order)
    .map((entry) => entry.track)
}

/**
 * Resolve a global audiobook time to one ordered track and the offset inside that track.
 * Track offsets use the same duration coordinates as the client track list.
 *
 * @param {Array<Object>} tracks
 * @param {number} requestedTime
 * @returns {{ orderedTracks: Array<Object>, track: Object, trackOrder: number, trackIndex: number, globalStart: number, globalEnd: number, offsetInTrack: number, duration: number, requestedTime: number, totalDuration: number }}
 */
function resolvePlaybackPosition(tracks, requestedTime) {
  const orderedTracks = orderTracks(tracks)
  if (!orderedTracks.length) {
    throw new Error('Cannot resolve playback position without audio tracks')
  }

  const durations = orderedTracks.map((track) => getTrackDuration(track) || 0)
  const totalDuration = durations.reduce((sum, duration) => sum + duration, 0)
  let time = Math.max(0, toFiniteNumber(requestedTime, 0))
  if (totalDuration > 0) {
    time = Math.min(time, totalDuration)
  }

  let globalStart = 0
  for (let trackOrder = 0; trackOrder < orderedTracks.length; trackOrder++) {
    const duration = durations[trackOrder]
    const globalEnd = globalStart + duration
    const isLastTrack = trackOrder === orderedTracks.length - 1
    const isInside = time >= globalStart && (time < globalEnd || (isLastTrack && time <= globalEnd))

    if (isInside) {
      let offsetInTrack = time - globalStart
      if (duration > 0) {
        offsetInTrack = Math.max(0, Math.min(offsetInTrack, duration))
      }
      return {
        orderedTracks,
        track: orderedTracks[trackOrder],
        trackOrder,
        trackIndex: Number(orderedTracks[trackOrder].index) || trackOrder + 1,
        globalStart,
        globalEnd,
        offsetInTrack,
        duration,
        requestedTime: time,
        totalDuration
      }
    }

    globalStart = globalEnd
  }

  const trackOrder = orderedTracks.length - 1
  const duration = durations[trackOrder]
  return {
    orderedTracks,
    track: orderedTracks[trackOrder],
    trackOrder,
    trackIndex: Number(orderedTracks[trackOrder].index) || trackOrder + 1,
    globalStart: Math.max(0, totalDuration - duration),
    globalEnd: totalDuration,
    offsetInTrack: duration,
    duration,
    requestedTime: time,
    totalDuration
  }
}

function channelLayoutForChannels(channels) {
  return Number(channels) >= 2 ? 'stereo' : 'mono'
}

/**
 * Build one continuous normalized audio graph. Every input is resampled to the same
 * rate and channel layout before concatenation. Resampling changes sample coordinates
 * without changing playback speed or pitch.
 *
 * @param {Array<Object>} tracks
 * @param {number} firstTrackOffset
 * @param {{ sampleRate?: number, channels?: number }} [options]
 * @returns {string}
 */
function buildNormalizedFilterGraph(tracks, firstTrackOffset = 0, options = {}) {
  if (!tracks.length) {
    throw new Error('Cannot build audio filter graph without tracks')
  }

  const sampleRate = toFiniteNumber(options.sampleRate, DEFAULT_OUTPUT_SAMPLE_RATE)
  const channels = toFiniteNumber(options.channels, DEFAULT_OUTPUT_CHANNELS)
  const channelLayout = channelLayoutForChannels(channels)
  const offset = Math.max(0, toFiniteNumber(firstTrackOffset, 0))
  const labels = []

  const chains = tracks.map((track, inputIndex) => {
    const label = `normalized_${inputIndex}`
    labels.push(`[${label}]`)
    const filters = [
      `aresample=${sampleRate}`,
      `aformat=sample_fmts=fltp:sample_rates=${sampleRate}:channel_layouts=${channelLayout}`
    ]

    if (inputIndex === 0 && offset > 0) {
      filters.push(`atrim=start=${offset.toFixed(3)}`)
    }

    filters.push('asetpts=PTS-STARTPTS')
    return `[${inputIndex}:a]${filters.join(',')}[${label}]`
  })

  const concat = `${labels.join('')}concat=n=${tracks.length}:v=0:a=1[concatenated]`
  return [...chains, concat, '[concatenated]asetpts=PTS-STARTPTS[out]'].join(';')
}

function estimateSegmentCount(duration, segmentLength) {
  const length = Math.max(0.1, toFiniteNumber(segmentLength, DEFAULT_SEGMENT_LENGTH))
  return Math.max(1, Math.ceil(Math.max(0, duration) / length))
}

/**
 * Build the ffmpeg argument vector for a precise normalized HLS transcode.
 * The first included track is trimmed at the resolved seek offset, so HLS media time
 * zero corresponds to the requested global position.
 *
 * @param {Object} options
 * @param {Array<Object>} options.tracks
 * @param {number} [options.startTime]
 * @param {number} [options.segmentLength]
 * @param {string} options.playlistPath
 * @param {string} options.segmentFilename
 * @param {number} [options.sampleRate]
 * @param {number} [options.channels]
 * @param {string} [options.bitrate]
 * @param {string} [options.logLevel]
 * @returns {{ args: string[], filterGraph: string, plan: Object }}
 */
function buildHlsTranscodeArgs(options) {
  const {
    tracks,
    startTime = 0,
    segmentLength = DEFAULT_SEGMENT_LENGTH,
    playlistPath,
    segmentFilename,
    sampleRate = DEFAULT_OUTPUT_SAMPLE_RATE,
    channels = DEFAULT_OUTPUT_CHANNELS,
    bitrate = DEFAULT_AAC_BITRATE,
    logLevel = 'error'
  } = options || {}

  if (!playlistPath || !segmentFilename) {
    throw new Error('HLS playlist path and segment filename are required')
  }

  const position = resolvePlaybackPosition(tracks, startTime)
  const includedTracks = position.orderedTracks.slice(position.trackOrder)

  const firstTrackOffset = position.offsetInTrack

  const includedDuration = includedTracks.reduce((sum, track) => sum + (getTrackDuration(track) || 0), 0)
  const filterGraph = buildNormalizedFilterGraph(includedTracks, firstTrackOffset, { sampleRate, channels })

  const args = ['-hide_banner', '-loglevel', String(logLevel), '-y']
  for (const track of includedTracks) {
    const filePath = getTrackPath(track)
    if (!filePath) {
      throw new Error(`Audio track ${track?.index ?? 'unknown'} has no readable path`)
    }
    args.push('-i', filePath)
  }

  args.push(
    '-filter_complex', filterGraph,
    '-map', '[out]',
    '-c:a', 'aac',
    '-profile:a', 'aac_low',
    '-b:a', String(bitrate),
    '-ar', String(sampleRate),
    '-ac', String(channels),
    '-max_muxing_queue_size', '2048',
    '-f', 'hls',
    '-hls_time', String(segmentLength),
    '-hls_segment_type', 'mpegts',
    '-hls_playlist_type', 'vod',
    '-hls_list_size', '0',
    '-hls_allow_cache', '0',
    '-start_number', '0',
    '-hls_segment_filename', segmentFilename,
    playlistPath
  )

  return {
    args,
    filterGraph,
    plan: {
      requestedTime: position.requestedTime,
      baseTime: position.requestedTime,
      firstTrackIndex: position.trackIndex,
      firstTrackOffset,
      includedTracks,
      includedDuration,
      expectedSegmentCount: estimateSegmentCount(includedDuration, segmentLength)
    }
  }
}

module.exports = {
  DEFAULT_OUTPUT_SAMPLE_RATE,
  DEFAULT_OUTPUT_CHANNELS,
  DEFAULT_AAC_BITRATE,
  DEFAULT_SEGMENT_LENGTH,
  resolvePlaybackPosition,
  buildNormalizedFilterGraph,
  buildHlsTranscodeArgs
}
