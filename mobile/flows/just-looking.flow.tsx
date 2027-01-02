/**
 * Every button of every page, tapped by someone who only wants to see what it does
 * and then presses Android's back button: nothing is sent, and the page is as it was.
 */
import { ServerTrouble } from './support';
import { busyAnn, PAGES, settled } from './support/pages';

let server: ServerTrouble;
beforeEach(async () => {
  server = await ServerTrouble.start();
});
afterEach(() => server.stop());

const TABS = ['Nearby', 'Map', 'My gigs', 'Wallet', 'Profile'];
/** These change what is shown, and say so. */
const CHANGES_THE_VIEW = /^(\d+ k?m|Show my location|Gig: .*|(Posted|Helping) \(.*|Change password)$/;
/** These do at once what they say. */
const SENDS = ['Save changes', 'Update payout details'];

test.each(Object.keys(PAGES))('%s: each button, and back', async (page) => {
  const { ann } = await busyAnn(server, 'android');
  await ann.goHome();
  // Nearby was last looked at before there were any gigs
  await ann.leaveAndReturn();
  await PAGES[page](ann);
  const before = await settled(ann);
  const wrong: string[] = [];
  const buttons = [...new Set(ann.buttons())].filter((label) => !TABS.includes(label) && !CHANGES_THE_VIEW.test(label) && !SENDS.includes(label));
  const depth = ann.depth();
  const isElsewhere = () => ann.device.dialogs.length > 0 || ann.device.modalOnScreen || ann.depth() !== depth;
  for (const label of buttons) {
    server.asked.length = 0;
    // A row of a list is found by what it is about
    const gig = /Fix the fence|Rake the leaves|Water the plants/.exec(label)?.[0];
    await ann.tap(gig ? new RegExp(gig) : label);
    await settled(ann, 5);
    // Out of a question with two pages, a form or another screen
    for (let i = 0; i < 4 && isElsewhere(); i++) {
      // News has to be put away
      if (ann.device.dialogs[0]?.buttons.length === 1) ann.device.dialogs.pop()!.buttons[0].onPress?.();
      else await ann.back();
      // A form takes a moment to slide away
      await settled(ann, 6);
    }
    const sent = server.asked.filter((each) => !/^GET|\/socket.io|location/.test(each));
    const after = await settled(ann, 3);
    if (sent.length) wrong.push(`${label}: sent ${sent}`);
    if (after !== before) {
      wrong.push(`${label}: not as it was: ${after.replace(/\n/g, ' | ')}`);
      await ann.goHome();
      await PAGES[page](ann);
      await settled(ann);
    }
  }
  expect(wrong).toEqual([]);
});
