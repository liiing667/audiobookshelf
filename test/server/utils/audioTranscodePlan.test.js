const { expect } = require('chai')

const {
  resolvePlaybackPosition,
  buildNormalizedFilterGraph,
  buildHlsTranscodeArgs
} = require('../../../server/utils/audioTranscodePlan')

function createTrack(index, duration, sampleRate = 32000, codec = 'mp3') {
  return {
    index,
    duration,
    codec,
    sampleRate,
    channels: 2,
    bitRate: 128000,
    metadata: {
      path: `/library/book/track-${index}.${codec === 'aac' ? 'm4a' : 'mp3'}`,
      ext: codec === 'aac' ? '.m4a' : '.mp3'
    }
  }
}

describe('audioTranscodePlan', () => {
  const tracks = [
    createTrack(1, 360, 32000, 'mp3'),
    createTrack(2, 360, 48000, 'aac'),
    createTrack(3, 120, 44100, 'mp3')
  ]

  describe('resolvePlaybackPosition', () => {
    it('maps the start to the first track', () => {
      const position = resolvePlaybackPosition(tracks, 0)
      expect(position.trackIndex).to.equal(1)
      expect(position.offsetInTrack).to.equal(0)
      expect(position.globalStart).to.equal(0)
    })

    it('maps a position inside the first track', () => {
      const position = resolvePlaybackPosition(tracks, 123.456)
      expect(position.trackIndex).to.equal(1)
      expect(position.offsetInTrack).to.be.closeTo(123.456, 1e-9)
    })

    it('selects the next track at an exact boundary', () => {
      const position = resolvePlaybackPosition(tracks, 360)
      expect(position.trackIndex).to.equal(2)
      expect(position.offsetInTrack).to.equal(0)
      expect(position.globalStart).to.equal(360)
    })

    it('maps a chapter position in a later file', () => {
      const position = resolvePlaybackPosition(tracks, 700)
      expect(position.trackIndex).to.equal(2)
      expect(position.offsetInTrack).to.equal(340)
    })

    it('maps the final boundary to the last track', () => {
      const position = resolvePlaybackPosition(tracks, 840)
      expect(position.trackIndex).to.equal(3)
      expect(position.offsetInTrack).to.equal(120)
    })

    it('clamps invalid and over-long times', () => {
      expect(resolvePlaybackPosition(tracks, -10).requestedTime).to.equal(0)
      const position = resolvePlaybackPosition(tracks, 9999)
      expect(position.requestedTime).to.equal(840)
      expect(position.trackIndex).to.equal(3)
    })
  })

  describe('buildNormalizedFilterGraph', () => {
    it('normalizes every input to one sample rate and stereo layout without pitch filters', () => {
      const graph = buildNormalizedFilterGraph(tracks.slice(0, 2), 12.5, {
        sampleRate: 48000,
        channels: 2
      })

      expect(graph).to.contain('[0:a]aresample=48000,aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo')
      expect(graph).to.contain('[1:a]aresample=48000,aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo')
      expect(graph).to.contain('atrim=start=12.500')
      expect(graph).to.contain('concat=n=2:v=0:a=1')
      expect(graph).to.contain('asetpts=PTS-STARTPTS[out]')
      expect(graph).to.not.contain('asetrate')
      expect(graph).to.not.contain('atempo')
    })
  })

  describe('buildHlsTranscodeArgs', () => {
    it('builds a precise normalized AAC HLS command for a later seek', () => {
      const command = buildHlsTranscodeArgs({
        tracks,
        startTime: 400,
        segmentLength: 6,
        playlistPath: '/metadata/streams/session/output.m3u8',
        segmentFilename: '/metadata/streams/session/output-%d.ts'
      })

      expect(command.plan.firstTrackIndex).to.equal(2)
      expect(command.plan.baseTime).to.equal(400)
      expect(command.plan.includedTracks.map((track) => track.index)).to.deep.equal([2, 3])
      expect(command.args.filter((arg) => arg === '-i')).to.have.length(2)
      expect(command.args[command.args.indexOf('-i') + 1]).to.equal(tracks[1].metadata.path)

      expect(command.args).to.include('-filter_complex')
      expect(command.filterGraph).to.contain('atrim=start=40.000')
      expect(command.args).to.include('-c:a')
      expect(command.args[command.args.indexOf('-c:a') + 1]).to.equal('aac')
      expect(command.args).to.include('-ar')
      expect(command.args[command.args.indexOf('-ar') + 1]).to.equal('48000')
      expect(command.args).to.include('-ac')
      expect(command.args[command.args.indexOf('-ac') + 1]).to.equal('2')
      expect(command.args).to.include('-f')
      expect(command.args[command.args.indexOf('-f') + 1]).to.equal('hls')
      expect(command.args).to.include('-hls_time')
      expect(command.args[command.args.indexOf('-hls_time') + 1]).to.equal('6')
      expect(command.args[command.args.length - 1]).to.equal('/metadata/streams/session/output.m3u8')

      expect(command.args).to.not.include('-f concat')
      expect(command.args.join(' ')).to.not.contain('files.txt')
      expect(command.args.join(' ')).to.not.contain('asetrate')
    })

    it('starts from the first track at time zero without a trim', () => {
      const command = buildHlsTranscodeArgs({
        tracks,
        startTime: 0,
        playlistPath: '/tmp/output.m3u8',
        segmentFilename: '/tmp/output-%d.ts'
      })

      expect(command.plan.firstTrackIndex).to.equal(1)
      expect(command.plan.includedTracks).to.have.length(3)
      expect(command.filterGraph).to.not.contain('atrim')
      expect(command.args.filter((arg) => arg === '-i')).to.have.length(3)
    })
  })
})
