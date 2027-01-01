/**
 * One gig from sign-up to report, and the screens for when something fails,
 * read by ear and measured for large text and small fingers on every page.
 */
import { AccessibilityInfo, StyleSheet } from 'react-native';
import type { ReactTestInstance } from 'react-test-renderer';
import { phoneFor, ServerTrouble, type Phone } from './support';
import { accept, chat, newcomer, openMyGig, openNearbyGig, postGig, somewhere } from './support/people';
import { unclear } from './support/walker';
import { PIN } from './support/pin';

const problems = new Set<string>();
beforeEach(() => problems.clear());

const styleOf = (node: ReactTestInstance) => Object.assign({}, ...[node.props.style].flat(Infinity).filter(Boolean));
const inside = (node: ReactTestInstance): ReactTestInstance[] =>
  node.children.flatMap((child) =>
    typeof child === 'string' ? [] : [...(typeof child.type === 'string' ? [child] : []), ...inside(child)],
  );
const textIn = (node: any): string => (typeof node === 'string' ? node : node.children.map(textIn).join(''));

/** How high (or wide) something says it is, itself or by the largest thing in it. */
function size(node: ReactTestInstance, side: 'height' | 'width'): number | undefined {
  const style = styleOf(node);
  const own = style[side] ?? style[side === 'height' ? 'minHeight' : 'minWidth'];
  if (typeof own === 'number') return own;
  const within = inside(node).map((n) => styleOf(n)[side]).filter((n) => typeof n === 'number');
  const padding = 2 * (style[side === 'height' ? 'paddingVertical' : 'paddingHorizontal'] ?? style.padding ?? 0);
  return within.length ? Math.max(...within) + padding : undefined;
}

/** The tab bar keeps its size on purpose, as iOS's own apps do. */
const TABS = ['Nearby', 'Map', 'My gigs', 'Wallet', 'Profile'];

function measure(phone: Phone, where: string) {
  for (const node of phone.elements()) {
    const { props } = node;
    const type = node.type as string;
    const style = styleOf(node);
    const name = props.accessibilityLabel ?? textIn(node);

    // Links within a sentence are as high as their line
    if (props.onClick && type !== 'Text' && type !== 'TextInput' && props.accessible !== false && !PIN.test(name) && !/, tab, /.test(name) && !TABS.includes(name)) {
      const slop = (a: string) => (typeof props.hitSlop === 'number' ? props.hitSlop : (props.hitSlop?.[a] ?? 0));
      const height = size(node, 'height');
      const width = size(node, 'width');
      if (height && height + slop('top') + slop('bottom') < 44) problems.add(`${where}: "${name}" is ${height} high`);
      if (width && width + slop('left') + slop('right') < 44) problems.add(`${where}: "${name}" is ${width} wide`);
    }

    if (type === 'Text' && props.allowFontScaling === false && !TABS.includes(name)) problems.add(`${where}: "${name}" never grows`);

    // At twice the text size, a box of a fixed height still has to hold its lines
    if (typeof style.height === 'number' && type !== 'Text') {
      const needed = inside(node)
        .filter((n) => (n.type as string) === 'Text')
        .reduce((sum, text) => {
          const { lineHeight = (styleOf(text).fontSize ?? 14) * 1.2 } = styleOf(text);
          const lines = textIn(text).split('\n').length;
          return sum + lines * lineHeight * Math.min(2, text.props.maxFontSizeMultiplier ?? 2);
        }, 0);
      if (needed > style.height && type !== 'RCTScrollView' && !TABS.every((tab) => textIn(node).includes(tab))) {
        problems.add(`${where}: "${textIn(node)}" needs ${needed} of a fixed ${style.height}`);
      }
    }

    // Two texts side by side, one of which takes what the other leaves
    if (style.flexDirection === 'row' && style.flexWrap !== 'wrap') {
      const texts = node.findAll((n) => (n.type as unknown) === 'Text' && n.parent?.parent === node);
      const gives = (t: ReactTestInstance) => !!(styleOf(t).flex || styleOf(t).flexShrink);
      const rigid = texts.find((t) => !gives(t) && textIn(t).length > 14);
      if (rigid && texts.some(gives)) problems.add(`${where}: "${textIn(rigid)}" squeezes what is beside it`);
    }
  }
}

function look(phone: Phone, where: string, onlyRead?: string[]) {
  unclear(phone, where, onlyRead).forEach((problem) => problems.add(problem));
  measure(phone, where);
}

const announced = jest.spyOn(AccessibilityInfo, 'announceForAccessibility');

/** Read out on an iPhone, and on Android by a live region around it. */
async function isAnnounced(phone: Phone, words: string) {
  await phone.sees(words);
  // VoiceOver has to be told. TalkBack reads the live region by itself
  if (phone.device.os === 'ios') await phone.until(() => announced.mock.calls.some(([said]) => said.startsWith(words)), `"${words}" to be announced`);
  const live = phone
    .elements()
    .some((n) => n.props.accessibilityLiveRegion === 'polite' && textIn(n).includes(words));
  expect({ words, live }).toEqual({ words, live: true });
}

test('a gig from sign-up to report, by ear and with large text', async () => {
  const location = somewhere();
  const ann = phoneFor('Ann');
  const ben = phoneFor('Ben');
  ann.device.location = { ...location };
  await ann.openApp();
  look(ann, 'Log in');
  await ann.tap('Create account');
  look(ann, 'Create account');
  await ann.goBack();
  await newcomer(ann, location);
  await newcomer(ben, location);
  look(ann, 'Nearby');

  await ann.tap('Post a gig');
  look(ann, 'New gig');
  await ann.tap('Close');
  await postGig(ann, 'Water the plants');
  await openNearbyGig(ben, 'Water the plants');
  look(ben, 'Open gig');
  await accept(ben);
  look(ben, 'Accepted gig');
  await ann.tap('My gigs');
  look(ann, 'My gigs');
  await openMyGig(ann, 'Water the plants');

  await ann.tap('Chat with Ben');
  await ben.tap('Chat with Ann');
  await chat(ben, 'On my way');
  await ann.sees('On my way');
  look(ann, 'Chat', ['On my way']);
  await ann.goBack();
  await ben.goBack();

  await ben.tap('Mark as done');
  await ben.answer('Work finished?', 'Mark as done');
  await ben.sees('Waiting for confirmation');
  look(ben, 'Marked done');
  await ann.answer('Gig updated');
  await ann.sees('Is the work done?');
  look(ann, 'Asked to confirm');
  await ann.tap("Confirm it's done");
  await ann.answer('Is the work done?', 'Complete');
  await ann.answer('Gig completed');
  await ann.sees('This gig earned you a stamp');
  look(ann, 'Completed gig');

  await ann.tap('Report or block');
  await ann.answer('Options', 'Report');
  await ann.answer('Why are you reporting this?', 'Spam');
  await ann.answer('Report sent');
  await ann.goHome();
  await ann.tap('Wallet');
  await ann.sees('Paid: Water the plants');
  look(ann, 'Wallet');
  await ann.tap('Profile');
  await ann.sees('Stamps');
  look(ann, 'Profile');
  await ann.tap(/First ask/i);
  await ann.sees('Earned');
  look(ann, 'A stamp up close');
  // With large text on a small phone, the way out is reached by scrolling
  const close = () => ann.elements().find((n) => (n.type as string) === 'RCTScrollView' && textIn(n).includes('Earned'));
  expect(close() && textIn(close())).toContain('Close');
  expect([...problems]).toEqual([]);
});

test('what goes wrong is read out: the list, the map, a chat and the wallet', async () => {
  const location = somewhere();
  const trouble = await ServerTrouble.start();
  try {
    const ann = await newcomer(phoneFor('Ann', trouble), location);
    const ben = await newcomer(phoneFor('Ben'), location);
    await postGig(ann, 'Carry the boxes');
    await openNearbyGig(ben, 'Carry the boxes');
    await accept(ben);
    await openMyGig(ann, 'Carry the boxes');

    trouble.on(/^GET \/chat\//, { status: 500 });
    await ann.tap('Chat with Ben');
    await isAnnounced(ann, "Couldn't open this chat");
    look(ann, "Chat that couldn't open");
    await ann.goHome();

    trouble.on(/^GET \/orders\/nearby/, { status: 500 });
    await ann.tap('Map');
    await isAnnounced(ann, "Can't load gigs, trying again");
    look(ann, 'Map without gigs');
    await ann.tap('Nearby');
    // A list that is on screen stays; another distance has to be asked for
    trouble.on(/^GET \/orders\/nearby/, { status: 500 });
    await ann.tap('2 km');
    await isAnnounced(ann, "Couldn't load gigs");
    look(ann, 'List that failed');

    trouble.on(/^GET \/wallet\//, { status: 500 });
    await ann.tap('Wallet');
    await ann.answer("Couldn't load your wallet");
    await isAnnounced(ann, "Couldn't load your wallet");
    look(ann, 'Wallet that failed');

    // Switched off, and no position from before
    await ann.closeApp();
    ann.device.locationOn = false;
    ann.device.lastKnown = null;
    // Android asks to switch it on, once by each screen that needs it
    const declines = () => ann.device.os === 'android' && ann.answer('Turn on device location?', 'No thanks');
    await ann.openApp();
    await declines();
    await ann.tap('Map');
    await declines();
    await isAnnounced(ann, 'Turn on location to see gigs');
    look(ann, 'Map without a position');
    expect([...problems]).toEqual([]);
  } finally {
    trouble.stop();
  }
});

/** What is not in anything that scrolls, and so takes its room from what does. */
function standsStill(phone: Phone, words: string | RegExp): boolean {
  let node: ReactTestInstance | null = phone
    .elements()
    .find((n) => (n.type as unknown) === 'Text' && (typeof words === 'string' ? textIn(n) === words : words.test(textIn(n))))!;
  if (!node) throw new Error(`"${words}" is not on screen`);
  for (; node; node = node.parent) if ((node.type as unknown) === 'RCTScrollView') return false;
  return true;
}

test.each([
  ['the normal size', 1],
  ["the iPhone's largest text", 3.57],
])('at %s, what stands still leaves room for the gig, the list and what a payment was for', async (_, fontScale) => {
  const small = fontScale === 1;
  const location = somewhere();
  const ann = phoneFor('Ann');
  const ben = phoneFor('Ben');
  ann.device.fontScale = ben.device.fontScale = fontScale;
  await newcomer(ann, location);
  await newcomer(ben, location);
  expect(standsStill(ann, 'Gigs near you')).toBe(small);
  await postGig(ann, 'Carry the piano');
  await openNearbyGig(ben, 'Carry the piano');
  expect(standsStill(ben, /^Accept for/)).toBe(small);
  // On two lines a label is still in the middle, and doesn't push the icon beside it off the button
  const label = ben.elements().find((n) => (n.type as unknown) === 'Text' && /^Accept for/.test(textIn(n)))!;
  expect(StyleSheet.flatten(label.props.style)).toMatchObject({ textAlign: 'center', flexShrink: 1 });
  await accept(ben);
  await ben.tap('Mark as done');
  await ben.answer('Work finished?', 'Mark as done');
  await ann.tap('My gigs');
  // Its end says what to do
  const asked = await ann.until(() => ann.elements().some((n) => (n.type as unknown) === 'Text' && /please check$/.test(textIn(n))), 'the gig to ask for an answer').then(
    () => ann.elements().find((n) => (n.type as unknown) === 'Text' && /please check$/.test(textIn(n)))!,
  );
  expect(asked.props.numberOfLines).toBeUndefined();
  for (const choice of ['Posted (1)', 'Helping (0)']) expect(standsStill(ann, choice)).toBe(small);
  await ann.tap('Helping (0)');
  await ann.tap('Posted (1)');
  await ann.sees('Carry the piano');
  await openMyGig(ann, 'Carry the piano');
  await ann.sees('Is the work done?');
  const title = ann.elements().find((n) => (n.type as unknown) === 'Text' && n.props.accessibilityRole === 'header' && textIn(n) === 'Carry the piano')!;
  let row = title.parent;
  while (row && typeof row.type !== 'string') row = row.parent;
  // The coin beside it would leave room for a few letters a line
  expect(StyleSheet.flatten(row!.props.style).flexDirection === 'row').toBe(small);
  for (const button of ["Confirm it's done", 'Report a problem', 'Chat with Ben']) expect(standsStill(ann, button)).toBe(small);
  await ann.tap("Confirm it's done");
  await ann.answer('Is the work done?', 'Complete');
  await ann.answer('Gig completed');
  await ann.goHome();
  await ann.tap('Wallet');
  await ann.sees('Paid: Carry the piano');
  const text = (words: string | RegExp) => ann.elements().find((n) => (n.type as unknown) === 'Text' && textIn(n).match(words))!;
  const box = (node: ReactTestInstance | null) => {
    do node = node!.parent;
    while (node && typeof node.type !== 'string');
    return node;
  };
  await ben.goHome();
  await ben.tap('Wallet');
  const note = await ben.until(() => ben.reads(/^Sent to your bank/), 'for when it is sent').then(
    () => ben.elements().find((n) => (n.type as unknown) === 'Text' && /^Sent to your bank/.test(textIn(n)))!,
  );
  // The button is right below it
  expect(StyleSheet.flatten(note.props.style).marginBottom).toBe(18);
  const isBeside = box(text('Paid: Carry the piano')) !== box(text(/^−\$/));
  expect(isBeside).toBe(small);
});

test('with large text, a gig on the list still says in full how far it is and when it was posted', async () => {
  const location = somewhere();
  const ann = phoneFor('Ann');
  const ben = phoneFor('Ben');
  ben.device.fontScale = 2;
  await newcomer(ann, location);
  await newcomer(ben, location);
  await postGig(ann, 'Carry the cello');
  for (let i = 0; i < 20 && !ben.reads('Carry the cello'); i++) await ben.pullToRefresh();
  const meta = ben.elements().find((n) => (n.type as unknown) === 'Text' && /away, posted/.test(textIn(n)))!;
  expect(meta.props.numberOfLines).toBeUndefined();
});
