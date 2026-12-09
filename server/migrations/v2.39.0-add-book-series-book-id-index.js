/**
 * @typedef MigrationContext
 * @property {import('sequelize').QueryInterface} queryInterface
 * @property {import('../Logger').Logger} logger
 *
 * @typedef MigrationOptions
 * @property {MigrationContext} context
 */

const migrationVersion = '2.39.0'
const migrationName = `${migrationVersion}-add-book-series-book-id-index`
const loggerPrefix = `[${migrationVersion} migration]`

const tableName = 'bookSeries'
const indexName = 'book_series_book_id'
const indexFields = ['bookId']

/**
 * The personalized home page shelves (Discover, Continue Series) repeatedly
 * look book series membership up from the book side (`WHERE bs.bookId = ...`).
 * The existing indexes only lead with seriesId, so those lookups degenerate
 * into full scans of the join table on large libraries. This adds the
 * bookId-leading index; seriesId-leading lookups keep using the old indexes.
 *
 * @param {MigrationOptions} options
 * @returns {Promise<void>}
 */
async function up({ context: { queryInterface, logger } }) {
  logger.info(`${loggerPrefix} UPGRADE BEGIN: ${migrationName}`)
  await addIndexIfMissing(queryInterface, logger)
  logger.info(`${loggerPrefix} UPGRADE END: ${migrationName}`)
}

async function down({ context: { queryInterface, logger } }) {
  logger.info(`${loggerPrefix} DOWNGRADE BEGIN: ${migrationName}`)
  await removeIndexIfExists(queryInterface, logger)
  logger.info(`${loggerPrefix} DOWNGRADE END: ${migrationName}`)
}

async function addIndexIfMissing(queryInterface, logger) {
  const existing = await queryInterface.showIndex(tableName)
  if (existing.some((i) => i.name === indexName)) {
    logger.info(`${loggerPrefix} index ${indexName} already exists on ${tableName}`)
    return
  }
  logger.info(`${loggerPrefix} adding index ${indexName} on ${tableName}(${indexFields.join(', ')})`)
  await queryInterface.addIndex(tableName, {
    name: indexName,
    fields: indexFields
  })
  logger.info(`${loggerPrefix} added index ${indexName}`)
}

async function removeIndexIfExists(queryInterface, logger) {
  const existing = await queryInterface.showIndex(tableName)
  if (!existing.some((i) => i.name === indexName)) {
    logger.info(`${loggerPrefix} index ${indexName} does not exist on ${tableName}`)
    return
  }
  logger.info(`${loggerPrefix} removing index ${indexName}`)
  await queryInterface.removeIndex(tableName, indexName)
  logger.info(`${loggerPrefix} removed index ${indexName}`)
}

module.exports = { up, down }
