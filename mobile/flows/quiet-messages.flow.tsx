/** Messages that no other flow reads. */
import { Network, phoneFor } from './support';
import { emailFor, fillInGig, newcomer, openNearbyGig, postGig, somewhere } from './support/people';

let network: Network;
beforeEach(async () => {
  network = await Network.start();
});
afterEach(() => network.stop());

(process.env.FLOW_OS === 'android' ? test.each(['No thanks', 'Turn on']) : test.skip.each([]))(
  'alerts switched on with location off, answered "%s"',
  async (button) => {
    const where = somewhere();
    await postGig(await newcomer(phoneFor('Bo', network), where), 'Rake leaves');
    const ann = await newcomer(phoneFor('Ann', network), where);
    await ann.sees('Rake leaves');
    await ann.toggle('Alerts for new gigs');
    ann.device.locationOn = false;
    await ann.toggle('Alerts for new gigs');
    await ann.answer('Turn on device location?', button);
    await ann.rest();
    if (button === 'No thanks') await ann.answer('Location is off');
    else expect(ann.device.dialogs).toEqual([]);
  },
);

test('no signal when asking for the code, and when reporting', async () => {
  const where = somewhere();
  await postGig(await newcomer(phoneFor('Bo', network), where), 'Wash car');
  const eve = phoneFor('Eve', network);
  eve.device.location = { ...where };
  await eve.openApp();
  await eve.tap('Create account');
  await eve.type('Name', 'Eve');
  await eve.type('Email', emailFor('Eve', 'example.com'));
  await eve.type('Password', 'Sunny123day');
  await eve.type('Confirm password', 'Sunny123day');
  await eve.tap('Create account');
  await eve.tap("I'll do this later");
  await fillInGig(eve, 'My first gig');
  await eve.sees('Verify your email first').catch(() => {});
  network.cut();
  await eve.answer('Verify your email first', 'Send code');
  await eve.answer('Could not send a code');
  network.restore();
  await openNearbyGig(eve, 'Wash car');
  await eve.tap('Report or block');
  await eve.answer('Options', 'Report');
  network.cut();
  await eve.answer('Why are you reporting this?', 'Scam or fraud');
  const said = await eve.answer('Could not send report');
  expect(said.message).toMatch(/^About your report of .+: Can't reach PinGig/);
});
