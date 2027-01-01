/**
 * A screen whose gig changed while it was still waiting for an answer.
 */
import { database, phoneFor, ServerTrouble, type Phone } from './support';
import { logIn, newcomer, openMyGig, postGig, emailFor, somewhere } from './support/people';

let server: ServerTrouble;
beforeEach(async () => {
  server = await ServerTrouble.start();
});
afterEach(() => server.stop());

const TITLE = 'What do you need done?';
const valueOf = (phone: Phone, label: string) =>
  phone.elements().find((n) => n.props.accessibilityLabel === label && n.props.onChangeText !== undefined)?.props
    .value;

test('saved, left while the page still reloads, changed on the other phone: the form shows the newer words', async () => {
  const spot = somewhere();
  const email = emailFor('Ann');
  const mine = phoneFor('Ann', server);
  await newcomer(mine, spot, email);
  const tablet = phoneFor('Ann');
  tablet.device.location = { ...spot };
  await tablet.openApp();
  await logIn(tablet, email);
  await tablet.sees('Gigs near you');

  await postGig(mine, 'First words');
  await openMyGig(mine, 'First words');
  const [{ id }] = database(`SELECT id FROM orders WHERE title = 'First words' ORDER BY "createdAt" DESC LIMIT 1`) as { id: string }[];

  await mine.tap('Edit gig');
  await mine.type(TITLE, 'Second words');
  // Saving works; only the look at the gig afterwards is slow
  const release = server.hold(new RegExp(`^GET /orders/${id}$`));
  await mine.tap('Save changes');
  for (let i = 0; i < 100 && !release.answered(); i++) await mine.rest();
  expect(release.answered()).toBe(true);
  await mine.goBack();

  await openMyGig(tablet, 'Second words');
  await tablet.tap('Edit gig');
  await tablet.type(TITLE, 'Third words');
  await tablet.tap('Save changes');
  await tablet.savedChanges();
  await tablet.sees('Third words');

  await mine.tap('Nearby');
  await openMyGig(mine, 'Third words');
  await mine.tap('Edit gig');
  expect(valueOf(mine, TITLE)).toBe('Third words');
  release();
});

test('the edit form is closed while saving is still on its way: it stays closed and the new words show', async () => {
  const ann = await newcomer(phoneFor('Ann', server));
  await postGig(ann, 'Old words');
  await openMyGig(ann, 'Old words');
  await ann.tap('Edit gig');
  await ann.type(TITLE, 'New words');
  const release = server.hold(/^PUT \/orders\//);
  await ann.tap('Save changes');
  for (let i = 0; i < 100 && !release.answered(); i++) await ann.rest();
  await ann.tap('Close');
  release();
  await ann.sees('New words');
  await ann.tap('Edit gig');
  expect(valueOf(ann, TITLE)).toBe('New words');
});
