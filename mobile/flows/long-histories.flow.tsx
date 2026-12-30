import { Network, phoneFor, sentToHelper, type Phone } from './support';
import { accept, chat, neighbours, newcomer, openMyGig, openNearbyGig, postGig, somewhere } from './support/people';
import { finishedGig, paidGig, setUpPayouts } from './support/seed';

/** Gig rows on screen, by title, from the top. */
const rows = (phone: Phone, pattern: RegExp) => phone.lines().filter((line) => pattern.test(line));

test('seventy messages, leaving and coming back: the newest are there, and the first can still be read', async () => {
  const [ann, ben] = await neighbours('Ann', 'Ben');
  await postGig(ann, 'Sort the garage');
  await openNearbyGig(ben, 'Sort the garage');
  await accept(ben);
  await openMyGig(ann, 'Sort the garage');
  await ann.tap('Chat with Ben');
  await ben.tap('Chat with Ann');

  const said = Array.from({ length: 70 }, (_, i) => `Box number ${i + 1}`);
  for (const [i, message] of said.entries()) {
    const [from, to] = i % 7 < 4 ? [ann, ben] : [ben, ann];
    await chat(from, message);
    await to.sees(message);
  }
  for (let round = 0; round < 3; round++) {
    await ann.goBack();
    await ann.tap('Chat with Ben');
    await ann.sees('Box number 70');
  }
  await ben.goBack();
  await ben.goBack();
  await openMyGig(ben, 'Sort the garage', 'Helping');
  await ben.tap('Chat with Ann');
  await ben.sees('Box number 70');

  for (const phone of [ann, ben]) {
    // The chat starts at the newest
    expect(await phone.readThrough(/^Box number \d+$/)).toEqual([...said].reverse());
  }
});

test('a helper with 26 finished gigs: every one is listed, and the wallet matches what was sent', async () => {
  const [ann, hal] = await neighbours('Ann', 'Hal');
  await setUpPayouts(hal);
  const rewards = [10, 10.03, 10.1, 10.5, 11.11, 12.34, 13.33, 15, 17.77, 19.99, 20.01, 22.22, 25];
  const gigs: Array<{ id: string; title: string; reward: number }> = [];
  for (const [i, reward] of [...rewards, ...rewards.map((r) => r * 7)].entries()) {
    const title = `Errand ${i + 1}`;
    const amount = Math.round(reward * 100) / 100;
    gigs.push({ id: await finishedGig(ann, hal, title, amount), title, reward: amount });
  }
  const sent = await Promise.all(gigs.map((gig) => sentToHelper(gig.id)));
  const newestFirst = gigs.map((gig) => gig.title).reverse();

  await hal.tap('Wallet');
  await hal.sees('Earned: Errand 26');
  for (let i = 0; i < 4; i++) await hal.pullToRefresh();
  await hal.sees('Earned: Errand 1');
  expect(rows(hal, /^Earned: /)).toEqual(newestFirst.map((title) => `Earned: ${title}`));
  expect(rows(hal, /^\+\$/)).toEqual([...sent].reverse().map((amount) => `+${amount}`));
  await ann.tap('Wallet');
  await ann.sees('Paid: Errand 26');
  expect(rows(ann, /^−\$/)).toEqual(gigs.map((gig) => `−$${gig.reward.toFixed(2)}`).reverse());

  // An old payment opens its gig, which promised the same amount
  for (const i of [1, 12]) {
    await hal.tap(new RegExp(`^Earned: Errand ${i + 1}$`));
    await hal.sees(`The helper receives ${sent[i]} after PinGig's 15% fee.`);
    await hal.goBack();
  }

  await hal.tap('My gigs');
  await hal.tap(/^Helping \(/);
  await hal.sees('Helping (26)');
  expect(await hal.readThrough(/^Errand \d+$/)).toEqual(newestFirst);
});

test('a crowded list, refreshed again and again, stays complete and nearest first', async () => {
  const location = somewhere();
  const ann = await newcomer(phoneFor('Ann'), location);
  const ben = await newcomer(phoneFor('Ben'), location);
  const titles = Array.from({ length: 30 }, (_, i) => `Chore ${i + 1}`);
  // Each a block further north than the one before, posted in a jumbled order
  for (let n = 0; n < 30; n++) {
    const i = (n * 7) % 30;
    ann.device.location = { ...location, latitude: location.latitude + i * 0.002 };
    await paidGig(ann, titles[i]);
  }

  await ben.tap('Nearby');
  await ben.tap('10 km');
  for (let i = 0; i < 6; i++) await ben.pullToRefresh();
  await ben.sees('Chore 1');
  expect(await ben.readThrough(/^Chore \d+$/)).toEqual(titles);

  // Take one, and come back to a list without it
  await ben.tap('Chore 3');
  await accept(ben);
  await ben.goBack();
  await ben.pullToRefresh();
  await ben.doesNotSee('Chore 3');
  expect(await ben.readThrough(/^Chore \d+$/)).toEqual(titles.filter((title) => title !== 'Chore 3'));
});

test('switching tabs and distances faster than a slow connection answers', async () => {
  const location = somewhere();
  const network = await Network.start();
  try {
    const ann = await newcomer(phoneFor('Ann'), location);
    const ben = await newcomer(phoneFor('Ben', network), location);
    await paidGig(ann, 'Around the corner');
    ann.device.location = { ...location, latitude: location.latitude + 0.03 };
    await paidGig(ann, 'Across town');
    network.delayMs = 400;
    for (let round = 0; round < 4; round++) {
      for (const tab of ['Map', 'My gigs', 'Wallet', 'Profile', 'Nearby']) await ben.tap(tab);
      await ben.tap('10 km');
      await ben.tap('500 m');
    }
    await ben.sees('Around the corner');
    // Late answers for the wider search must not come back
    for (let i = 0; i < 15; i++) await ben.rest();
    expect(ben.reads('Across town')).toBe(false);
    expect(ben.device.dialogs).toEqual([]);
    await ben.tap('10 km');
    await ben.sees('Across town');
    await ben.tap('My gigs');
    await ben.sees('Posted (0)');
    await ben.tap('Wallet');
    await ben.sees('No payments yet');
    await ben.tap('Profile');
    await ben.sees('Save changes');
    expect(ben.device.dialogs).toEqual([]);
  } finally {
    network.stop();
  }
});
