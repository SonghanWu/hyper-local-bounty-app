/** Every page of the app, with something on it. */
import { phoneFor, type Phone, type ServerTrouble } from '.';
import { newcomer, openMyGig, openNearbyGig, somewhere } from './people';
import { finishedGig, paidGig, setUpPayouts } from './seed';

/** Ann with something on every page. */
export async function busyAnn(server: ServerTrouble, os?: 'ios' | 'android') {
  const spot = somewhere();
  const ann = await newcomer(phoneFor('Ann', server, os), spot);
  const ben = await newcomer(phoneFor('Ben'), spot);
  for (const phone of [ann, ben]) await setUpPayouts(phone);
  await finishedGig(ben, ann, 'Water the plants', 30);
  const id = await paidGig(ann, 'Rake the leaves');
  await ben.call('post', `/orders/${id}/accept`);
  await paidGig(ben, 'Fix the fence');
  const cat = await newcomer(phoneFor('Cat'), spot);
  await ann.call('post', `/users/${(await cat.call('get', '/users/me')).user.id}/block`);
  return { ann, id };
}

/** How to get to each page from the first one. */
export const PAGES: Record<string, (ann: Phone) => Promise<void>> = {
  Nearby: async () => undefined,
  Map: (ann) => ann.tap('Map'),
  'My gigs': (ann) => ann.tap('My gigs'),
  Wallet: (ann) => ann.tap('Wallet'),
  Profile: (ann) => ann.tap('Profile'),
  'a gig of their own': (ann) => openMyGig(ann, 'Rake the leaves'),
  'a finished gig': (ann) => openMyGig(ann, 'Water the plants', 'Helping'),
  'a gig nearby': (ann) => openNearbyGig(ann, 'Fix the fence'),
  'a chat': async (ann) => {
    await openMyGig(ann, 'Rake the leaves');
    await ann.tap('Chat with Ben');
  },
};

/** What the phone shows, once nothing has changed for a while. */
export async function settled(phone: Phone, times = 10) {
  let before = '';
  for (let same = 0; same < times; ) {
    await phone.rest();
    const now = phone.lines().join('\n');
    same = now === before ? same + 1 : 0;
    before = now;
  }
  return before;
}
