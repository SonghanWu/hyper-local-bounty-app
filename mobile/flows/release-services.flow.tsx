/** Found reading everything new in services, utils and App.tsx in one piece, before a build. */
import { Network, phoneFor, ServerTrouble } from './support';
import { chat, chatIsLive, emailFor, logIn, newcomer, openMyGig, somewhere } from './support/people';
import { paidGig, setUpPayouts } from './support/seed';

const jwt = require('../../backend/node_modules/jsonwebtoken');

let network: Network;
beforeEach(async () => (network = await Network.start()));
afterEach(() => network.stop());

test('closed while a message was on its way, opened after the login ended: the words come back', async () => {
  const spot = somewhere();
  const email = emailFor('Ann');
  const ann = await newcomer(phoneFor('Ann', network), spot, email);
  const ben = await newcomer(phoneFor('Ben'), spot);
  await setUpPayouts(ben);
  const id = await paidGig(ann, 'Rake the leaves');
  await ben.call('post', `/orders/${id}/accept`);

  const field = () => ann.elements().find((n) => n.props.placeholder === 'Type a message')?.props.value;
  const openChat = async () => {
    await ann.goHome();
    await openMyGig(ann, 'Rake the leaves');
    await ann.tap('Chat with Ben');
    await ann.until(() => field() !== undefined, 'the chat');
  };
  await openChat();
  await chatIsLive(ann);
  network.cut();
  await chat(ann, 'Bring gloves');
  await ann.closeApp();

  const { iat, exp, ...claims } = jwt.decode(ann.device.keychain.get('token'));
  const longAgo = Math.floor(Date.now() / 1000) - 30 * 86400;
  ann.device.keychain.set('token', jwt.sign({ ...claims, iat: longAgo, exp: longAgo + 7 * 86400 }, 'flow-secret'));
  network.restore();
  await ann.openApp();
  await ann.sees('New to PinGig?');
  ann.putAway();
  await logIn(ann, email);
  await ann.sees('Gigs near you');

  await openChat();
  await ann.until(() => field() === 'Bring gloves', 'the words in the field');
});

test('a chat that could not open offers nobody to report or block', async () => {
  const spot = somewhere();
  const trouble = await ServerTrouble.start();
  try {
    const ann = await newcomer(phoneFor('Ann', trouble), spot);
    const ben = await newcomer(phoneFor('Ben'), spot);
    await setUpPayouts(ben);
    const id = await paidGig(ann, 'Wash the car');
    await ben.call('post', `/orders/${id}/accept`);
    await openMyGig(ann, 'Wash the car');
    trouble.on(/^GET \/chat\//, { status: 500 });
    await ann.tap('Chat with Ben');
    await ann.sees("Couldn't open this chat");
    expect(ann.hasButton('Report or block')).toBe(false);
  } finally {
    trouble.stop();
  }
});
