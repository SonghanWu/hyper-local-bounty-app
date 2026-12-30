/**
 * Loaded into the flow backend only: push messages are written to its log
 * instead of being sent to Expo, so a test can read who was told what.
 */
const path = require('path');

const backend = path.resolve(__dirname, '../../../backend');
const { Expo } = require(path.join(backend, 'node_modules/expo-server-sdk'));
if (!Expo?.prototype.sendPushNotificationsAsync) throw new Error('Expo sends differently now: update flows/support/pushes.js');

Expo.prototype.sendPushNotificationsAsync = async (messages) =>
  messages.map((message) => {
    console.log(`FLOW push ${JSON.stringify(message)}`);
    return { status: 'ok', id: 'flow' };
  });
