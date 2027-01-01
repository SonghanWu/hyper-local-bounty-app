import { Network, phoneFor, type Phone } from './support';
import { accept, chat, logIn, neighbours, newcomer, emailFor, openMyGig, openNearbyGig, postGig, somewhere } from './support/people';

/** Both people in the chat of a gig that was just accepted. */
async function talking(requester: Phone, helper: Phone, title: string) {
  await postGig(requester, title);
  await openNearbyGig(helper, title);
  await accept(helper);
  await openMyGig(requester, title);
  await requester.tap(`Chat with ${helper.owner}`);
  await helper.tap(`Chat with ${requester.owner}`);
  // Open on both phones, not only on its way
  for (const phone of [requester, helper]) await phone.type('Type a message', '');
}

/** The messages on screen, oldest first. */
const bubbles = (phone: Phone, said: string[]) => phone.lines().filter((line) => said.includes(line)).reverse();

test('short messages, both at once, other scripts and very long ones read the same on both phones', async () => {
  const location = somewhere();
  const email = emailFor('Ann');
  const ann = await newcomer(phoneFor('Ann'), location, email);
  const ben = await newcomer(phoneFor('Ben'), location);
  const annTablet = phoneFor('Ann');
  annTablet.device.location = location;
  await annTablet.openApp();
  await logIn(annTablet, email);
  await talking(ann, ben, 'Move boxes');
  await openMyGig(annTablet, 'Move boxes');
  await annTablet.tap('Chat with Ben');

  const long = `${'Third floor, no lift. '.repeat(80)}The end`;
  const said = ['hi', 'are you', 'there?', '我在楼下 🙋‍♀️👨‍👩‍👧', 'مرحبا، أنا هنا', long, 'ok'];
  for (const message of said.slice(0, 3)) await chat(ann, message);
  await ben.sees('there?');
  await chat(ben, said[3]);
  await ann.sees(said[3]);
  await chat(annTablet, said[4]);
  await ben.sees(said[4]);
  await chat(ben, said[5]);
  await ann.sees(said[5]);

  // Both typing at once: what arrives leaves the half-typed reply alone
  await ann.type('Type a message', 'ok');
  await chat(ben, 'one moment');
  await ann.sees('one moment');
  await ann.tap('send');
  said.splice(6, 1, 'one moment', 'ok');
  await ben.sees('ok');

  for (const phone of [ann, ben, annTablet]) {
    await phone.sees('ok');
    expect(bubbles(phone, said)).toEqual(said);
    await phone.goBack();
    await phone.tap(/^Chat with/);
    await phone.sees('ok');
    expect(bubbles(phone, said)).toEqual(said);
  }
});

test('a refused message does not take the ones around it with it', async () => {
  const location = somewhere();
  const network = await Network.start();
  try {
    const ann = await newcomer(phoneFor('Ann', network), location);
    const ben = await newcomer(phoneFor('Ben'), location);
    await talking(ann, ben, 'Party help');
    network.delayMs = 200;
    await chat(ann, 'Bring cups');
    await chat(ann, 'and cocaine');
    await chat(ann, 'and plates');
    await ann.answer('Message not sent');
    await ben.sees('and plates');
    await ann.sees('and plates');
    for (const phone of [ann, ben]) expect(bubbles(phone, ['Bring cups', 'and plates'])).toHaveLength(2);
    expect(ben.reads(/cocaine/)).toBe(false);
  } finally {
    network.stop();
  }
});

test('a new helper takes over while the requester is still in the chat', async () => {
  const [ann, ben, cat] = await neighbours('Ann', 'Ben', 'Cat');
  await talking(ann, ben, 'Water the garden');
  await chat(ann, 'Gate code is 4411');
  await ben.sees('Gate code is 4411');
  await ben.goBack();
  await ben.tap('Cancel gig');
  await ben.answer('Drop out of this gig?', 'Drop out');
  await ben.answer('You dropped out');
  await ann.answer('Gig updated');

  await openNearbyGig(cat, 'Water the garden');
  await accept(cat);
  await ann.answer('Gig updated');
  await cat.tap('Chat with Ann');
  await chat(ann, 'Welcome, the hose is out');
  await cat.sees('Welcome, the hose is out');
  expect(cat.reads('Gate code is 4411')).toBe(false);
  await chat(cat, 'On my way');
  await ann.sees('On my way');
});

test.each(['ios', 'android'] as const)('%s: refused while they were in another app: they read why once they are back', async (os) => {
  const location = somewhere();
  const network = await Network.start();
  try {
    const ann = await newcomer(phoneFor('Ann', network, os), location);
    const ben = await newcomer(phoneFor('Ben'), location);
    await talking(ann, ben, 'Party help');
    network.delayMs = 500;
    await chat(ann, 'Bring cocaine');
    await ann.goTo('background');
    await ann.until(() => ann.typedIn('Type a message') === 'Bring cocaine', 'to get the words back');
    await ann.goTo('active');
    await ann.answer('Message not sent');
    expect(ann.device.dialogs).toEqual([]);
  } finally {
    network.stop();
  }
});

// Nobody can ever read it: the helper has no chat any more, and the next one starts empty
test('writing after the helper dropped out is not passed off as sent', async () => {
  const [ann, ben] = await neighbours('Ann', 'Ben');
  await talking(ann, ben, 'Hang a picture');
  await ben.goBack();
  await ben.tap('Cancel gig');
  await ben.answer('Drop out of this gig?', 'Drop out');
  await ben.answer('You dropped out');
  await ann.answer('Gig updated');

  await chat(ann, 'Where did you go?');
  await ann.dialogSays('Message not sent');
});

test('a link followed by punctuation is only the link', async () => {
  const [ann, ben] = await neighbours('Ann', 'Ben');
  await talking(ann, ben, 'Order lunch');
  // No phone numbers, which a tap would call
  await chat(ann, 'I can pay $150, meet at 1200 Main St on 2027-01-02');
  await ben.sees('I can pay $150, meet at 1200 Main St on 2027-01-02');
  await chat(ann, '菜单在 https://example.com/menu，看一下');
  await ben.sees(/看一下/);
  // The underlined piece is a line of its own, and is what a tap opens
  expect(ben.lines().filter((line) => line.startsWith('https://'))).toEqual(['https://example.com/menu']);
});

test('a door code can be copied, and a screen reader can open what is in a message', async () => {
  const [ann, ben] = await neighbours('Ann', 'Ben');
  await talking(ann, ben, 'Pick up keys');
  const said = 'Code 4482, menu on example.com/menu or ask bob@example.com';
  await chat(ann, said);
  await ben.sees(/Code 4482/);
  const about = `Ann: ${said}`;
  expect(ben.offers(about)).toEqual(['Open example.com/menu', 'Open bob@example.com', 'Copy or share']);
  await ben.choose(about, 'Copy or share');
  expect(ben.device.shared).toEqual([said]);
  await ben.choose(about, 'Open example.com/menu');
  await ben.choose(about, 'Open bob@example.com');
  expect(ben.device.openedLinks.slice(-2)).toEqual(['http://example.com/menu', 'mailto:bob@example.com']);

  ben.device.noBrowser = true;
  await ben.choose(about, 'Open bob@example.com');
  await ben.answer('Could not open the link');
});

test('a link without http is the whole address, not its first half', async () => {
  const [ann, ben] = await neighbours('Ann', 'Ben');
  await talking(ann, ben, 'Meet there');
  const links = [
    'maps.app.goo.gl/Ab3xYz',
    'docs.google.com/document/d/1',
    'bbc.co.uk/news',
    'https://en.wikipedia.org/wiki/Mercury_(planet)',
    'example.com',
    'https://en.wikipedia.org/wiki/Café',
    'https://he.wikipedia.org/wiki/ירושלים',
    'maps.google.com/?q=شارع+5',
    'münchen.de',
    'bạnhmì.com',
  ];
  await chat(ann, `One ${links.join(' two ')} end`);
  await ben.sees(/^ end$|end$/);
  expect(ben.lines().filter((line) => links.includes(line))).toEqual(links);
  await chat(ann, 'I am done.See you');
  await ben.sees('I am done.See you');
  await chat(ann, 'Mail jo.smith@mail.example.com (or example.org/a).');
  await ben.sees(/Mail jo/);
  expect(ben.lines()).toContain('example.org/a');
  expect(ben.lines().some((line) => /^(jo|smith|mail)\b[\w.]*$/.test(line))).toBe(false);
});

test('a message that waits for the signal is on screen as being sent, once, and then as sent', async () => {
  const location = somewhere();
  const network = await Network.start();
  try {
    const ann = await newcomer(phoneFor('Ann', network), location);
    const ben = await newcomer(phoneFor('Ben'), location);
    await talking(ann, ben, 'Walk the dog');
    await ann.isLive();
    const shown = () => ann.lines().filter((line) => line === 'On my way').length;
    network.cut();
    await chat(ann, 'On my way');
    await ann.sees('Sending…');
    expect(shown()).toBe(1);
    // Leaving the chat and coming back doesn't hide it
    await ann.goBack();
    await ann.tap(/^Chat with/);
    network.restore();
    await ben.sees('On my way');
    await ann.doesNotSee('Sending…');
    await ann.sees('On my way');
    expect(shown()).toBe(1);

    network.cut();
    await chat(ann, 'Are you there?');
    await ann.sees('Sending…');
    await ann.answer('Message not sent');
    await ann.doesNotSee('Sending…'); // it is back in the field
    expect(ann.typedIn('Type a message')).toBe('Are you there?');
  } finally {
    network.stop();
  }
});

test('messages typed while the signal blinks arrive in the order they were typed', async () => {
  const location = somewhere();
  const network = await Network.start();
  try {
    const ann = await newcomer(phoneFor('Ann', network), location);
    const ben = await newcomer(phoneFor('Ben'), location);
    await talking(ann, ben, 'Find the right door');
    // Which one the server stores first is luck, so give it a few goes
    for (let round = 1; round <= 3; round++) {
      const said = ['Go in', 'then left', 'up the stairs', 'second door', 'knock twice'].map((m) => `${m} (${round})`);
      network.cut();
      for (const message of said) await chat(ann, message);
      network.restore();
      for (const message of said) await ben.sees(message);
      expect(bubbles(ben, said)).toEqual(said);
    }
  } finally {
    network.stop();
  }
});

test('no signal for four seconds, as in a lift: what was typed arrives by itself', async () => {
  const location = somewhere();
  const network = await Network.start();
  try {
    const ann = await newcomer(phoneFor('Ann', network), location);
    const ben = await newcomer(phoneFor('Ben'), location);
    await talking(ann, ben, 'Meet at the lift');
    // When the phone tries again is partly luck, so give it a few goes
    for (let round = 1; round <= 3; round++) {
      const said = [`Going down (${round})`, `Back up (${round})`];
      network.cut();
      for (const message of said) await chat(ann, message);
      await new Promise((resolve) => setTimeout(resolve, 4000));
      network.restore();
      for (const message of said) await ben.sees(message);
      expect(bubbles(ben, said)).toEqual(said);
      expect(ann.device.dialogs).toEqual([]);
    }
  } finally {
    network.stop();
  }
});

test('two long messages that come back together can be shortened and sent one by one', async () => {
  const location = somewhere();
  const network = await Network.start();
  try {
    const ann = await newcomer(phoneFor('Ann', network), location);
    const ben = await newcomer(phoneFor('Ben'), location);
    await talking(ann, ben, 'Assemble a wardrobe');
    const [first, second] = ['First the frame. '.repeat(75).trim(), 'Then the doors. '.repeat(75).trim()];
    network.cut();
    await chat(ann, first);
    await chat(ann, second);
    await ann.answer(/not sent|Slow/);
    await ann.answer(/not sent|Slow/);
    network.restore();

    const both = () => ann.typedIn('Type a message');
    await ann.until(() => both().includes(first) && both().includes(second), 'to find both messages in the field');
    await ann.tap('send');
    expect((await ann.answer('Message not sent')).message).toContain('2000');
    await ann.until(() => both().includes(first) && both().includes(second), 'to still have both');

    await chat(ann, first);
    await ben.sees(first);
    await chat(ann, second);
    await ben.sees(second);
    // A paste that is too long is not cut off without a word
    await ann.type('Type a message', 'm'.repeat(2001));
    await ann.tap('send');
    expect((await ann.answer('Message not sent')).message).toContain('2000');
    await ann.until(() => both().length === 2001, 'to still have all of it');
    // A whole book would make the server hang up, again on every try
    await ann.type('Type a message', 'm'.repeat(1_200_000));
    await ann.tap('send');
    await ann.answer('Message not sent');
    await ann.type('Type a message', '');
    await chat(ann, 'In short: yes');
    await ben.sees('In short: yes');
  } finally {
    network.stop();
  }
});
