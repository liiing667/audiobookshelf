/**
 * Apply a compact podcast `episode_added` socket delta to a locally loaded item.
 *
 * The server sends the complete new episode plus a small item revision instead
 * of resending all episodes. This reducer keeps the editor table and any cached
 * copy consistent without another full API request.
 *
 * @param {object|null|undefined} libraryItem
 * @param {object} payload
 * @returns {object|null|undefined}
 */
export function mergePodcastEpisodeEvent(libraryItem, payload) {
  if (!libraryItem || !payload || typeof payload !== 'object') return libraryItem

  // Legacy event shape: the episode carried a complete expanded libraryItem.
  if (payload.libraryItem?.media?.episodes && payload.libraryItem.id === libraryItem.id) {
    return payload.libraryItem
  }

  const libraryItemId = payload.libraryItemId || payload.libraryItem?.id
  if (libraryItemId !== libraryItem.id) return libraryItem

  const isDeltaEnvelope = payload.protocol === 'abs.podcast-episode-delta/v1' || payload.eventKind === 'podcast_episode_added'
  const episode = payload.episode && typeof payload.episode === 'object' ? payload.episode : isDeltaEnvelope || payload.id ? payload : null
  const removedEpisodeIds = Array.isArray(payload.removedEpisodeIds) ? payload.removedEpisodeIds : []
  const removedLibraryFileInos = Array.isArray(payload.removedLibraryFileInos) ? payload.removedLibraryFileInos : []
  const compactItem = payload.libraryItem && !Array.isArray(payload.libraryItem.media?.episodes) ? payload.libraryItem : null

  const currentMedia = libraryItem.media || {}
  const currentEpisodes = Array.isArray(currentMedia.episodes) ? currentMedia.episodes : []
  let episodes = currentEpisodes.filter((episodeItem) => !removedEpisodeIds.includes(episodeItem.id))

  let normalizedEpisode = episode
  if (isDeltaEnvelope && episode === payload) {
    // Keep the cached episode in the same shape returned by /api/items; the
    // transport envelope fields belong to the socket event, not the episode.
    const {
      protocol: _protocol,
      eventKind: _eventKind,
      sequence: _sequence,
      libraryItem: _libraryItem,
      libraryFile: _libraryFile,
      removedEpisodeIds: _removedEpisodeIds,
      removedLibraryFileInos: _removedLibraryFileInos,
      ...episodeJson
    } = payload
    normalizedEpisode = episodeJson
  }

  if (normalizedEpisode?.id) {
    const existingIndex = episodes.findIndex((episodeItem) => episodeItem.id === episode.id)
    if (existingIndex >= 0) {
      episodes = episodes.slice()
      episodes.splice(existingIndex, 1, normalizedEpisode)
    } else {
      episodes = [...episodes, normalizedEpisode]
    }
  }

  let libraryFiles = Array.isArray(libraryItem.libraryFiles) ? libraryItem.libraryFiles.slice() : []
  if (payload.libraryFile?.ino) {
    const fileIndex = libraryFiles.findIndex((file) => file.ino === payload.libraryFile.ino)
    if (fileIndex >= 0) {
      libraryFiles.splice(fileIndex, 1, payload.libraryFile)
    } else {
      libraryFiles.push(payload.libraryFile)
    }
  }
  if (removedLibraryFileInos.length) {
    libraryFiles = libraryFiles.filter((file) => !removedLibraryFileInos.includes(file.ino))
  }

  const compactMedia = compactItem?.media && typeof compactItem.media === 'object' ? compactItem.media : {}
  const media = {
    ...currentMedia,
    ...compactMedia,
    episodes
  }

  return {
    ...libraryItem,
    ...(compactItem && typeof compactItem.size === 'number' ? { size: compactItem.size } : {}),
    media,
    libraryFiles
  }
}

/**
 * Whether a socket payload is a podcast episode update that this client should merge.
 *
 * @param {object} payload
 * @returns {boolean}
 */
export function isPodcastEpisodeAddedEvent(payload) {
  if (!payload || typeof payload !== 'object') return false
  return (
    payload.protocol === 'abs.podcast-episode-delta/v1' ||
    payload.eventKind === 'podcast_episode_added' ||
    (!!payload.libraryItemId && !!payload.id && (!!payload.audioFile || !!payload.audioTrack || !!payload.title)) ||
    !!(payload.libraryItem?.media?.episodes && (payload.id || payload.episode))
  )
}
