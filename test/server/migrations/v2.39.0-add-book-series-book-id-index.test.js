const { expect } = require('chai')
const sinon = require('sinon')
const { DataTypes, Sequelize } = require('sequelize')
const Logger = require('../../../server/Logger')

const { up, down } = require('../../../server/migrations/v2.39.0-add-book-series-book-id-index')

describe('Migration v2.39.0-add-book-series-book-id-index', () => {
  let sequelize
  let queryInterface
  let loggerInfoStub

  beforeEach(async () => {
    sequelize = new Sequelize({ dialect: 'sqlite', storage: ':memory:', logging: false })
    queryInterface = sequelize.getQueryInterface()
    loggerInfoStub = sinon.stub(Logger, 'info')

    await queryInterface.createTable('bookSeries', {
      id: { type: DataTypes.INTEGER, allowNull: false, primaryKey: true, unique: true },
      bookId: { type: DataTypes.INTEGER, allowNull: false },
      seriesId: { type: DataTypes.INTEGER, allowNull: false },
      sequence: { type: DataTypes.STRING, allowNull: true }
    })
    await queryInterface.bulkInsert('bookSeries', [
      { id: 1, bookId: 1, seriesId: 10, sequence: '1' },
      { id: 2, bookId: 2, seriesId: 10, sequence: '2' },
      { id: 3, bookId: 1, seriesId: 20, sequence: '1' }
    ])
  })

  afterEach(() => {
    sinon.restore()
  })

  const getIndexNames = async () => {
    const indexes = await queryInterface.showIndex('bookSeries')
    return indexes.map((i) => i.name)
  }

  it('adds the bookId-leading index and is idempotent', async () => {
    await up({ context: { queryInterface, logger: Logger } })
    let names = await getIndexNames()
    expect(names).to.include('book_series_book_id')

    // Running up again must not throw when the index already exists
    await up({ context: { queryInterface, logger: Logger } })
    names = await getIndexNames()
    expect(names.filter((n) => n === 'book_series_book_id')).to.have.length(1)
  })

  it('down removes the index and is idempotent', async () => {
    await up({ context: { queryInterface, logger: Logger } })
    await down({ context: { queryInterface, logger: Logger } })
    expect(await getIndexNames()).to.not.include('book_series_book_id')

    // Running down again without the index must not throw
    await down({ context: { queryInterface, logger: Logger } })
  })

  it('supports efficient bookId lookups after the migration', async () => {
    await up({ context: { queryInterface, logger: Logger } })
    const [plans] = await sequelize.query('EXPLAIN QUERY PLAN SELECT * FROM bookSeries WHERE bookId = 1')
    expect(plans.some((row) => String(row.detail).includes('book_series_book_id'))).to.be.true
  })
})
