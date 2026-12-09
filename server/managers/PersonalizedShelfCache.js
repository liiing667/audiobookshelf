const { LRUCache } = require('lru-cache')
const Logger = require('../Logger')

/**
 * In-process cache for the per-user home page shelves
 * (LibraryItem.getPersonalizedShelves).
 *
 * Design notes:
 * - Shelf payloads are personal so every key is scoped to a user. Users can
 *   never observe each other's cached progress.
 * - Entries hold plain JSON-ready payloads (the same objects returned by the
 *   shelf loaders), never live Sequelize models.
 * - In-flight requests for the same key are coalesced ("single flight") so a
 *   burst of concurrent home page requests only runs the shelf queries once.
 * - mediaProgress changes invalidate only the affected user's entry; any other
 *   model change (books, series, hide settings, permissions, ...) clears the
 *   whole cache.
 * - The LRU bounds both entry count and approximate payload size so the cache
 *   cannot grow without limit regardless of library/user count.
 */
class PersonalizedShelfCache {
  static defaultTtlMs = 30 * 60 * 1000
  static maxEntries = 500
  static maxBytes = 48 * 1024 * 1024

  constructor(options = {}) {
    this.ttl = options.ttl ?? PersonalizedShelfCache.defaultTtlMs
    this.cache =
      options.cache ||
      new LRUCache({
        max: PersonalizedShelfCache.maxEntries,
        maxSize: PersonalizedShelfCache.maxBytes,
        // Approximate retained size; payloads are JSON objects so stringify is
        // a conservative upper bound of the memory retained per entry.
        sizeCalculation: (entry) => {
          try {
            return entry.serialized?.length || 0
          } catch {
            return 1
          }
        },
        ttl: this.ttl
      })
    /** @type {Map<string, Promise<any[]>>} */
    this.inFlight = new Map()
    this.initialized = false
    // Bumped on every invalidation; loaders only populate the cache when the
    // version is unchanged, preventing stale writes after a mid-flight change.
    this.version = 0
  }

  /**
   * Register Sequelize hooks that keep the cache fresh. Safe to call multiple
   * times (e.g. after a backup reset) - the flag guards duplicate hooks while
   * the cache itself is always cleared.
   */
  init(database) {
    this.clear()
    if (this.initialized) return
    // Lazy require keeps this module loadable in lightweight unit tests
    // without pulling in the full Sequelize driver stack.
    if (!database || !database.sequelize) database = require('../Database')
    const hooks = ['afterCreate', 'afterUpdate', 'afterDestroy', 'afterBulkCreate', 'afterBulkUpdate', 'afterBulkDestroy', 'afterUpsert']
    hooks.forEach((hook) => database.sequelize.addHook(hook, (model) => this.invalidate(model)))
    this.initialized = true
  }

  getModelName(model) {
    const target = Array.isArray(model) ? model[0] : model
    if (typeof target?.constructor?.name === 'string' && target.constructor.name !== 'Object' && target.constructor.name !== 'Function') {
      return target.constructor.name
    }
    if (typeof target?.model?.name === 'string') return target.model.name
    if (typeof target?.name === 'string') return target.name
    return 'unknown'
  }

  /**
   * Extract the owning user id from a hook payload when it is available.
   * Bulk hooks generally only carry options.where, in which case we cannot
   * safely scope the invalidation and fall back to a full clear.
   */
  getUserId(model) {
    const candidates = []
    if (model && !Array.isArray(model)) candidates.push(model)
    if (Array.isArray(model)) candidates.push(...model)
    for (const candidate of candidates) {
      const userId = candidate?.userId ?? candidate?.dataValues?.userId
      if (typeof userId === 'string') return userId
    }
    return null
  }

  invalidate(model) {
    const modelName = this.getModelName(model)
    if (modelName === 'mediaProgress') {
      const userId = this.getUserId(model)
      if (userId) {
        this.invalidateUser(userId)
        Logger.debug(`[PersonalizedShelfCache] mediaProgress change: cleared shelves for user ${userId}`)
      } else {
        this.clear()
        Logger.debug(`[PersonalizedShelfCache] bulk mediaProgress change: cleared all shelves`)
      }
      return
    }
    this.clear()
    Logger.debug(`[PersonalizedShelfCache] ${modelName} change: cleared all shelves`)
  }

  static buildKey(libraryId, user, include, limit) {
    const normalizedLimit = Number(limit) || 10
    const includeKey = [...new Set((include || []).slice().map((v) => String(v).trim().toLowerCase()).filter(Boolean))].sort().join('|')
    // Permission-affecting user attributes are part of the key so two users
    // (or the same user after a permission change) never share an entry.
    const permissionKey = JSON.stringify({
      explicit: !!user?.canAccessExplicitContent,
      accessAllTags: !!user?.permissions?.accessAllTags,
      selectedTagsNotAccessible: !!user?.permissions?.selectedTagsNotAccessible,
      itemTagsSelected: [...new Set(user?.permissions?.itemTagsSelected || [])].sort(),
      hiddenSeries: [...new Set(user?.extraData?.seriesHideFromContinueListening || [])].sort()
    })
    return JSON.stringify({ libraryId, userId: user?.id, limit: normalizedLimit, include: includeKey, permissions: permissionKey })
  }

  /**
   * Return cached shelves for the key or run `loader` and cache the result.
   * Concurrent calls with the same key share a single loader promise.
   *
   * @template T
   * @param {string} key
   * @param {() => Promise<T[]>} loader
   * @returns {Promise<T[]>}
   */
  async getOrLoad(key, loader) {
    const cached = this.cache.get(key)
    if (cached) {
      Logger.debug(`[PersonalizedShelfCache] cache hit: ${key}`)
      // Return a deep clone so callers can freely mutate/map the payload
      // without poisoning subsequent cache reads.
      return JSON.parse(cached.serialized)
    }
    if (this.inFlight.has(key)) {
      Logger.debug(`[PersonalizedShelfCache] in-flight reuse: ${key}`)
      return this.inFlight.get(key)
    }
    const requestVersion = this.version
    const promise = (async () => {
      try {
        const shelves = await loader()
        if (this.version === requestVersion) {
          const serialized = JSON.stringify(shelves)
          this.cache.set(key, { serialized })
        } else {
          Logger.debug(`[PersonalizedShelfCache] skip stale cache set: ${key}`)
        }
        return shelves
      } finally {
        this.inFlight.delete(key)
      }
    })()
    this.inFlight.set(key, promise)
    return promise
  }

  invalidateUser(userId) {
    this.version++
    let removed = 0
    for (const key of this.cache.keys()) {
      try {
        const parsed = JSON.parse(key)
        if (parsed?.userId === userId && this.cache.delete(key)) removed++
      } catch {
        this.cache.delete(key)
      }
    }
    // In-flight loaders are intentionally left untouched: the version check in
    // getOrLoad prevents them from repopulating the cache after invalidation,
    // while concurrent callers still share the single in-flight query.
    return removed
  }

  clear() {
    this.version++
    this.cache.clear()
    // Keep in-flight loads alive: their version check now fails, so they will
    // not repopulate the cache, but concurrent callers still share one query.
  }

  /** Used when applying backups, mirrors ApiCacheManager.reset */
  reset() {
    Logger.info(`[PersonalizedShelfCache] Resetting cache`)
    this.clear()
  }

  get size() {
    return this.cache.size
  }
}

module.exports = PersonalizedShelfCache
