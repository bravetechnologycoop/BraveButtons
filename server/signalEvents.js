/*
 * signalEvents.js
 *
 * Handles responses from Brave Signal, the customer alert app, at /api/signal/responses
 */

// Third-party dependencies
const { t } = require('i18next')
const crypto = require('crypto')

// In-house dependencies
const { CHATBOT_STATE, helpers } = require('brave-alert-lib')
const db = require('./db/db')

const TOLERANCE_SECONDS = 5 * 60

// Stored in place of a phone number. BraveAlerter only lets the first responder change a session,
// so this also stops a text that is still being sent from marking the session as unanswered again.
const RESPONDED_BY_APP = 'Brave Signal app'

let braveAlerter

function setup(braveAlerterObj) {
  braveAlerter = braveAlerterObj
}

class SignalResponseError extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

function authorize(req, res, next) {
  const secret = helpers.getEnvVar('SIGNAL_SECRET')
  const timestamp = req.get('X-Signal-Timestamp') || ''
  const signature = req.get('X-Signal-Signature') || ''

  if (secret && /^\d+$/.test(timestamp) && Math.abs(Date.now() / 1000 - Number(timestamp)) <= TOLERANCE_SECONDS && /^[0-9a-f]{64}$/.test(signature)) {
    const expected = crypto
      .createHmac('sha256', secret)
      .update(`${timestamp}.${req.rawBody || ''}`)
      .digest()
    if (crypto.timingSafeEqual(expected, Buffer.from(signature, 'hex'))) {
      next()
      return
    }
  }

  helpers.logError(`Unauthorized request to ${req.path}`)
  res.status(401).send({ status: 'error', message: 'Unauthorized' })
}

async function processResponse({ type, sessionId, outcome }) {
  const pgClient = await db.beginTransaction()
  if (!pgClient) throw new Error('Error starting transaction')

  let session
  let isNewlyAccepted = false
  try {
    session = await db.getSessionWithSessionId(sessionId, pgClient)
    if (!session) throw new SignalResponseError(404, 'Session not found')

    const isAnsweredInApp = session.chatbotState === CHATBOT_STATE.WAITING_FOR_CATEGORY && session.respondedByPhoneNumber === RESPONDED_BY_APP
    const isUnanswered = [CHATBOT_STATE.STARTED, CHATBOT_STATE.WAITING_FOR_REPLY].includes(session.chatbotState)

    if (type === 'accept' && isUnanswered) {
      isNewlyAccepted = true
      session.chatbotState = CHATBOT_STATE.WAITING_FOR_CATEGORY
      session.respondedByPhoneNumber = RESPONDED_BY_APP
      session.respondedAt = await db.getCurrentTime(pgClient)
      await db.saveSession(session, pgClient)
    } else if (type === 'outcome' && isAnsweredInApp) {
      session.chatbotState = CHATBOT_STATE.COMPLETED
      session.incidentCategory = outcome
      await db.saveSession(session, pgClient)
    } else if (!(type === 'accept' && isAnsweredInApp)) {
      throw new SignalResponseError(409, `Session is ${session.chatbotState}`)
    }

    await db.commitTransaction(pgClient)
  } catch (error) {
    await db.rollbackTransaction(pgClient)
    throw error
  }

  const { client } = session.device
  if (isNewlyAccepted && client.responderPhoneNumbers.length > 0) {
    // Logs its own errors
    await braveAlerter.sendAlertSessionUpdate(
      session.id,
      client.responderPhoneNumbers,
      session.device.phoneNumber,
      t('alertAcknowledged', { lng: client.language }),
    )
  }
}

async function handleSignalResponse(req, res) {
  try {
    const { type, sessionId, outcome } = req.body
    if (!['accept', 'outcome'].includes(type) || !sessionId || (type === 'outcome' && !outcome)) {
      throw new SignalResponseError(400, 'Bad Request')
    }
    await processResponse(req.body)
    res.status(200).send({ status: 'success' })
  } catch (error) {
    if (!error.status || error.status === 400) helpers.logError(`Error on ${req.path}: ${error.message}`)
    res.status(error.status || 500).send({ status: 'error', message: error.status ? error.message : 'Internal Server Error' })
  }
}

module.exports = {
  RESPONDED_BY_APP,
  authorize,
  handleSignalResponse,
  setup,
}
