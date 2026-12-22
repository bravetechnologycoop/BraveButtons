/*
 * signalOutbox.js
 *
 * Sends session events to Brave Signal, the customer alert app.
 * Events are saved in the same transaction as the session change, then sent after it commits and retried until they arrive.
 */

const crypto = require('crypto')

// In-house dependencies
const { CHATBOT_STATE, helpers } = require('brave-alert-lib')
const db = require('./db/db')

const sweepIntervalMillis = 5000

async function queueAlert(button, sessionId, isUrgent, pgClient) {
  if (!button.client.signalEnabled) return

  await db.createSignalOutboxEvent(
    sessionId,
    {
      type: 'alert',
      kind: isUrgent ? 'button_urgent' : 'button',
      room: button.displayName,
      deviceId: button.id,
      outcomes: button.client.incidentCategories,
      sessionId,
      clientId: button.client.id,
    },
    pgClient,
  )
}

// Passes on what a text message changed. Call before updating the session.
async function queueResponse(session, { alertState, incidentCategoryKey }, pgClient) {
  const { client } = session.device
  if (!client.signalEnabled || alertState === session.chatbotState) return

  const base = { sessionId: session.id, clientId: client.id }
  if (alertState === CHATBOT_STATE.WAITING_FOR_CATEGORY) {
    await db.createSignalOutboxEvent(session.id, { ...base, type: 'responded', via: 'sms' }, pgClient)
  } else if (alertState === CHATBOT_STATE.COMPLETED) {
    const outcome = client.incidentCategories[incidentCategoryKey] || 'Closed'
    await db.createSignalOutboxEvent(session.id, { ...base, type: 'closed', outcome }, pgClient)
  }
}

async function send(event) {
  const url = helpers.getEnvVar('SIGNAL_URL')
  const secret = helpers.getEnvVar('SIGNAL_SECRET')
  if (!url || !secret) throw new Error('SIGNAL_URL and SIGNAL_SECRET are not configured')

  const body = JSON.stringify({ ...event.payload, eventId: event.event_id })
  const timestamp = Math.floor(Date.now() / 1000).toString()
  const signature = crypto.createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex')
  const response = await fetch(`${url}/v1/source/button/events`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Signal-Timestamp': timestamp, 'X-Signal-Signature': signature },
    body,
    signal: AbortSignal.timeout(10000),
  })
  if (!response.ok) throw new Error(`status ${response.status}`)
}

// Never throws, so it can follow a committed transaction without affecting text messages.
async function flush() {
  try {
    // An alert this old would send staff to a room that has long since changed
    const expired = await db.deleteExpiredSignalOutboxEvents()
    expired.forEach(event => helpers.logError(`Brave Signal never received ${event.payload.type} for session ${event.session_id}`))

    let events = await db.claimSignalOutboxEvents()
    while (events.length > 0) {
      const sent = await Promise.all(
        events.map(async event => {
          try {
            await send(event)
            await db.deleteSignalOutboxEvent(event.id)
            return true
          } catch (error) {
            helpers.logError(
              `Sending ${event.payload.type} for session ${event.session_id} to Brave Signal failed (attempt ${event.attempts}): ${error.message}`,
            )
            return false
          }
        }),
      )
      events = sent.includes(true) ? await db.claimSignalOutboxEvents() : []
    }
  } catch (error) {
    helpers.logError(`signalOutbox flush: ${error.message}`)
  }
}

function startSweeping() {
  setInterval(flush, sweepIntervalMillis).unref()
}

module.exports = {
  queueAlert,
  queueResponse,
  flush,
  startSweeping,
}
