import { phoneFor, sentToHelper, type Phone } from './support';
import {
  accept,
  chat,
  emailFor,
  fillInGig,
  neighbours,
  newcomer,
  openMyGig,
  openNearbyGig,
  postGig,
  somewhere,
} from './support/people';

async function fillForm(phone: Phone, title: string, details: string, reward: string) {
  await phone.tap('Nearby');
  await phone.tap('Post a gig');
  await phone.type('What do you need done?', title);
  await phone.type('Details (optional)', details);
  await phone.type('Reward in dollars', reward);
  await phone.tap('Continue to payment');
}

async function meet(requester: string, helper: string) {
  const location = somewhere();
  const one = await newcomer(phoneFor(requester), location, emailFor('one'));
  const two = await newcomer(phoneFor(helper), location, emailFor('two'));
  return [one, two] as const;
}

test('an emoji in front of a name: the round picture shows the emoji, not half of it', async () => {
  const [rosa, ben] = await meet('🌻 Rosa', 'Ben');
  await postGig(rosa, 'Pick up seeds 🌱');
  await openNearbyGig(ben, 'Pick up seeds 🌱');
  await ben.sees('🌻 Rosa');
  // A lone half of an emoji is drawn as a broken character
  expect(ben.lines().filter((line) => /\p{Surrogate}/u.test(line))).toEqual([]);
  expect(ben.reads('🌻')).toBe(true);
});

test('Chinese and Arabic, pasted with spaces and line breaks, reach the other phone intact', async () => {
  const [wang, layla] = await meet('王小明', 'ليلى حسن');
  const details = '三楼，没有电梯。\nالطابق الثالث\n\n谢谢 🙏';
  wang.device.card = 'pay';
  await fillForm(wang, '  帮我取快递  ', `\n  ${details}  \n`, '20,50');
  await wang.answer('Gig posted');

  await openNearbyGig(layla, '帮我取快递');
  await layla.sees(details);
  await layla.sees('王小明');
  await layla.sees('$20.50');
  await openMyGig(wang, '帮我取快递');
  await accept(layla);
  await wang.answer('Gig updated');
  await wang.tap('Chat with ليلى حسن');
  await layla.tap('Chat with 王小明');
  await chat(wang, '  你好！\n我在门口 👋  ');
  await layla.sees('你好！\n我在门口 👋');
  await chat(layla, 'أنا في الطريق');
  await wang.sees('أنا في الطريق');
  await wang.goBack();
  await layla.goBack();

  await wang.tap("Confirm it's done");
  await wang.answer('Is the work done?', 'Complete');
  await wang.answer('Gig completed');
  await layla.answer('Gig updated');
  const sent = await sentToHelper((await wang.myGigs())[0].id);
  await layla.goBack();
  await layla.tap('Wallet');
  await layla.sees('Earned: 帮我取快递');
  await layla.sees(`+${sent}`);
});

test('the longest title, details, message and name, without a single space, arrive whole', async () => {
  const name = 'Wolfeschlegelsteinhausen'.repeat(2) + 'ff';
  const [long, ben] = await meet(name, 'Ben');
  const title = 'T'.repeat(100);
  const details = 'd'.repeat(500);
  const message = 'm'.repeat(2000);
  long.device.card = 'pay';
  await fillForm(long, title, details, '20');
  await long.answer('Gig posted');

  await openNearbyGig(ben, title);
  await ben.sees(details);
  await ben.sees(name);
  await openMyGig(long, title);
  await accept(ben);
  await long.answer('Gig updated');
  await long.tap('Chat with Ben');
  await ben.tap(`Chat with ${name}`);
  await chat(long, message);
  await ben.sees(message);
  await long.goBack();
  await ben.goBack();
  await ben.goBack();
  await ben.tap('My gigs');
  await ben.tap(/^Helping \(/);
  await ben.sees(title);
});

test('instructions that are too long are not cut off: they say by how much, and a text of exactly the limit is posted whole', async () => {
  const [ann, ben] = await neighbours('Ann', 'Ben');
  const end = ' and the key is under the mat.';
  const details = '🛋️'.repeat(3) + 'd'.repeat(1000 - 6 - end.length) + end;
  await ann.tap('Nearby');
  await ann.tap('Post a gig');
  await ann.paste('What do you need done?', 'Move a couch');
  await ann.paste('Details (optional)', `Hello! ${details}`);
  await ann.type('Reward in dollars', '20');
  await ann.tap('Continue to payment');
  await ann.sees('Shorten the details by 7 characters. The most is 1000.');
  expect(ann.typedIn('Details (optional)')).toBe(`Hello! ${details}`);

  await ann.paste('Details (optional)', details);
  await ann.tap('Continue to payment');
  await ann.answer('Gig posted');
  await openNearbyGig(ben, 'Move a couch');
  await ben.sees(details);
});

test('amounts typed every which way: the helper sees the right sum or nothing is posted', async () => {
  const [ann, ben] = await neighbours('Ann', 'Ben');
  for (const [i, typed] of ['1e2', '20 dollars', '1,000', '20.505', '-20', '0', ''].entries()) {
    await fillInGig(ann, `Refused ${i}`, typed);
    await ann.sees('Enter a reward in dollars.');
    await ann.tap('Close');
  }
  expect(await ann.myGigs()).toEqual([]);

  const accepted = [['20.5', '$20.50'], ['20,50', '$20.50'], ['$20', '$20'], [' 20 ', '$20'], ['$ 15,5', '$15.50']];
  for (const [i, [typed, shown]] of accepted.entries()) {
    await postGig(ann, `Amount ${i}`, typed);
    await openNearbyGig(ben, `Amount ${i}`);
    await ben.sees(`Accept for ${shown}`);
    await ben.goBack();
  }
  await ann.tap('Wallet');
  await ann.sees('Paid: Amount 4');
  expect(ann.lines().filter((line) => line.startsWith('−$'))).toEqual(
    ['−$15.50', '−$20.00', '−$20.00', '−$20.50', '−$20.50'],
  );
});

test('everyday words like "大麻烦" (big trouble) and "spic and span" are not refused', async () => {
  const [ann] = await neighbours('Ann');
  ann.device.card = 'pay';
  const answers: string[] = [];
  for (const words of ['这个水管是个大麻烦', 'Make the oven spic and span']) {
    await fillForm(ann, words, '', '20');
    await ann.dialogSays(/./);
    const { title } = ann.device.dialogs[ann.device.dialogs.length - 1];
    answers.push(`${words}: ${title}`);
    await ann.answer(title);
    if (ann.hasButton('Close') && !ann.hasButton('Nearby')) await ann.tap('Close');
  }
  expect(answers).toEqual(['这个水管是个大麻烦: Gig posted', 'Make the oven spic and span: Gig posted']);
});

test('a new name pasted with spaces shows up trimmed on the other phone, gig and chat', async () => {
  const [ann, ben] = await neighbours('Ann', 'Ben');
  await postGig(ann, 'Hang a mirror');
  await openNearbyGig(ben, 'Hang a mirror');
  await accept(ben);
  await openMyGig(ann, 'Hang a mirror');
  await ann.tap('Chat with Ben');
  await chat(ann, 'Bring a drill');
  await ann.sees('Bring a drill');
  await ann.goBack();
  await ann.goBack();

  await ann.tap('Profile');
  await ann.type('Name', '   Annabel 🌟 O’Brien-Nuñez   ');
  await ann.tap('Save changes');
  await ann.answer('Changes saved');

  await ben.goBack();
  await openMyGig(ben, 'Hang a mirror', 'Helping');
  await ben.sees('Annabel 🌟 O’Brien-Nuñez');
  await ben.tap('Chat with Annabel 🌟 O’Brien-Nuñez');
  await ben.sees('Bring a drill');
});
