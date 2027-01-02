/**
 * News that lands on something already open over a gig's page: the edit sheet, a
 * question waiting for yes or no, or the reasons for a report.
 */
import { execFile } from 'child_process';
import fs from 'fs';
import path from 'path';
import { promisify } from 'util';
import { database, stripeEvent, type Phone } from './support';
import { accept, neighbours, openMyGig, openNearbyGig, postGig } from './support/people';
import { setUpPayouts } from './support/seed';

const BACKEND = path.resolve(__dirname, '../../backend');

afterEach(() => fs.rmSync(process.env.FLOW_MONTH_FILE!, { force: true }));

/** The team's script, run as they run it (see taken-down). */
async function takeDown(id: string) {
  const stand = (file: string) => ['-r', path.join(__dirname, 'support', file)];
  await promisify(execFile)(
    'node',
    [...stand('month-end.js'), ...stand('pushes.js'), 'dist/scripts/moderate.js', 'remove-gig', id],
    { cwd: BACKEND, env: { ...process.env, TZ: 'UTC', CANCEL_SWEEP_SECONDS: '86400' } },
  );
}

const row = (id: string) => database('SELECT * FROM orders WHERE id = $1', [id])[0];

async function posted(title: string) {
  const [ann, ben, cat] = await neighbours('Ann', 'Ben', 'Cat');
  await setUpPayouts(ben);
  await setUpPayouts(cat);
  await postGig(ann, title);
  const [{ id }] = await ann.myGigs();
  return { ann, ben, cat, id: id as string };
}

const stillTyping = (phone: Phone) =>
  phone.elements().find((n) => n.props.accessibilityLabel === 'Details (optional)' && n.props.onChangeText)?.props.value;

// How the gig ends while its poster is rewording it, and whether their phone hears of it
const endings = [
  ['the team takes it down', (_: Phone, id: string) => takeDown(id), true, /PinGig took this gig down/],
  [
    'their bank takes the payment back',
    (_: Phone, id: string) =>
      stripeEvent('charge.dispute.created', { id: `dp_${id}`, payment_intent: row(id).paymentIntentId }),
    true,
    /cancelled gig cannot be opened again/,
  ],
  [
    'the team refunds it',
    (_: Phone, id: string) =>
      stripeEvent('charge.refunded', { payment_intent: row(id).paymentIntentId, refunded: true }),
    true,
    /cancelled gig cannot be opened again/,
  ],
  [
    'they cancel it on another phone',
    (ann: Phone, id: string) => ann.call('post', `/orders/${id}/cancel`),
    false,
    /cancelled gig cannot be opened again/,
  ],
] as const;

test.each(endings)('the edit sheet is open when %s: no promise to open it again, words kept', async (_, end, isTold, why) => {
  const { ann, id } = await posted('Sweep the yard');
  await openMyGig(ann, 'Sweep the yard');
  await ann.tap('Edit gig');
  await ann.type('Details (optional)', 'The broom is by the door');

  await end(ann, id);
  if (isTold) await ann.answer('Gig updated');
  else {
    await ann.tap('Save changes');
    expect((await ann.answer('Could not save your changes')).message).toMatch(why);
  }

  // The sheet stays, over a page that now knows the gig is over
  await ann.doesNotSee('Saving opens this gig again for helpers.');
  expect(stillTyping(ann)).toBe('The broom is by the door');
  await ann.tap('Save changes');
  expect((await ann.answer('Could not save your changes')).message).toMatch(why);
  expect(stillTyping(ann)).toBe('The broom is by the door');
  await ann.tap('Close');
  await ann.sees('Cancelled');
  expect(ann.hasButton(/^Edit/)).toBe(false);
  expect(row(id).status).toBe('CANCELLED');
});

// The question on screen when the team takes the gig down, and what "yes" then says
const questions = [
  ['the helper reads "Accept this gig?"', false, 'ben', /^Accept for \$/, 'Accept this gig?', 'Accept', 'Could not accept this gig'],
  ['the requester reads "Cancel this gig?"', true, 'ann', 'Cancel gig', 'Cancel this gig?', 'Cancel gig', 'Could not cancel this gig'],
  ['the helper reads "Drop out of this gig?"', true, 'ben', 'Cancel gig', 'Drop out of this gig?', 'Drop out', 'Could not cancel this gig'],
  ['the helper reads "Work finished?"', true, 'ben', 'Mark as done', 'Work finished?', 'Mark as done', 'Could not mark this gig as done'],
  ['the requester reads "Is the work done?"', true, 'ann', "Confirm it's done", 'Is the work done?', 'Complete', 'Could not complete this gig'],
] as const;

test.each(questions)('taken down while %s: refused in plain words, nothing left to tap', async (_, taken, who, button, question, yes, refused) => {
  const { ann, ben, id } = await posted('Sell the codes');
  await openNearbyGig(ben, 'Sell the codes');
  await openMyGig(ann, 'Sell the codes');
  if (taken) {
    await accept(ben);
    await ann.answer('Gig updated');
    await ann.sees('In progress');
  }
  const phone = who === 'ann' ? ann : ben;
  await phone.tap(button);
  await phone.dialogSays(question);

  await takeDown(id);
  // A stranger reading the gig isn't told; the two people in it are
  if (taken) await phone.answerWithNews('Gig updated', question, yes);
  else await phone.answer(question, yes);
  expect((await phone.answer(refused)).message).toMatch(/cancelled|accepted gig/i);
  if (taken) {
    await phone.sees('Cancelled');
    for (const gone of ['Cancel gig', 'Mark as done', "Confirm it's done"]) expect(phone.hasButton(gone)).toBe(false);
  } else {
    await phone.sees('Gigs near you');
  }
  expect(phone.device.dialogs).toEqual([]);
  expect(row(id)).toMatchObject({ status: 'CANCELLED', paymentStatus: 'REFUNDED' });
});

test('"Is the work done?" is up while the helper drops out and another takes the gig: the newcomer is not paid', async () => {
  const { ann, ben, cat, id } = await posted('Carry the boxes');
  await openNearbyGig(ben, 'Carry the boxes');
  await openMyGig(ann, 'Carry the boxes');
  await accept(ben);
  await ann.answer('Gig updated');
  await ann.tap("Confirm it's done");
  await ann.dialogSays('Is the work done?');

  // The phone is put down with the question up
  // An iPhone shows each piece of news over the question; Android holds it until that is answered
  const onTop = async () => {
    if (ann.device.os === 'ios') await ann.answer('Gig updated');
  };
  await ben.call('post', `/orders/${id}/cancel`);
  await onTop();
  await cat.call('post', `/orders/${id}/accept`);
  await onTop();
  await ann.sees('Chat with Cat');

  if (ann.device.os === 'ios') await ann.answer('Is the work done?', 'Complete');
  else {
    // Only the newest waits: who helps now
    const { message } = await ann.answerWithNews('Gig updated', 'Is the work done?', 'Complete');
    expect(message).toMatch(/Cat accepted/);
  }
  expect((await ann.answer('Could not complete this gig')).message).toMatch(/someone else/i);
  expect(row(id)).toMatchObject({ status: 'ACCEPTED', paymentStatus: 'PAID' });

  // Asked again about the one who is there now, it goes through
  await ann.tap("Confirm it's done");
  await ann.answer('Is the work done?', 'Complete');
  await ann.answer('Gig completed');
  expect(row(id)).toMatchObject({ status: 'COMPLETED', paymentStatus: 'PAID_OUT' });
});

test('the team takes the gig down while the reasons for a report are up: the report still arrives, once', async () => {
  const { ben, id } = await posted('Buy my account');
  await openNearbyGig(ben, 'Buy my account');
  await ben.tap('Report or block');
  await ben.answer('Options', 'Report');

  await takeDown(id);
  // Android's alerts hold three buttons, so this reason is on the second page
  await ben.answer('Why are you reporting this?', 'Scam or fraud');
  await ben.answer('Report sent');
  expect(database('SELECT reason FROM reports WHERE "orderId" = $1', [id])).toEqual([{ reason: 'SCAM' }]);
});

test('the helper drops out and another takes the gig while nobody reads the phone: the news is read in that order', async () => {
  const { ann, ben, cat, id } = await posted('Sweep the yard');
  await ben.call('post', `/orders/${id}/accept`);
  await openMyGig(ann, 'Sweep the yard');
  ann.putAway();
  const news = async (send: () => Promise<unknown>, text: string) => {
    await send();
    await ann.until(() => ann.news().some(({ message }) => message?.includes(text)), `the news "${text}"`);
  };
  await news(() => ben.call('post', `/orders/${id}/cancel`), 'Other people can take it again');
  await news(() => cat.call('post', `/orders/${id}/accept`), 'Cat accepted');

  const read: string[] = [];
  while (ann.device.dialogs.length) read.push((await ann.answer('Gig updated')).message!);
  expect(read[read.length - 1]).toContain('Cat accepted');
  expect(ann.buttons()).toContain('Chat with Cat');
});
