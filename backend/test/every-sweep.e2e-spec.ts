import { Harness } from './harness';

/** What the server does by itself once a minute. Most tests call one part of it by name. */
let h: Harness;
beforeAll(async () => {
  h = await Harness.start();
});
afterAll(() => h.stop());
afterEach(() => jest.restoreAllMocks());

const PARTS = [
  'expireCancelRequests',
  'payUnansweredOrders',
  'refundUntakenGigs',
  'repayOwedHelpers',
  'monthlyHelperPayouts',
  'retryTeamMails',
  'mailUnsentReports',
  'retryMails',
  'readReceipts',
  'forgetOldPositions',
  'settleDisputes',
  'remindOfDisputes',
];

/** Each part replaced by a note that it ran. Spied where it lives, so a renamed one fails here. */
function watch(broken?: string) {
  const orders = h.orders as any;
  const ran: string[] = [];
  for (const part of PARTS) {
    const home = [orders, orders.safetyService, orders.notificationsService].find((s) => typeof s[part] === 'function');
    jest.spyOn(home, part).mockImplementation(async () => {
      ran.push(part);
      if (part === broken) throw new Error('A row it can not read');
    });
  }
  return ran;
}

it('does every part once', async () => {
  const ran = watch();
  await (h.orders as any).sweep();
  expect(ran.sort()).toEqual([...PARTS].sort());
});

it.each(PARTS)('%s fails every time: all others still run, now and the next time', async (broken) => {
  const ran = watch(broken);
  for (let i = 0; i < 2; i++) await (h.orders as any).sweep();
  expect(ran.sort()).toEqual([...PARTS, ...PARTS].sort());
});

it('a part that fails for an hour is mailed to the team once a day, and one that works again in between is not', async () => {
  const sweep = async (times: number) => {
    for (let i = 0; i < times; i++) await (h.orders as any).sweep();
  };
  const told: string[][] = [];
  const notesMails = () =>
    jest.spyOn(h.orders as any, 'tellTeam').mockImplementation(async (...mail: any[]) => void told.push(mail));
  (h.orders as any).failing.clear();
  await h.db.query(`DELETE FROM team_notices WHERE key LIKE 'failing %'`);
  watch('payUnansweredOrders');
  notesMails();
  await sweep(5);
  jest.restoreAllMocks();
  watch();
  await sweep(1);
  jest.restoreAllMocks();
  watch('payUnansweredOrders');
  notesMails();
  await sweep(5);
  expect(told).toEqual([]);
  await sweep(3);
  expect(told.map(([subject]) => subject)).toEqual([expect.stringContaining('Unanswered work')]);
  expect(told[0][1]).toContain('A row it can not read');
});

it('a part that is still busy is not started again, and holds up only its own kind', async () => {
  const ran = watch();
  let finish!: () => void;
  const slow = new Promise<void>((r) => (finish = r));
  jest.spyOn(h.orders as any, 'settleDisputes').mockImplementation(async () => {
    ran.push('settleDisputes');
    await slow;
  });
  const first = (h.orders as any).sweep();
  const second = (h.orders as any).sweep();
  await new Promise((r) => setTimeout(r, 100));
  expect(ran.filter((part) => part === 'settleDisputes')).toHaveLength(1);
  expect(ran).toContain('mailUnsentReports');
  finish();
  await Promise.all([first, second]);
  await (h.orders as any).sweep();
  expect(ran.filter((part) => part === 'settleDisputes')).toHaveLength(2);
});

it('a payday that takes hours holds up no refund, no pay and no report, and a deploy waits for it', async () => {
  const ran = watch();
  let finish!: () => void;
  const payday = new Promise<void>((r) => (finish = r));
  jest.spyOn(h.orders as any, 'monthlyHelperPayouts').mockImplementation(() => payday);
  const first = (h.orders as any).sweep();
  await new Promise((r) => setTimeout(r, 50));
  const second = (h.orders as any).sweep();
  await new Promise((r) => setTimeout(r, 50));
  for (const part of ['expireCancelRequests', 'payUnansweredOrders', 'retryTeamMails', 'mailUnsentReports']) {
    expect(ran.filter((each) => each === part)).toHaveLength(2);
  }
  // The last test here: the service counts as stopping from now on
  let stopped = false;
  const stopping = h.orders.onModuleDestroy().then(() => (stopped = true));
  await new Promise((r) => setTimeout(r, 100));
  expect(stopped).toBe(false);
  finish();
  await Promise.all([first, second, stopping]);
});
