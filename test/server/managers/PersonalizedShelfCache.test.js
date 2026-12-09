const { expect } = require('chai')
const { LRUCache } = require('lru-cache')
const PersonalizedShelfCache = require('../../../server/managers/PersonalizedShelfCache')

describe('PersonalizedShelfCache', () => {
  let cache

  const user = (id, overrides = {}) => ({
    id,
    canAccessExplicitContent: true,
    permissions: { accessAllTags: true },
    extraData: {},
    ...overrides
  })

  beforeEach(() => {
    cache = new PersonalizedShelfCache({
      ttl: 30 * 60 * 1000,
      cache: new LRUCache({
        max: 100,
        maxSize: 10 * 1000 * 1000,
        sizeCalculation: (entry) => entry.serialized.length
      })
    })
  })

  it('caches the loader result and returns an independent clone', async () => {
    let calls = 0
    const loader = async () => {
      calls++
      return [{ id: 'continue-listening', entities: [{ id: 'li-1' }], total: 1 }]
    }
    const key = PersonalizedShelfCache.buildKey('lib-1', user('u1'), [], 10)
    const first = await cache.getOrLoad(key, loader)
    const second = await cache.getOrLoad(key, loader)
    expect(calls).to.equal(1)
    expect(second).to.deep.equal(first)
    expect(second).to.not.equal(first)
    first[0].total = 999
    expect((await cache.getOrLoad(key, loader))[0].total).to.equal(1)
  })

  it('coalesces concurrent loads for the same key (single flight)', async () => {
    let calls = 0
    const loader = () =>
      new Promise((resolve) => {
        calls++
        setTimeout(() => resolve([{ id: 'shelf' }]), 20)
      })
    const key = PersonalizedShelfCache.buildKey('lib-1', user('u1'), [], 10)
    const [a, b] = await Promise.all([cache.getOrLoad(key, loader), cache.getOrLoad(key, loader)])
    expect(calls).to.equal(1)
    expect(a).to.deep.equal(b)
  })

  it('scopes keys by user so progress can never be shared across users', () => {
    const keyA = PersonalizedShelfCache.buildKey('lib-1', user('user-a'), [], 10)
    const keyB = PersonalizedShelfCache.buildKey('lib-1', user('user-b'), [], 10)
    expect(keyA).to.not.equal(keyB)
  })

  it('scopes keys by include, limit and permission-affecting user attributes', () => {
    const base = PersonalizedShelfCache.buildKey('lib-1', user('u1'), ['rssfeed'], 10)
    expect(PersonalizedShelfCache.buildKey('lib-1', user('u1'), [], 10)).to.not.equal(base)
    expect(PersonalizedShelfCache.buildKey('lib-1', user('u1'), ['rssfeed'], 5)).to.not.equal(base)
    const restricted = user('u1', { canAccessExplicitContent: false })
    expect(PersonalizedShelfCache.buildKey('lib-1', restricted, ['rssfeed'], 10)).to.not.equal(base)
  })

  it('normalizes include values (case, whitespace, order, duplicates)', () => {
    const a = PersonalizedShelfCache.buildKey('lib-1', user('u1'), ['rssfeed', 'share'], 10)
    const b = PersonalizedShelfCache.buildKey('lib-1', user('u1'), [' Share', 'RSSFEED', 'share'], 10)
    expect(a).to.equal(b)
  })

  it('includes hidden series in the key so hide setting changes change the entry', () => {
    const a = PersonalizedShelfCache.buildKey('lib-1', user('u1'), [], 10)
    const b = PersonalizedShelfCache.buildKey('lib-1', user('u1', { extraData: { seriesHideFromContinueListening: ['ser-1'] } }), [], 10)
    expect(a).to.not.equal(b)
  })

  it('invalidateUser only removes entries belonging to that user', async () => {
    const loader = async () => [{ id: 'shelf' }]
    const keyA = PersonalizedShelfCache.buildKey('lib-1', user('user-a'), [], 10)
    const keyB = PersonalizedShelfCache.buildKey('lib-1', user('user-b'), [], 10)
    await cache.getOrLoad(keyA, loader)
    await cache.getOrLoad(keyB, loader)
    cache.invalidateUser('user-a')
    expect(cache.size).to.equal(1)
    let calls = 0
    await cache.getOrLoad(keyA, async () => {
      calls++
      return [{ id: 'fresh' }]
    })
    expect(calls).to.equal(1)
  })

  it('mediaProgress hook invalidates only the affected user', async () => {
    const loader = async () => [{ id: 'shelf' }]
    const keyA = PersonalizedShelfCache.buildKey('lib-1', user('user-a'), [], 10)
    const keyB = PersonalizedShelfCache.buildKey('lib-1', user('user-b'), [], 10)
    await cache.getOrLoad(keyA, loader)
    await cache.getOrLoad(keyB, loader)
    cache.invalidate({ constructor: { name: 'mediaProgress' }, userId: 'user-a' }, 'afterUpdate')
    expect(cache.size).to.equal(1)
    // bulk mediaProgress change without a resolvable user clears everything
    cache.invalidate({ model: { name: 'mediaProgress' } }, 'afterBulkUpdate')
    expect(cache.size).to.equal(0)
  })

  it('non-progress model changes clear the whole cache', async () => {
    const key = PersonalizedShelfCache.buildKey('lib-1', user('u1'), [], 10)
    await cache.getOrLoad(key, async () => [{ id: 'shelf' }])
    cache.invalidate({ constructor: { name: 'series' } }, 'afterCreate')
    expect(cache.size).to.equal(0)
  })

  it('does not repopulate the cache when invalidated while a load is in flight', async () => {
    const key = PersonalizedShelfCache.buildKey('lib-1', user('u1'), [], 10)
    const promise = cache.getOrLoad(
      key,
      () => new Promise((resolve) => setTimeout(() => resolve([{ id: 'shelf' }]), 30))
    )
    cache.invalidateUser('u1')
    await promise
    expect(cache.size).to.equal(0)
  })

  it('propagates loader errors and allows retries', async () => {
    const key = PersonalizedShelfCache.buildKey('lib-1', user('u1'), [], 10)
    let fail = true
    const loader = async () => {
      if (fail) throw new Error('boom')
      return [{ id: 'recovered' }]
    }
    await expect(cache.getOrLoad(key, loader)).to.be.rejectedWith('boom')
    expect(cache.size).to.equal(0)
    fail = false
    const result = await cache.getOrLoad(key, loader)
    expect(result).to.deep.equal([{ id: 'recovered' }])
    expect(cache.size).to.equal(1)
  })
})
