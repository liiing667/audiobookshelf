const { expect } = require('chai')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawnSync } = require('child_process')

const { buildHlsTranscodeArgs } = require('../../../server/utils/audioTranscodePlan')
const { resolveFfmpegPath } = require('../../../server/utils/audioTranscodeProcess')

function dominantFrequency(buffer, sampleRate = 48000) {
  const samples = new Int16Array(buffer.buffer, buffer.byteOffset, Math.floor(buffer.byteLength / 2))
  if (samples.length < sampleRate / 10) return null

  const start = Math.floor(samples.length * 0.15)
  const end = Math.floor(samples.length * 0.9)
  const window = samples.subarray(start, end)
  let crossings = 0
  let previous = window[0]
  for (let i = 1; i < window.length; i++) {
    const current = window[i]
    if ((previous >= 0 && current < 0) || (previous < 0 && current >= 0)) crossings++
    previous = current
  }
  return crossings / (2 * (window.length / sampleRate))
}

describe('GSB75670 normalized audio pipeline', function () {
  this.timeout(60000)

  let ffmpegPath
  let ffprobePath
  let workdir

  before(function () {
    ffmpegPath = process.env.FFMPEG_PATH || resolveFfmpegPath()
    const version = spawnSync(ffmpegPath, ['-version'], { encoding: 'utf8' })
    if (version.status !== 0) {
      this.skip()
      return
    }

    ffprobePath = process.env.FFPROBE_PATH
    if (!ffprobePath) {
      const sibling = path.join(path.dirname(ffmpegPath), process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe')
      ffprobePath = fs.existsSync(sibling) ? sibling : 'ffprobe'
    }

    workdir = fs.mkdtempSync(path.join(os.tmpdir(), 'abs-gsb75670-'))
  })

  after(function () {
    if (workdir) fs.rmSync(workdir, { recursive: true, force: true })
  })

  function runFfmpeg(args, options = {}) {
    const result = spawnSync(ffmpegPath, ['-hide_banner', '-loglevel', 'error', '-y', ...args], {
      encoding: Object.prototype.hasOwnProperty.call(options, 'encoding') ? options.encoding : 'utf8',
      maxBuffer: 32 * 1024 * 1024,
      timeout: 30000
    })
    if (result.status !== 0) {
      throw new Error(`ffmpeg failed (${result.status}): ${result.stderr || result.error?.message || ''}`)
    }
    return result
  }

  function probeDuration(filePath) {
    const result = spawnSync(
      ffprobePath,
      ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', filePath],
      { encoding: 'utf8' }
    )
    if (result.status !== 0) throw new Error(result.stderr)
    return Number(result.stdout.trim())
  }

  function decodeFirstSegment(segmentPath) {
    const result = runFfmpeg(['-i', segmentPath, '-ac', '1', '-ar', '48000', '-f', 's16le', '-'], {
      encoding: null
    })
    return Buffer.isBuffer(result.stdout) ? result.stdout : Buffer.from(result.stdout || [])
  }

  it('preserves distinct pitches across mixed sample-rate files and a later track seek', () => {
    const specs = [
      { frequency: 300, rate: 32000, ext: '.mp3', codec: 'libmp3lame', bitrate: '64k' },
      { frequency: 440, rate: 48000, ext: '.m4a', codec: 'aac' },
      { frequency: 560, rate: 44100, ext: '.mp3', codec: 'libmp3lame', bitrate: '192k' },
      { frequency: 660, rate: 32000, ext: '.m4a', codec: 'aac' }
    ]

    const tracks = specs.map((spec, index) => {
      const filePath = path.join(workdir, `track-${index + 1}${spec.ext}`)
      const encodeArgs = [
        '-f', 'lavfi',
        '-i', `sine=frequency=${spec.frequency}:sample_rate=${spec.rate}:duration=2`,
        '-ac', '2',
        '-ar', String(spec.rate),
        '-c:a', spec.codec
      ]
      if (spec.codec === 'aac') encodeArgs.push('-profile:a', 'aac_low')
      else encodeArgs.push('-b:a', spec.bitrate)
      encodeArgs.push(filePath)
      runFfmpeg(encodeArgs)

      return {
        index: index + 1,
        duration: probeDuration(filePath),
        frequency: spec.frequency,
        metadata: { path: filePath, ext: spec.ext }
      }
    })

    const firstOutput = path.join(workdir, 'first-hls')
    fs.mkdirSync(firstOutput, { recursive: true })
    const firstCommand = buildHlsTranscodeArgs({
      tracks: tracks.map(({ frequency, ...track }) => track),
      startTime: 0,
      segmentLength: 1,
      playlistPath: path.join(firstOutput, 'output.m3u8'),
      segmentFilename: path.join(firstOutput, 'output-%d.ts')
    })
    runFfmpeg(firstCommand.args)
    const firstFrequency = dominantFrequency(decodeFirstSegment(path.join(firstOutput, 'output-0.ts')))
    expect(firstFrequency).to.be.closeTo(tracks[0].frequency, 3)
    expect(firstCommand.filterGraph).to.contain('aresample=48000')
    expect(firstCommand.filterGraph).to.not.contain('asetrate')

    const seekTime = tracks[0].duration + tracks[1].duration + 0.2
    const seekOutput = path.join(workdir, 'seek-hls')
    fs.mkdirSync(seekOutput, { recursive: true })
    const seekCommand = buildHlsTranscodeArgs({
      tracks: tracks.map(({ frequency, ...track }) => track),
      startTime: seekTime,
      segmentLength: 1,
      playlistPath: path.join(seekOutput, 'output.m3u8'),
      segmentFilename: path.join(seekOutput, 'output-%d.ts')
    })

    expect(seekCommand.plan.firstTrackIndex).to.equal(3)
    expect(seekCommand.filterGraph).to.contain('atrim=start=0.200')
    runFfmpeg(seekCommand.args)

    const seekFrequency = dominantFrequency(decodeFirstSegment(path.join(seekOutput, 'output-0.ts')))
    expect(seekFrequency).to.be.closeTo(tracks[2].frequency, 3)
  })
})
