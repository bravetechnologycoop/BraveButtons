// Third-party dependencies
const chai = require('chai')
const chaiHttp = require('chai-http')
const crypto = require('crypto')
const http = require('http')
const sinonChai = require('sinon-chai')
const { after, afterEach, before, beforeEach, describe, it } = require('mocha')
const sinon = require('sinon')

process.env.SIGNAL_SECRET_TEST = process.env.SIGNAL_SECRET_TEST || 'test-signal-secret'

// In-house dependencies
const { AlertSession, CHATBOT_STATE, factories, helpers } = require('brave-alert-lib')
const BraveAlerterConfigurator = require('../../BraveAlerterConfigurator')
const db = require('../../db/db')
const signalOutbox = require('../../signalOutbox')
const { RESPONDED_BY_APP } = require('../../signalEvents')
const { braveAlerter, server } = require('../../server')

chai.use(chaiHttp)
chai.use(sinonChai)

const expect = chai.expect
const sandbox = sinon.createSandbox()

function respond(body, secret = helpers.getEnvVar('SIGNAL_SECRET'), path = 'responses') {
  const rawBody = JSON.stringify({ responder: { id: 'maya', name: 'Maya' }, ...body })
  const timestamp = Math.floor(Date.now() / 1000).toString()
  return chai
    .request(server)
    .post(`/api/signal/${path}`)
    .set('Content-Type', 'application/json')
    .set('X-Signal-Timestamp', timestamp)
    .set('X-Signal-Signature', crypto.createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex'))
    .send(rawBody)
}

describe('Brave Signal integration', () => {
  before(done => {
    this.received = []
    this.signalStatus = 200
    this.signal = http.createServer((req, res) => {
      let body = ''
      req.on('data', chunk => {
        body += chunk
      })
      req.on('end', () => {
        const expected = crypto
          .createHmac('sha256', helpers.getEnvVar('SIGNAL_SECRET'))
          .update(`${req.headers['x-signal-timestamp']}.${body}`)
          .digest('hex')
        if (this.signalStatus === 200) this.received.push({ ...JSON.parse(body), signed: expected === req.headers['x-signal-signature'] })
        res.writeHead(this.signalStatus).end()
      })
    })
    this.originalUrl = process.env.SIGNAL_URL_TEST
    this.signal.listen(0, '127.0.0.1', () => {
      process.env.SIGNAL_URL_TEST = `http://127.0.0.1:${this.signal.address().port}`
      done()
    })
  })

  after(() => {
    this.signal.close()
    process.env.SIGNAL_URL_TEST = this.originalUrl
  })

  beforeEach(async () => {
    await db.clearTables()
    this.received.length = 0
    this.signalStatus = 200
    sandbox.stub(braveAlerter, 'startAlertSession').resolves()
    sandbox.stub(braveAlerter, 'sendAlertSessionUpdate').resolves()
    sandbox.spy(helpers, 'logError')

    this.setUp = async (responderPhoneNumbers, signalEnabled = true) => {
      this.client = await factories.clientDBFactory(db, { responderPhoneNumbers, fallbackPhoneNumbers: responderPhoneNumbers })
      await db.updateClientSignalEnabled(this.client.id, signalEnabled)
      this.button = await factories.buttonDBFactory(db, { clientId: this.client.id, displayName: 'Room 204', serialNumber: 'ac-204' })
    }
    this.press = async () => {
      const response = await chai
        .request(server)
        .post('/rak_button_press')
        .set('authorization', helpers.getEnvVar('RAK_API_KEY_PRIMARY'))
        .send({ devEui: 'ac-204', payload: 'Qw==' })
      expect(response).to.have.status(200)
      await signalOutbox.flush()
      await helpers.sleep(50)
    }
    this.sessions = () => db.getAllSessionsWithDeviceId(this.button.id)
  })

  afterEach(async () => {
    sandbox.restore()
    await db.clearTables()
  })

  describe('for a client that only uses the app', () => {
    beforeEach(async () => {
      await this.setUp([])
      await this.press()
      this.sessionId = (await this.sessions())[0].id
    })

    it('should send a signed alert, no texts and no errors', () => {
      expect(this.received).to.have.length(1)
      expect(this.received[0]).to.include({
        type: 'alert',
        kind: 'button',
        room: 'Room 204',
        sessionId: this.sessionId,
        clientId: this.client.id,
        signed: true,
      })
      expect(this.received[0].outcomes).to.deep.equal(this.client.incidentCategories)
      expect(braveAlerter.startAlertSession).to.not.have.been.called
      expect(helpers.logError).to.not.have.been.called
    })

    it('should send urgent updates as often as texts do', async () => {
      await this.press()
      await this.press()
      await this.press()
      await this.press()
      expect(this.received.map(event => event.kind)).to.deep.equal(['button', 'button_urgent', 'button_urgent'])
      expect(braveAlerter.sendAlertSessionUpdate).to.not.have.been.called
    })

    it('should record the response and outcome, then start fresh on the next press', async () => {
      expect(await respond({ type: 'accept', sessionId: this.sessionId })).to.have.status(200)
      expect(await respond({ type: 'accept', sessionId: this.sessionId })).to.have.status(200)
      expect(await respond({ type: 'outcome', sessionId: this.sessionId, outcome: 'Overdose' })).to.have.status(200)
      const session = await db.getSessionWithSessionId(this.sessionId)
      expect(session.chatbotState).to.equal(CHATBOT_STATE.COMPLETED)
      expect(session.incidentCategory).to.equal('Overdose')
      expect(session.respondedByPhoneNumber).to.equal(RESPONDED_BY_APP)
      expect(session.respondedAt).to.not.equal(null)

      await this.press()
      expect(await this.sessions()).to.have.length(2)
      expect(this.received[1].sessionId).to.not.equal(this.sessionId)
    })

    it('should reject unsigned responses, unknown sessions and outcomes before anyone accepts', async () => {
      expect(await respond({ type: 'accept', sessionId: this.sessionId }, 'wrong')).to.have.status(401)
      expect(await respond({ type: 'accept', sessionId: crypto.randomUUID() })).to.have.status(404)
      expect(await respond({ type: 'outcome', sessionId: this.sessionId, outcome: 'Overdose' })).to.have.status(409)
    })
  })

  it('should keep an alert that could not be delivered', async () => {
    await this.setUp([])
    this.signalStatus = 503
    await this.press()
    expect(this.received).to.have.length(0)
    this.signalStatus = 200
    await helpers.sleep(5100)
    await signalOutbox.flush()
    expect(this.received).to.have.length(1)
  })

  describe('for a client that uses the app and SMS', () => {
    beforeEach(async () => {
      await this.setUp(['+16045550101', '+16045550102'])
      await this.press()
      this.sessionId = (await this.sessions())[0].id
      this.changed = new BraveAlerterConfigurator().alertSessionChangedCallback
    })

    it('should alert both', () => {
      expect(this.received).to.have.length(1)
      expect(braveAlerter.startAlertSession).to.have.been.calledOnce
    })

    it('should text the other responders when someone accepts in the app', async () => {
      await respond({ type: 'accept', sessionId: this.sessionId })
      expect(braveAlerter.sendAlertSessionUpdate).to.have.been.calledOnce
    })

    it('should stay answered when the first text finishes sending after someone accepts in the app', async () => {
      await respond({ type: 'accept', sessionId: this.sessionId })
      await this.changed(new AlertSession(this.sessionId, CHATBOT_STATE.STARTED))
      expect((await db.getSessionWithSessionId(this.sessionId)).chatbotState).to.equal(CHATBOT_STATE.WAITING_FOR_CATEGORY)
    })

    it('should tell the app when someone answers and finishes by text', async () => {
      await this.changed(new AlertSession(this.sessionId, CHATBOT_STATE.WAITING_FOR_CATEGORY, '+16045550101'))
      expect(await respond({ type: 'accept', sessionId: this.sessionId })).to.have.status(409)
      await this.changed(new AlertSession(this.sessionId, CHATBOT_STATE.COMPLETED, '+16045550101', '3'))
      await signalOutbox.flush()
      await helpers.sleep(50)
      expect(this.received.map(event => event.type)).to.deep.equal(['alert', 'responded', 'closed'])
      expect(this.received[2].outcome).to.equal('Overdose')
    })
  })

  it('should list Buttons and hubs with their status', async () => {
    process.env.RAK_BUTTONS_VITALS_ALERT_THRESHOLD_TEST = '8100'
    process.env.GATEWAY_VITALS_ALERT_THRESHOLD_TEST = '900'
    await this.setUp([])
    await db.logButtonsVital(this.button.id, 12, 8, -80)
    await factories.buttonDBFactory(db, { clientId: this.client.id, displayName: 'Room 205', serialNumber: 'ac-205' })
    await db.createGateway(this.client.id, '4b000000-0000-4000-8000-000000000001', 'Second floor hub', true, true)
    await db.logGatewaysVital('4b000000-0000-4000-8000-000000000001', new Date(Date.now() - 3600 * 1000))

    const { body } = await respond({ clientId: this.client.id }, undefined, 'devices')
    expect(body.data.map(({ kind, name, online, battery }) => ({ kind, name, online, battery }))).to.have.deep.members([
      { kind: 'button', name: 'Room 204', online: true, battery: 12 },
      { kind: 'button', name: 'Room 205', online: false, battery: null },
      { kind: 'hub', name: 'Second floor hub', online: false, battery: null },
    ])
    await db.updateClientSignalEnabled(this.client.id, false)
    expect(await respond({ clientId: this.client.id }, undefined, 'devices')).to.have.status(404)
  })

  it('should send nothing to the app for a client that does not use it', async () => {
    await this.setUp(['+16045550101'], false)
    await this.press()
    expect(this.received).to.have.length(0)
    expect(braveAlerter.startAlertSession).to.have.been.calledOnce
  })
})
