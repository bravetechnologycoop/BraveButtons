// Third-party dependencies
const { expect } = require('chai')
const { afterEach, beforeEach, describe, it } = require('mocha')

// In-house dependencies
const { factories } = require('brave-alert-lib')
const db = require('../../../db/db')

describe('db.js integration tests: getButtonsFleetSilences', () => {
  beforeEach(async () => {
    await db.clearButtonsVitals()
    await db.clearTables()

    const client = await factories.clientDBFactory(db)
    const buttons = [
      await factories.buttonDBFactory(db, { clientId: client.id, serialNumber: 'ac-silence-1' }),
      await factories.buttonDBFactory(db, { clientId: client.id, serialNumber: 'ac-silence-2', phoneNumber: '+15005550007' }),
    ]

    this.pgClient = await db.beginTransaction()

    // Heartbeats from either Button, given as minutes ago: quiet from 120 to 40 minutes ago, otherwise at most 9 minutes apart
    this.minutesAgo = [138, 129, 120, 40, 31, 22]
    for (const [index, minutes] of this.minutesAgo.entries()) {
      await this.pgClient.query('INSERT INTO buttons_vitals (device_id, created_at) VALUES ($1, NOW() - make_interval(mins => $2))', [
        buttons[index % 2].id,
        minutes,
      ])
    }
  })

  afterEach(async () => {
    await db.rollbackTransaction(this.pgClient)
    await db.clearButtonsVitals()
    await db.clearTables()
  })

  it('should return only the stretches where no Button was heard for at least the given time', async () => {
    const silences = await db.getButtonsFleetSilences(600, this.pgClient)

    expect(silences.map(({ start, end }) => Math.round((end - start) / 60000))).to.deep.equal([80])
  })
})
