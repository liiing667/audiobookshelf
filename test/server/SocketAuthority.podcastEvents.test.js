const { expect } = require('chai')

const SocketAuthority = require('../../server/SocketAuthority')

function createUser(id, accessibleLibraryIds = [], isAdmin = false) {
  return {
    id,
    username: id,
    type: isAdmin ? 'admin' : 'user',
    isActive: true,
    isAdminOrUp: isAdmin,
    permissions: {
      accessAllLibraries: isAdmin,
      librariesAccessible: accessibleLibraryIds,
      accessAllTags: true
    },
    checkCanAccessLibrary(libraryId) {
      return isAdmin || accessibleLibraryIds.includes(libraryId)
    },
    checkCanAccessLibraryItem(libraryItem) {
      if (!this.checkCanAccessLibrary(libraryItem.libraryId)) return false
      return !libraryItem.media?.explicit || this.permissions.accessExplicitContent
    }
  }
}

function createSocket(id, user) {
  const events = []
  return {
    id,
    user,
    events,
    emit(event, data) {
      events.push({ event, data })
    }
  }
}

describe('SocketAuthority podcast delta delivery', () => {
  let originalClients
  let authorizedSocket
  let unauthorizedSocket
  let adminSocket

  beforeEach(() => {
    originalClients = SocketAuthority.clients
    const authorizedUser = createUser('user-a', ['library-a'])
    const unauthorizedUser = createUser('user-b', ['library-b'])
    const adminUser = createUser('admin', [], true)

    authorizedSocket = createSocket('socket-a', authorizedUser)
    unauthorizedSocket = createSocket('socket-b', unauthorizedUser)
    adminSocket = createSocket('socket-admin', adminUser)

    SocketAuthority.clients = {
      [authorizedSocket.id]: { id: authorizedSocket.id, socket: authorizedSocket, user: authorizedUser },
      [unauthorizedSocket.id]: { id: unauthorizedSocket.id, socket: unauthorizedSocket, user: unauthorizedUser },
      [adminSocket.id]: { id: adminSocket.id, socket: adminSocket, user: adminUser }
    }
  })

  afterEach(() => {
    SocketAuthority.clients = originalClients
  })

  it('delivers compact episode and download events only to entitled sessions in call order', () => {
    const libraryItem = {
      id: 'item-a',
      libraryId: 'library-a',
      mediaType: 'podcast',
      media: { id: 'podcast-a', tags: [], explicit: false }
    }
    const orderedEvents = [
      ['episode_download_started', { id: 'download-1', libraryItemId: 'item-a', sequence: 1 }],
      ['episode_added', { id: 'episode-new', libraryItemId: 'item-a', sequence: 2, protocol: 'abs.podcast-episode-delta/v1' }],
      ['episode_download_finished', { id: 'download-1', libraryItemId: 'item-a', sequence: 3, isFinished: true }]
    ]

    for (const [eventName, payload] of orderedEvents) {
      SocketAuthority.libraryItemPayloadEmitter(eventName, payload, libraryItem)
    }

    expect(authorizedSocket.events.map((event) => event.event)).to.deep.equal([
      'episode_download_started',
      'episode_added',
      'episode_download_finished'
    ])
    expect(authorizedSocket.events.map((event) => event.data.sequence)).to.deep.equal([1, 2, 3])
    expect(adminSocket.events.map((event) => event.event)).to.deep.equal([
      'episode_download_started',
      'episode_added',
      'episode_download_finished'
    ])
    expect(unauthorizedSocket.events).to.have.length(0)
  })

  it('keeps a second library isolated when interleaved completions are emitted', () => {
    const itemA = { id: 'item-a', libraryId: 'library-a', media: { tags: [], explicit: false } }
    const itemB = { id: 'item-b', libraryId: 'library-b', media: { tags: [], explicit: false } }

    SocketAuthority.libraryItemPayloadEmitter('episode_added', { id: 'ep-a-1', libraryItemId: 'item-a' }, itemA)
    SocketAuthority.libraryItemPayloadEmitter('episode_added', { id: 'ep-b-1', libraryItemId: 'item-b' }, itemB)
    SocketAuthority.libraryItemPayloadEmitter('episode_download_finished', { id: 'dl-a', libraryItemId: 'item-a' }, itemA)

    expect(authorizedSocket.events.map((event) => event.data.id)).to.deep.equal(['ep-a-1', 'dl-a'])
    expect(unauthorizedSocket.events.map((event) => event.data.id)).to.deep.equal(['ep-b-1'])
    expect(adminSocket.events.map((event) => event.data.id)).to.deep.equal(['ep-a-1', 'ep-b-1', 'dl-a'])
  })
})
