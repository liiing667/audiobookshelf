const { expect } = require('chai')

const {
  buildPodcastEpisodeAddedPayload,
  resetPodcastEventSequences,
  withPodcastEventSequence
} = require('../../../server/utils/podcastEpisodeSync')

function createEpisodeJson(id, title, description = 'Episode description') {
  return {
    libraryItemId: 'library-item-1',
    podcastId: 'podcast-1',
    id,
    index: null,
    season: '1',
    episode: String(id.slice(-3)),
    episodeType: 'full',
    title,
    subtitle: `${title} subtitle`,
    description,
    enclosure: {
      url: `https://example.com/podcast/${id}.mp3`,
      type: 'audio/mpeg',
      length: '12345678'
    },
    guid: `guid-${id}`,
    pubDate: 'Wed, 10 Dec 2026 00:00:00 GMT',
    chapters: [],
    audioFile: {
      ino: `ino-${id}`,
      duration: 1800,
      size: 12345678,
      metadata: {
        filename: `${title}.mp3`,
        path: `/podcasts/show/${title}.mp3`,
        relPath: `${title}.mp3`,
        ext: '.mp3',
        format: 'mp3',
        size: 12345678
      }
    },
    audioTrack: {
      ino: `ino-${id}`,
      duration: 1800,
      startOffset: 0,
      title: `${title}.mp3`,
      contentUrl: `/api/items/library-item-1/file/ino-${id}`
    },
    size: 12345678,
    duration: 1800,
    publishedAt: 1796880000000,
    addedAt: 1796880001000,
    updatedAt: 1796880001000
  }
}

function createLibraryItem(episodeCount = 200) {
  const podcastEpisodes = Array.from({ length: episodeCount }, (_, index) => ({
    id: `existing-episode-${String(index + 1).padStart(3, '0')}`
  }))
  return {
    id: 'library-item-1',
    libraryId: 'library-1',
    mediaType: 'podcast',
    size: episodeCount * 12345678,
    media: {
      id: 'podcast-1',
      numEpisodes: episodeCount,
      size: episodeCount * 12345678,
      tags: [],
      podcastEpisodes
    }
  }
}

function wireEventBytes(eventName, data) {
  // Socket.IO v4 sends the event packet as `42["event",data]`; the Engine.IO
  // message frame adds one leading type byte. Count JSON text plus framing.
  const packet = `42${JSON.stringify([eventName, data])}`
  return Buffer.byteLength(`4${packet}`, 'utf8')
}

function wireEventFrame(eventName, data) {
  const packet = `42${JSON.stringify([eventName, data])}`
  return `4${packet}`
}

describe('podcastEpisodeSync', () => {
  beforeEach(() => {
    resetPodcastEventSequences()
  })

  it('builds a complete episode delta without embedding the existing catalog', () => {
    const libraryItem = createLibraryItem(200)
    const episodeJson = createEpisodeJson('new-episode-201', 'New Episode')
    const episode = {
      toOldJSONExpanded: (libraryItemId) => ({ ...episodeJson, libraryItemId })
    }

    const payload = buildPodcastEpisodeAddedPayload(libraryItem, episode, {
      libraryFile: { ino: 'ino-new-episode-201', fileType: 'audio' }
    })

    expect(payload.id).to.equal('new-episode-201')
    expect(payload.title).to.equal('New Episode')
    expect(payload.audioFile.ino).to.equal('ino-new-episode-201')
    expect(payload.audioTrack.contentUrl).to.equal('/api/items/library-item-1/file/ino-new-episode-201')
    expect(payload.protocol).to.equal('abs.podcast-episode-delta/v1')
    expect(payload.eventKind).to.equal('podcast_episode_added')
    expect(payload.sequence).to.equal(1)
    expect(payload.libraryItemId).to.equal('library-item-1')
    expect(payload.libraryId).to.equal('library-1')
    expect(payload.libraryItem.media.numEpisodes).to.equal(200)
    expect(payload.libraryItem.media).to.not.have.property('episodes')
    expect(payload).to.not.have.property('podcastEpisodes')
    expect(payload.libraryFile.ino).to.equal('ino-new-episode-201')
  })

  it('assigns monotonic sequence numbers to lifecycle and update events', () => {
    const libraryItem = createLibraryItem(1)
    const started = withPodcastEventSequence({ id: 'download-1', isFinished: false }, libraryItem.id)
    const added = buildPodcastEpisodeAddedPayload(libraryItem, createEpisodeJson('ep-2', 'Ep 2'))
    const finished = withPodcastEventSequence({ id: 'download-1', isFinished: true }, libraryItem.id)

    expect(started.sequence).to.equal(1)
    expect(added.sequence).to.equal(2)
    expect(finished.sequence).to.equal(3)
    expect([started.sequence, added.sequence, finished.sequence]).to.deep.equal([1, 2, 3])
  })

  it('keeps the full start/update/finish burst for 200 episodes below 128 KiB per connection', () => {
    const libraryItem = createLibraryItem(200)
    const newEpisode = {
      toOldJSONExpanded: () => createEpisodeJson('new-episode-201', 'Episode 201', 'A reasonably detailed episode description.'.repeat(20))
    }

    const events = [
      [
        'task_started',
        {
          id: 'task-download-201',
          action: 'download-podcast-episode',
          data: { libraryId: 'library-1', libraryItemId: 'library-item-1' },
          title: 'Downloading episode',
          titleKey: 'MessageDownloadingEpisode',
          titleSubs: null,
          description: 'Downloading episode "Episode 201".',
          descriptionKey: 'MessageTaskDownloadingEpisodeDescription',
          descriptionSubs: ['Episode 201'],
          error: null,
          errorKey: null,
          errorSubs: null,
          showSuccess: false,
          isFailed: false,
          isFinished: false,
          startedAt: 1796880000000,
          finishedAt: null
        }
      ],
      [
        'episode_download_started',
        withPodcastEventSequence(
          {
            id: 'download-new-201',
            episodeDisplayTitle: 'Episode 201',
            url: 'https://example.com/podcast/new-episode-201.mp3',
            libraryItemId: libraryItem.id,
            libraryId: libraryItem.libraryId,
            isFinished: false,
            failed: false,
            startedAt: 1796880000000,
            createdAt: 1796880000000,
            finishedAt: null
          },
          libraryItem.id
        )
      ],
      [
        'episode_added',
        buildPodcastEpisodeAddedPayload(libraryItem, newEpisode, {
          libraryFile: {
            ino: 'ino-new-episode-201',
            metadata: { filename: 'Episode 201.mp3', path: '/podcasts/show/Episode 201.mp3', size: 12345678 },
            fileType: 'audio'
          }
        })
      ],
      [
        'task_finished',
        {
          id: 'task-download-201',
          action: 'download-podcast-episode',
          data: { libraryId: 'library-1', libraryItemId: 'library-item-1' },
          title: 'Downloading episode',
          titleKey: 'MessageDownloadingEpisode',
          titleSubs: null,
          description: 'Downloading episode "Episode 201".',
          descriptionKey: 'MessageTaskDownloadingEpisodeDescription',
          descriptionSubs: ['Episode 201'],
          error: null,
          errorKey: null,
          errorSubs: null,
          showSuccess: false,
          isFailed: false,
          isFinished: true,
          startedAt: 1796880000000,
          finishedAt: 1796880002500
        }
      ],
      [
        'episode_download_finished',
        withPodcastEventSequence(
          {
            id: 'download-new-201',
            episodeDisplayTitle: 'Episode 201',
            url: 'https://example.com/podcast/new-episode-201.mp3',
            libraryItemId: libraryItem.id,
            libraryId: libraryItem.libraryId,
            isFinished: true,
            failed: false,
            startedAt: 1796880000000,
            createdAt: 1796880000000,
            finishedAt: 1796880002500
          },
          libraryItem.id
        )
      ]
    ]

    const totalBytes = events.reduce((total, [eventName, payload]) => total + wireEventBytes(eventName, payload), 0)
    expect(totalBytes).to.be.lessThan(128 * 1024)

    // Fan-out serialization/dispatch for 21 local connections should be trivial.
    const sockets = Array.from({ length: 21 }, () => ({ emitted: 0 }))
    const startedAt = process.hrtime.bigint()
    for (const socket of sockets) {
      for (const [eventName, payload] of events) {
        socket.emitted += Buffer.byteLength(wireEventFrame(eventName, payload), 'utf8')
      }
    }
    const elapsedMs = Number(process.hrtime.bigint() - startedAt) / 1_000_000
    expect(elapsedMs).to.be.lessThan(500)
    expect(sockets.every((socket) => socket.emitted === totalBytes)).to.equal(true)
  })

  it('includes pruning metadata when an auto download removes an oldest episode', () => {
    const libraryItem = createLibraryItem(3)
    const payload = buildPodcastEpisodeAddedPayload(
      libraryItem,
      { toOldJSONExpanded: () => createEpisodeJson('new-4', 'Episode 4') },
      {
        removedEpisodeIds: ['existing-episode-001'],
        removedLibraryFileInos: ['ino-existing-episode-001']
      }
    )

    expect(payload.removedEpisodeIds).to.deep.equal(['existing-episode-001'])
    expect(payload.removedLibraryFileInos).to.deep.equal(['ino-existing-episode-001'])
  })
})
