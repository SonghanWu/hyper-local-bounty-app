/** Found by reading the server code. A failing test here is something a person would run into. */
import { Harness } from './harness';
import { User } from '../src/users/user.entity';

let h: Harness;
let ann: User;

beforeAll(async () => {
  h = await Harness.start();
  ann = await h.user('Ann');
});
afterAll(() => h.stop());

const post = (title: string) =>
  h.http('POST', '/orders', { as: ann, body: { title, rewardAmount: 20, latitude: 40.8, longitude: -73.9 } });

const register = (name: string, email: string) =>
  h.http('POST', '/auth/register', { body: { name, email, password: 'Sunny123day' } });

const address = (who: string) => `${who}_${Date.now()}_${Math.floor(Math.random() * 1e9)}@test.com`;

describe('Ordinary words the content filter takes for something else', () => {
  it('lets someone called Kike (short for Enrique) sign up', async () => {
    const { status, body } = await register('Kike García', address('kike'));
    expect({ status, message: body.message }).toMatchObject({ status: 201 });
  });

  it.each([
    ['a car model', 'Jump-start my Ford Escort'],
    ['a lab errand', 'Take my test kit to the lab'],
    ['ID photos and papers (Chinese: get documents)', '陪我去办证件'],
    ['a famous fried dough twist (Chinese)', '帮我买天津大麻花'],
    ['a big sack (Chinese)', '帮我搬一个大麻袋'],
    ['an Arsenal shirt (Chinese)', '帮我买一件枪手队球衣'],
  ])('lets someone post a gig about %s: "%s"', async (_, title) => {
    const { status, body } = await post(title);
    expect({ status, message: body.message }).toMatchObject({ status: 201 });
  });
});
