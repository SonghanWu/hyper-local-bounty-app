/**
 * An AI agent drafts a gig through the real agent API, and its owner approves it
 * by paying in the app, which knows nothing about agents. Needs the backend to
 * run with AGENT_API=on.
 */
import fs from 'fs';
import { database, mailsTo, phoneFor, type Phone } from './support';
import { accept, chat, logIn, logOut, newcomer, openMyGig, openNearbyGig, PASSWORD, emailFor, somewhere } from './support/people';
import { setUpPayouts } from './support/seed';

const NOTE = '(Written by an AI agent and checked by the person who pays for it.)';
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(check: () => boolean | Promise<boolean>, what: string) {
  for (let i = 0; i < 200; i++) {
    if (await check()) return;
    await sleep(100);
  }
  throw new Error(`Never happened: ${what}`);
}

type Push = { to: string; title: string; body: string; data: { type: string; orderId: string } };
const pushesTo = (token: string): Push[] =>
  fs
    .readFileSync(process.env.FLOW_BACKEND_LOG!, 'utf8')
    .split('\n')
    .slice(0, -1) // The last one may be half written
    .filter((line) => line.startsWith('FLOW push '))
    .map((line) => JSON.parse(line.slice('FLOW push '.length)))
    .filter((push) => push.to === token);

/** What the agent's own program does, with nothing but its key. */
function agentWith(key: string) {
  const request = async (method: string, path: string, body?: object) => {
    const response = await fetch(`${process.env.FLOW_URL}/agent/gigs${path}`, {
      method,
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: body && JSON.stringify(body),
    });
    return { status: response.status, data: (await response.json()) as any };
  };
  const ok = async (method: string, path: string, body?: object) => {
    const { status, data } = await request(method, path, body);
    if (status >= 300) throw new Error(`The agent got ${status}: ${data.message}`);
    return data.gig;
  };
  return {
    request,
    draft: (title: string, place: object, more: { rewardAmount?: number; description?: string } = {}) =>
      ok('POST', '', {
        title,
        description: `Go to 2900 Broadway and report back: ${title}`,
        rewardAmount: 18,
        ...place,
        ...more,
      }),
    look: (id: string) => ok('GET', `/${id}`),
    say: (id: string, message: string) => ok('POST', `/${id}/messages`, { message }),
    withdraw: (id: string) => ok('DELETE', `/${id}`),
  };
}

/** Ann at home with an agent connected, and a place somewhere else entirely. */
async function ownerWithAgent({ notifications = true } = {}) {
  const home = somewhere();
  const place = somewhere();
  const token = `ExponentPushToken[${Math.random().toString(36).slice(2, 14)}]`;
  const email = emailFor('Ann');
  const ann = phoneFor('Ann');
  ann.device.pushToken = token;
  ann.device.notificationsAllowed = notifications;
  await newcomer(ann, home, email);
  const made = await ann.call('post', '/agent-keys', { name: 'Claude' }).catch((error) => {
    throw new Error(`No agent key (is AGENT_API=on for the flow backend?): ${error.message}`);
  });
  if (notifications) await until(() => database('SELECT 1 FROM users WHERE "expoPushToken" = $1', [token]).length > 0, 'push address');
  return { ann, agent: agentWith(made.key as string), home, place, token, email };
}

async function helperAt(place: { latitude: number; longitude: number }, name = 'Ben') {
  const ben = await newcomer(phoneFor(name), place);
  await setUpPayouts(ben);
  return ben;
}

const PAY = /^Pay \$[\d.]+ to publish$/;

/** From the gig's page. */
async function pay(phone: Phone) {
  await phone.tap(PAY);
  await phone.answer('Payment received');
  await phone.sees('Open');
}

/** Wallet lines and their amounts in cents. */
async function wallet(phone: Phone, lastLine: string) {
  await phone.goHome();
  await phone.tap('Wallet');
  await phone.sees(lastLine);
  const found: Record<string, number> = {};
  let title = '';
  for (const line of phone.lines()) {
    if (/^(Paid|Refunded|Earned)\b/.test(line)) title = line;
    const amount = line.match(/^([+−-])\$(\d+)\.(\d\d)$/);
    if (amount && title) found[title] = (amount[1] === '+' ? 1 : -1) * (Number(amount[2]) * 100 + Number(amount[3]));
  }
  return found;
}

test('a draft arriving while the owner is in the app is announced, listed as needing payment, and leads to the right place', async () => {
  const { ann, agent, place, token } = await ownerWithAgent();
  const gig = await agent.draft('Is the pharmacy open', place);

  await until(() => pushesTo(token).some((p) => p.data.orderId === gig.id), 'a push about the draft');
  const push = pushesTo(token).find((p) => p.data.orderId === gig.id)!;
  expect(push.body).toContain('Your AI agent "Claude" wants to post "Is the pharmacy open" for $18.00');
  expect(push.body).toContain('Nobody sees it until you pay');
  expect(await ann.device.showsNotification(push.data)).toBe(true);

  await ann.tap('My gigs');
  await ann.sees('Is the pharmacy open');
  await ann.sees('Payment needed');
  await ann.tap('Is the pharmacy open');
  await ann.sees(/Written by an AI agent/);
  await ann.sees(/2900 Broadway/);
  await ann.sees('Pay $18.00 to publish');
  await ann.tap('Open in Maps');
  const link = decodeURIComponent(ann.device.openedLinks[ann.device.openedLinks.length - 1]);
  expect(link).toContain(String(place.latitude));
  expect(link).toContain(String(place.longitude));
});

test('with the app closed, tapping the notification opens the draft, and paying shows it to people at the place', async () => {
  const { ann, agent, place, token } = await ownerWithAgent();
  const ben = await helperAt(place);
  await ann.closeApp();
  const gig = await agent.draft('Count the line at the bakery', place);
  await until(() => pushesTo(token).some((p) => p.data.orderId === gig.id), 'a push about the draft');
  await ben.tap('Nearby');
  await ben.pullToRefresh();
  expect(ben.reads('Count the line at the bakery')).toBe(false);

  ann.device.startedFrom = pushesTo(token).find((p) => p.data.orderId === gig.id)!.data;
  await ann.openApp();
  await ann.sees('Count the line at the bakery');
  await pay(ann);
  expect((await agent.look(gig.id)).state).toBe('waiting_for_helper');
  await openNearbyGig(ben, 'Count the line at the bakery');
  await ben.sees(/Written by an AI agent/);
  await ben.sees('Accept for $18');
});

test('with notifications off, the owner gets a mail that leads to the draft under My gigs', async () => {
  const { ann, agent, place, token, email } = await ownerWithAgent({ notifications: false });
  const before = mailsTo(email);
  await agent.draft('Read the sign on the door', place);
  await until(() => mailsTo(email) > before, 'a mail about the draft');
  expect(fs.readFileSync(process.env.FLOW_BACKEND_LOG!, 'utf8')).toContain('go to My gigs to see it');
  expect(pushesTo(token)).toEqual([]);
  await openMyGig(ann, 'Read the sign on the door');
  await ann.sees('Payment needed');
  await pay(ann);
});

test('three drafts appear on the open My gigs by themselves; one is paid, one cancelled, and the agent sees which', async () => {
  const { ann, agent, place } = await ownerWithAgent();
  await ann.tap('My gigs');
  await ann.sees('Posted (0)');
  const ids: string[] = [];
  for (const title of ['First errand', 'Second errand', 'Third errand']) ids.push((await agent.draft(title, place)).id);
  await ann.sees('Posted (3)');
  const fourth = await agent.request('POST', '', {
    title: 'Fourth errand',
    description: 'Go to 2900 Broadway and report back',
    rewardAmount: 18,
    ...place,
  });
  expect(fourth.status).toBe(400);

  await ann.tap('First errand');
  await pay(ann);
  await ann.goBack();
  await ann.tap('Second errand');
  await ann.tap('Cancel gig');
  await ann.answer('Cancel this gig?', 'Cancel gig');
  await ann.answer('Gig cancelled');
  await ann.sees('Cancelled');
  expect(ann.hasButton(PAY)).toBe(false);
  expect(ann.hasButton('Edit and reopen')).toBe(false);
  await ann.goBack();
  await ann.sees('Third errand');
  const states = [];
  for (const id of ids) states.push((await agent.look(id)).state);
  expect(states).toEqual(['waiting_for_helper', 'cancelled', 'waiting_for_owner_approval']);
});

test('a declined card and a closed payment sheet leave the draft unpaid and hidden, and it can still be paid', async () => {
  const { ann, agent, place } = await ownerWithAgent();
  const gig = await agent.draft('Check the parking garage', place);
  await openMyGig(ann, 'Check the parking garage');
  ann.device.card = 'decline';
  await ann.tap(PAY);
  await ann.answer('Payment failed');
  ann.device.card = 'cancel';
  const { sheetsShown } = ann.device;
  await ann.tap(PAY);
  await ann.until(() => ann.device.sheetsShown > sheetsShown, 'the payment sheet');
  await ann.sees(PAY);
  expect((await agent.look(gig.id)).state).toBe('waiting_for_owner_approval');
  ann.device.card = 'pay';
  await pay(ann);
  expect((await agent.look(gig.id)).state).toBe('waiting_for_helper');
});

test('when the agent withdraws a draft, the open gig page stops asking the owner to pay for it', async () => {
  const { ann, agent, place } = await ownerWithAgent();
  const gig = await agent.draft('Ask about opening hours', place);
  await openMyGig(ann, 'Ask about opening hours');
  await ann.sees('Pay $18.00 to publish');
  await agent.withdraw(gig.id);
  await ann.sees('Cancelled');
  expect(ann.hasButton(PAY)).toBe(false);
});

test('paying a draft the agent has withdrawn charges nothing, says so and shows it as cancelled', async () => {
  const { ann, agent, place, token } = await ownerWithAgent();
  const gig = await agent.draft('Look for a lost glove', place);
  await openMyGig(ann, 'Look for a lost glove');
  await ann.sees('Pay $18.00 to publish');
  await agent.withdraw(gig.id);
  // The page may or may not catch up by itself, and say so
  await sleep(500);
  if (ann.device.dialogs.length) await ann.answer('Gig updated');
  if (ann.hasButton(PAY)) {
    await ann.tap(PAY);
    await ann.answer('Payment failed');
  }
  await ann.sees('Cancelled');
  expect(ann.device.sheetsShown).toBe(0);

  // The notification about the draft is still on the lock screen
  await until(() => pushesTo(token).some((p) => p.data.orderId === gig.id), 'a push about the draft');
  await ann.goHome();
  ann.device.tapNotification(gig.id);
  await ann.sees('Look for a lost glove');
  await ann.sees('Cancelled');
  expect(ann.hasButton(PAY)).toBe(false);
});

test('a draft withdrawn just as the owner pays is not announced as visible to helpers', async () => {
  const { ann, agent, place } = await ownerWithAgent();
  const gig = await agent.draft('Water the plant in the lobby', place);
  await openMyGig(ann, 'Water the plant in the lobby');
  // The card goes through, the agent withdraws, and only then does Stripe's news arrive
  const stripe = ann.device.onPaid;
  ann.device.onPaid = (secret) => {
    void agent.withdraw(gig.id).then(() => stripe(secret));
  };
  await ann.tap(PAY);
  await ann.sees('Cancelled');
  await until(() => ann.news().some((d) => d.title !== 'Gig updated'), 'a word about the payment');
  const said = ann.news().map((d) => `${d.title}: ${d.message}`).join(' ');
  expect(said).not.toMatch(/visible to helpers|Helpers can see/);
});

test('after the owner rewrites the details of a draft, the helper can still tell that an AI agent wrote it', async () => {
  const { ann, agent, place } = await ownerWithAgent();
  const ben = await helperAt(place);
  await agent.draft('Chek if the libary is open', place);
  await openMyGig(ann, 'Chek if the libary is open');
  await ann.tap('Edit gig');
  await ann.type('What do you need done?', 'Check if the library is open');
  await ann.type('Details (optional)', 'The side entrance of Butler Library. Tell me if the door is open.');
  await ann.tap('Save changes');
  await ann.savedChanges();
  await pay(ann);
  await openNearbyGig(ben, 'Check if the library is open');
  await ben.sees(/side entrance of Butler/);
  expect(ben.reads(/AI agent/)).toBe(true);
});

test('the owner can add a sentence to a long draft without losing the end of it', async () => {
  const { ann, agent, place } = await ownerWithAgent();
  const long = `${'Look carefully at every window of the shop and write down what the posters say. '.repeat(8)}The address is 2900 Broadway.`;
  expect(long.length).toBeGreaterThan(600);
  const gig = await agent.draft('Read the posters', place, { description: long });
  await openMyGig(ann, 'Read the posters');
  await ann.tap('Edit gig');
  await ann.type('Details (optional)', `${long}\n\n${NOTE} Ring the bell twice.`);
  await ann.tap('Save changes');
  await ann.savedChanges();
  const saved = (await agent.look(gig.id)).description as string;
  expect(saved).toContain('2900 Broadway');
  expect(saved).toContain('Ring the bell twice.');
});

test('the agent answers in the chat: both phones show it marked, and what the owner was typing stays', async () => {
  const { ann, agent, place, token } = await ownerWithAgent();
  const ben = await helperAt(place);
  const gig = await agent.draft('Is the gym crowded', place);
  await openMyGig(ann, 'Is the gym crowded');
  await pay(ann);
  await openNearbyGig(ben, 'Is the gym crowded');
  await accept(ben);
  await ann.answer('Gig updated');
  await ben.tap('Chat with Ann');
  await chat(ben, 'Which floor?');
  await until(() => pushesTo(token).some((p) => p.data.type === 'CHAT_MESSAGE'), 'a push about the question');

  // Ann is not in the chat when the agent answers
  await agent.say(gig.id, 'The second floor, please');
  await ben.sees('[AI agent] The second floor, please');
  expect(ann.device.dialogs).toEqual([]);
  await ann.tap('Chat with Ben');
  await ann.sees('Which floor?');
  await ann.sees('[AI agent] The second floor, please');
  await ann.type('Type a message', 'Thanks from me too');
  await agent.say(gig.id, 'And count the treadmills');
  await ann.sees('[AI agent] And count the treadmills');
  await ben.sees('[AI agent] And count the treadmills');
  expect(ann.reads('Thanks from me too')).toBe(true);
  await ann.tap('send');
  await ben.sees('Thanks from me too');
  expect((await agent.look(gig.id)).messages.map((m: any) => m.from)).toEqual(['helper', 'agent', 'agent', 'owner']);
});

test('a whole day: drafted, fixed, paid, taken, asked, answered, done, confirmed, and the money right to the cent', async () => {
  const { ann, agent, place } = await ownerWithAgent();
  const ben = await helperAt(place);
  const gig = await agent.draft('Ask the bakry for rye', place, { rewardAmount: 17.45 });
  await openMyGig(ann, 'Ask the bakry for rye');
  await ann.tap('Edit gig');
  await ann.type('What do you need done?', 'Ask the bakery for rye');
  await ann.tap('Save changes');
  await ann.savedChanges();
  await ann.sees('Ask the bakery for rye');
  await ann.sees('Pay $17.45 to publish');
  await ann.sees("You pay $17.45 now and it is held until the gig is done. The helper receives $14.83 after PinGig's 15% fee.");
  await pay(ann);

  await openNearbyGig(ben, 'Ask the bakery for rye');
  await ben.sees(/Written by an AI agent/);
  await accept(ben);
  await ann.answer('Gig updated');
  await ben.tap('Chat with Ann');
  await chat(ben, 'Sliced or whole?');
  await until(async () => (await agent.look(gig.id)).messages.length === 1, 'the question');
  await agent.say(gig.id, 'Whole, please');
  await ben.sees('[AI agent] Whole, please');
  await chat(ben, 'They have it, I asked them to hold one');
  await ben.goBack();
  await ben.tap('Mark as done');
  await ben.answer('Work finished?', 'Mark as done');
  await ben.sees('Waiting for confirmation');
  await ann.answer('Gig updated');
  await ann.sees('Is the work done?');
  expect((await agent.look(gig.id)).state).toBe('helper_says_done');
  await ann.tap("Confirm it's done");
  await ann.answer('Is the work done?', 'Complete');
  await ann.answer('Gig completed');
  await ann.sees('Completed');
  await ben.answer('Gig updated');
  await ben.sees('Completed');

  expect((await agent.look(gig.id)).state).toBe('completed');
  expect(await wallet(ann, 'Paid: Ask the bakery for rye')).toEqual({ 'Paid: Ask the bakery for rye': -1745 });
  // 15% of 17.45 is 2.6175, so the fee is $2.62
  expect(await wallet(ben, 'Earned: Ask the bakery for rye')).toEqual({ 'Earned: Ask the bakery for rye': 1483 });
});

test('a paid agent gig the owner cancels is refunded in the wallet and cancelled for the agent', async () => {
  const { ann, agent, place } = await ownerWithAgent();
  const gig = await agent.draft('Check the laundry room', place);
  await openMyGig(ann, 'Check the laundry room');
  await pay(ann);
  const late = await agent.request('DELETE', `/${gig.id}`);
  expect(late.status).toBe(400);
  await ann.tap('Cancel gig');
  await ann.answer('Cancel this gig?', 'Cancel gig');
  await ann.answer('Gig cancelled');
  await ann.sees('Cancelled');
  expect((await agent.look(gig.id)).state).toBe('cancelled');
  expect(await wallet(ann, 'Refunded: Check the laundry room')).toEqual({
    'Refunded: Check the laundry room': 1800,
    'Paid: Check the laundry room': -1800,
  });
});

test('after logging out, a draft sends nothing to that phone, and it waits there at the next login', async () => {
  const { ann, agent, place, token, email } = await ownerWithAgent();
  await logOut(ann);
  await until(() => database('SELECT 1 FROM users WHERE "expoPushToken" = $1', [token]).length === 0, 'phone forgotten');
  const gig = await agent.draft('Check the post office queue', place);
  await sleep(1000);
  expect(pushesTo(token).filter((p) => p.data.orderId === gig.id)).toEqual([]);
  await logIn(ann, email, PASSWORD);
  await ann.sees('Gigs near you');
  await openMyGig(ann, 'Check the post office queue');
  await ann.sees('Pay $18.00 to publish');
});

test('deleting the account with a draft waiting says why not; after cancelling it, the key dies with the account', async () => {
  const { ann, agent, place } = await ownerWithAgent();
  await agent.draft('Check the newsstand', place);
  await ann.tap('Profile');
  await ann.tap('Delete account');
  await ann.answer('Delete account?', 'Delete');
  const refusal = await ann.answer('Could not delete account');
  expect(refusal.message).toContain('1 open gig');
  await openMyGig(ann, 'Check the newsstand');
  await ann.tap('Cancel gig');
  await ann.answer('Cancel this gig?', 'Cancel gig');
  await ann.answer('Gig cancelled');
  await ann.goBack();
  await ann.tap('Profile');
  await ann.tap('Delete account');
  await ann.answer('Delete account?', 'Delete');
  await ann.answer('Account deleted');
  expect((await agent.request('GET', '')).status).toBe(401);
});
