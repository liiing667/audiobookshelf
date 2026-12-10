const assert = require('assert')

const SocketAuthority = require('../../server/SocketAuthority')
const TaskManager = require('../../server/managers/TaskManager')

const LIBRARY_A = 'library-a'
const LIBRARY_B = 'library-b'

function createUser(username, accessibleLibraries, isAdmin = false) {
  return {
    username,
    isAdminOrUp: isAdmin,
    checkCanAccessLibrary(libraryId) {
      return isAdmin || accessibleLibraries.includes(libraryId)
    },
    checkCanAccessLibraryItem(libraryItem) {
      return this.checkCanAccessLibrary(libraryItem.libraryId)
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

describe('SocketAuthority library event scoping', () => {
  let originalClients
  let adminSocket
  let userSocket

  beforeEach(() => {
    originalClients = SocketAuthority.clients
    const adminUser = createUser('admin', [], true)
    const userA = createUser('user-a', [LIBRARY_A])
    adminSocket = createSocket('admin-socket', adminUser)
    userSocket = createSocket('user-a-socket', userA)
    SocketAuthority.clients = {
      [adminSocket.id]: { id: adminSocket.id, socket: adminSocket, user: adminUser },
      [userSocket.id]: { id: userSocket.id, socket: userSocket, user: userA }
    }
  })

  afterEach(() => {
    SocketAuthority.clients = originalClients
  })

  it('delivers library events only to users with library access', () => {
    SocketAuthority.libraryEmitter('author_updated', { id: 'author-a', libraryId: LIBRARY_A }, LIBRARY_A)
    SocketAuthority.libraryEmitter('author_updated', { id: 'author-b', libraryId: LIBRARY_B }, LIBRARY_B)

    assert.strictEqual(userSocket.events.length, 1)
    assert.strictEqual(userSocket.events[0].data.id, 'author-a')
    assert.strictEqual(adminSocket.events.length, 2)
  })

  it('routes historical author and series emit calls by payload libraryId', () => {
    const events = [
      ['author_added', { id: 'a1', libraryId: LIBRARY_A }],
      ['author_updated', { id: 'b1', libraryId: LIBRARY_B }],
      ['author_removed', { id: 'a2', libraryId: LIBRARY_A }],
      ['authors_num_books_updated', { libraryId: LIBRARY_A, authors: [] }],
      ['series_added', { id: 's-a1', libraryId: LIBRARY_A }],
      ['series_updated', { id: 's-b1', libraryId: LIBRARY_B }],
      ['series_removed', { id: 's-a2', libraryId: LIBRARY_A }]
    ]

    events.forEach(([event, data]) => SocketAuthority.emitter(event, data))

    assert.deepStrictEqual(
      userSocket.events.map((e) => e.event),
      ['author_added', 'author_removed', 'authors_num_books_updated', 'series_added', 'series_removed']
    )
    assert.deepStrictEqual(
      adminSocket.events.map((e) => e.event),
      events.map(([event]) => event)
    )
    assert.ok(userSocket.events.every((e) => e.data.libraryId === LIBRARY_A))
    assert.strictEqual(adminSocket.events.length, events.length)
  })

  it('preserves sequential order and delivers each event once per socket', () => {
    const sequence = [
      ['author_updated', { id: 'author-a-1', libraryId: LIBRARY_A, seq: 1 }],
      ['author_updated', { id: 'author-b-1', libraryId: LIBRARY_B, seq: 2 }],
      ['series_updated', { id: 'series-a-1', libraryId: LIBRARY_A, seq: 3 }],
      ['item_updated', { id: 'item-a-1', libraryId: LIBRARY_A, seq: 4 }],
      ['author_updated', { id: 'author-a-2', libraryId: LIBRARY_A, seq: 5 }],
      ['series_added', { id: 'series-b-1', libraryId: LIBRARY_B, seq: 6 }]
    ]

    sequence.forEach(([event, data], index) => {
      if (event === 'item_updated') {
        SocketAuthority.libraryItemEmitter(event, {
          ...data,
          media: { tags: [], explicit: false, metadata: {} },
          toOldJSONExpanded() {
            return { ...this }
          }
        })
      } else {
        SocketAuthority.emitter(event, data)
      }
      assert.strictEqual(adminSocket.events.length, index + 1)
    })

    assert.deepStrictEqual(
      userSocket.events.map((e) => e.data.seq),
      [1, 3, 4, 5]
    )
    assert.deepStrictEqual(
      adminSocket.events.map((e) => e.data.seq),
      [1, 2, 3, 4, 5, 6]
    )
    const keys = adminSocket.events.map((e) => `${e.event}:${e.data.id}`)
    assert.strictEqual(new Set(keys).size, keys.length)
  })

  it('fails closed when a library-scoped event lacks ownership', () => {
    SocketAuthority.emitter('author_updated', { name: 'orphan author' })
    SocketAuthority.libraryEmitter('series_updated', { id: 'orphan-series' })

    assert.strictEqual(userSocket.events.length, 0)
    assert.strictEqual(adminSocket.events.length, 0)
  })

  it('scopes library-specific task events and keeps system tasks broadcast', () => {
    const libraryTask = {
      data: { libraryId: LIBRARY_B, libraryItemId: 'item-b' },
      toJSON() {
        return { id: 'task-b', action: 'embed-metadata', data: { ...this.data } }
      }
    }
    const systemTask = {
      data: {},
      toJSON() {
        return { id: 'task-system', action: 'backup', data: {} }
      }
    }

    TaskManager.emitTaskEvent('task_started', libraryTask)
    TaskManager.emitTaskEvent('task_started', systemTask)

    assert.deepStrictEqual(
      userSocket.events.map((e) => e.data.id),
      ['task-system']
    )
    assert.deepStrictEqual(
      adminSocket.events.map((e) => e.data.id),
      ['task-b', 'task-system']
    )
  })

  it('still supports an explicit broad emitter filter for non-library events', () => {
    SocketAuthority.emitter('rss_feed_open', { id: 'feed-a' }, (user) => user.checkCanAccessLibrary(LIBRARY_A))

    assert.strictEqual(userSocket.events.length, 1)
    assert.strictEqual(userSocket.events[0].data.id, 'feed-a')
    assert.strictEqual(adminSocket.events.length, 1)
  })
})
