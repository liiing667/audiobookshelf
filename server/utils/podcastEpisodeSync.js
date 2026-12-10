const sequenceByLibraryItem = new Map()

/**
 * Monotonic ordering token for podcast lifecycle/update events in one library.
 * Socket.IO preserves per-connection emission order; this sequence also lets
 * clients and verifiers detect the intended ordering without buffering events.
 *
 * @param {string} libraryItemId
 * @returns {number}
 */
function nextPodcastEventSequence(libraryItemId) {
  if (!libraryItemId) return 0
  const nextSequence = (sequenceByLibraryItem.get(libraryItemId) || 0) + 1
  sequenceByLibraryItem.set(libraryItemId, nextSequence)
  return nextSequence
}

/**
 * Test helper. Production state is intentionally tiny (one integer per podcast).
 */
function resetPodcastEventSequences() {
  sequenceByLibraryItem.clear()
}

function serializeEpisode(episode, libraryItemId) {
  if (!episode) return null
  if (typeof episode.toOldJSONExpanded === 'function') return episode.toOldJSONExpanded(libraryItemId)
  if (typeof episode.toOldJSON === 'function') return episode.toOldJSON(libraryItemId)
  return episode
}

/**
 * Build the compact completion update for one newly added episode.
 *
 * The payload contains the complete new episode and a minimal item revision
 * reference. It deliberately does not include the other 199 episodes or a full
 * nested LibraryItem, so per-connection bytes remain independent of catalog size.
 *
 * @param {import('../models/LibraryItem')} libraryItem
 * @param {import('../models/PodcastEpisode')|object} episode
 * @param {object} [options]
 * @param {number} [options.sequence]
 * @param {object} [options.libraryFile]
 * @param {string[]} [options.removedEpisodeIds]
 * @param {string[]} [options.removedLibraryFileInos]
 * @returns {object}
 */
function buildPodcastEpisodeAddedPayload(libraryItem, episode, options = {}) {
  const libraryItemId = libraryItem?.id || options.libraryItemId || null
  const episodeJson = serializeEpisode(episode, libraryItemId) || {}
  const episodeCount =
    libraryItem?.media?.numEpisodes ??
    libraryItem?.media?.podcastEpisodes?.length ??
    libraryItem?.media?.episodes?.length ??
    (Array.isArray(episodeJson) ? episodeJson.length : null)

  return {
    ...episodeJson,
    protocol: 'abs.podcast-episode-delta/v1',
    sequence: options.sequence ?? nextPodcastEventSequence(libraryItemId),
    eventKind: 'podcast_episode_added',
    libraryItemId,
    libraryId: libraryItem?.libraryId ?? episodeJson.libraryId ?? null,
    podcastId: libraryItem?.media?.id ?? episodeJson.podcastId ?? null,
    libraryItem: {
      id: libraryItemId,
      libraryId: libraryItem?.libraryId ?? null,
      mediaType: 'podcast',
      size: Number(libraryItem?.size) || 0,
      media: {
        id: libraryItem?.media?.id ?? null,
        numEpisodes: Number(episodeCount) || 0,
        size: Number(libraryItem?.media?.size) || 0
      }
    },
    ...(options.libraryFile ? { libraryFile: options.libraryFile } : {}),
    ...(options.removedEpisodeIds?.length ? { removedEpisodeIds: [...options.removedEpisodeIds] } : {}),
    ...(options.removedLibraryFileInos?.length ? { removedLibraryFileInos: [...options.removedLibraryFileInos] } : {})
  }
}

/**
 * Add an ordering token to an existing download lifecycle payload.
 *
 * @param {object} payload
 * @param {string} libraryItemId
 * @returns {object}
 */
function withPodcastEventSequence(payload, libraryItemId) {
  return {
    ...payload,
    sequence: nextPodcastEventSequence(libraryItemId)
  }
}

module.exports = {
  nextPodcastEventSequence,
  resetPodcastEventSequences,
  buildPodcastEpisodeAddedPayload,
  withPodcastEventSequence
}
