/** One person, in a hurry, pasting what they are shown. */
import { User } from '../src/users/user.entity';
import { Harness } from './harness';
import { compileScripts, runScript } from './run-script';

jest.setTimeout(90_000);

let h: Harness;
let ann: User;
let ben: User;

beforeAll(async () => {
  compileScripts();
  h = await Harness.start();
});
afterAll(() => h.stop());
beforeEach(async () => {
  [ann, ben] = [await h.user('Ann', false), await h.user('Ben')];
});

it('each command to settle a dispute is a whole line that a shell runs as written', async () => {
  const order = await h.disputedOrder(ann, ben);
  const { out } = await runScript(h, 'moderate', 'remove-gig', order.id);
  const commands = out.split('\n').filter((line) => line.includes('resolve-dispute.js'));
  expect(commands).toEqual(
    ['refund', 'payout'].map((outcome) => `node dist/scripts/resolve-dispute.js ${order.id} ${outcome}`),
  );
});

it('a command with something left over on the line does nothing', async () => {
  const order = await h.disputedOrder(ann, ben);
  expect(await runScript(h, 'resolve-dispute', order.id, 'refund', 'payout')).toMatchObject({
    code: 1,
    out: expect.stringContaining('Usage'),
  });
  expect(await runScript(h, 'moderate', 'suspend', ann.id, ben.id)).toMatchObject({
    code: 1,
    out: expect.stringContaining('Usage'),
  });
  expect(h.refundsFor(order)).toEqual([]);
});

it('with Redis down a script gives up, says that nothing changed, and exits 1', async () => {
  const port = process.env.REDIS_PORT;
  process.env.REDIS_PORT = '1';
  const run = runScript(h, 'moderate', 'unsuspend', ann.id);
  process.env.REDIS_PORT = port;
  expect(await run).toMatchObject({ code: 1, out: expect.stringContaining('Nothing was changed') });
});
