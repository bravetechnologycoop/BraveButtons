/*
 * signalDevices.js
 *
 * Lets Brave Signal, the customer alert app, show a client's Buttons and hubs, at /api/signal/devices
 */

// In-house dependencies
const { helpers } = require('brave-alert-lib')
const db = require('./db/db')

function isRecent(timestamp, thresholdName) {
  return Boolean(timestamp) && (Date.now() - new Date(timestamp).getTime()) / 1000 <= Number(helpers.getEnvVar(thresholdName))
}

async function listDevices(clientId) {
  const [buttons, buttonsVitals, gatewaysVitals] = await Promise.all([
    db.getButtonsFromClientId(clientId),
    db.getRecentButtonsVitals(),
    db.getRecentGatewaysVitalsWithClientId(clientId),
  ])
  const vitalsByButton = new Map(buttonsVitals.filter(vital => vital.device).map(vital => [vital.device.id, vital]))

  return [
    ...buttons
      .filter(button => button.isDisplayed)
      .map(button => {
        const vital = vitalsByButton.get(button.id)
        const lastSeenAt = (vital && vital.createdAt) || null
        return {
          id: button.id,
          kind: 'button',
          name: button.displayName,
          online: isRecent(lastSeenAt, 'RAK_BUTTONS_VITALS_ALERT_THRESHOLD'),
          lastSeenAt,
          battery: vital && vital.batteryLevel !== null ? Math.round(vital.batteryLevel) : null,
          door: null,
        }
      }),
    ...gatewaysVitals
      .filter(({ gateway }) => gateway.isDisplayed)
      .map(({ gateway, lastSeenAt }) => ({
        id: gateway.id,
        kind: 'hub',
        name: gateway.displayName,
        online: isRecent(lastSeenAt, 'GATEWAY_VITALS_ALERT_THRESHOLD'),
        lastSeenAt: lastSeenAt || null,
        battery: null,
        door: null,
      })),
  ]
}

async function handleListDevices(req, res) {
  try {
    const client = await db.getClientWithId(req.body.clientId)
    if (!client || !client.signalEnabled) {
      res.status(404).send({ status: 'error', message: 'Client not found' })
      return
    }
    res.status(200).send({ status: 'success', data: await listDevices(client.id) })
  } catch (error) {
    helpers.logError(`Error on ${req.path}: ${error.message}`)
    res.status(500).send({ status: 'error', message: 'Internal Server Error' })
  }
}

module.exports = {
  handleListDevices,
}
