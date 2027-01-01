import { isMixed } from '../src/utils/password';
import { formatRelativeTime } from '../src/utils/dateFormatter';
import { formatDistance, formatMoney } from '../src/utils/format';
import { parseReward, cameBack } from '../src/utils/reward';

describe('A typed reward', () => {
  it.each<[string, number]>([
    ['10', 10], ['200', 200], ['12.5', 12.5], ['12.50', 12.5], ['12.', 12], [' 20 ', 20], ['$20', 20], ['$ 20', 20], ['007', 7], ['0.01', 0.01],
    ['12,5', 12.5], ['12,50', 12.5], ['12,', 12], // European keyboards have no point
  ])('%j is $%d', (text, amount) => expect(parseReward(text)).toBe(amount));

  // Never guess: "1,000" read as 1 or "20 or 30" as 20 would charge the wrong amount
  it.each(['٢٠', '۲۰', '２０', '๒๐', '٢٠٫٠٠'])('%j, from another number keyboard, is 20', (text) => expect(parseReward(text)).toBe(20));

  it.each(['', ' ', '0', '0.00', '-5', '+5', 'abc', '20abc', '20 or 30', '20-30', '1,000', '1.000', '1.2.3', '12.345', '1e2', '0x10', 'NaN', 'Infinity', '.5', '€20', '$', '2 0'])(
    '%j is not an amount',
    (text) => expect(parseReward(text)).toBeNull(),
  );
});

it.each<[number | string, string]>([
  [20, '$20'], ['20.00', '$20'], [12.5, '$12.50'], ['12.50', '$12.50'], [0, '$0'], [199.99, '$199.99'], ['10.10', '$10.10'],
])('money %j is shown as %s', (amount, text) => expect(formatMoney(amount)).toBe(text));

it.each<[number, string]>([
  [0, '0 m'], [12.4, '12 m'], [999, '999 m'], [1000, '1 km'], [1049, '1 km'], [1250, '1.3 km'], [10000, '10 km'],
])('%d meters are shown as %s', (meters, text) => expect(formatDistance(meters)).toBe(text));

describe('Relative times', () => {
  const NOW = new Date('2026-12-23T12:00:00Z');
  beforeAll(() => jest.useFakeTimers({ now: NOW }));
  afterAll(() => jest.useRealTimers());
  const MINUTE = 60;
  const HOUR = 60 * MINUTE;
  const DAY = 24 * HOUR;
  it.each<[number, string]>([
    [-30, 'Just now'], // the phone's clock is behind the server's
    [0, 'Just now'], [59, 'Just now'], [MINUTE, '1 min ago'], [59 * MINUTE, '59 min ago'], [HOUR, '1 hour ago'], [2 * HOUR, '2 hours ago'],
    [DAY - 1, '23 hours ago'], [DAY, '1 day ago'], [7 * DAY - 1, '6 days ago'], [7 * DAY, 'Dec 16, 2026'],
  ])('%d seconds ago: %s', (seconds, text) => {
    expect(formatRelativeTime(new Date(NOW.getTime() - seconds * 1000).toISOString())).toBe(text);
  });

  it('a phone whose clock is a day ahead or behind says the same', () => {
    const { heardTime } = require('../src/utils/serverClock');
    for (const off of [DAY, -DAY]) {
      const server = new Date(NOW.getTime() - off * 1000);
      heardTime(server.toUTCString());
      expect(formatRelativeTime(new Date(server.getTime() - 5 * MINUTE * 1000).toISOString())).toBe('5 min ago');
    }
    heardTime(NOW.toUTCString());
  });
});

describe('formatTimestamp', () => {
  const { formatTimestamp } = require('../src/utils/dateFormatter');

  it("shows the date, hour and minute in the phone's time zone", () => {
    const at = new Date(2026, 11, 25, 17, 7).toISOString();
    expect(formatTimestamp(at)).toBe('Dec 25, 2026, 5:07 PM');
  });

  it('shows nothing for a bad date', () => {
    expect(formatTimestamp('not a date')).toBe('');
  });
});

test.each([
  ['Winter2024', true],
  ['Über2024x', true],
  ['Ñandú2024', true],
  ['winter2024', false],
  ['WINTER2024', false],
  ['Winterzeit', false],
])('the password %s has an uppercase letter, a lowercase letter and a number: %s', (password, mixed) => {
  expect(isMixed(password)).toBe(mixed);
});

it('what reached the card before another refund failed is shown as back', () => {
  const gig = { rewardAmount: '20.00', paymentStatus: 'REFUNDED', refundFailedAt: '2026-12-01T00:00:00Z' };
  expect(cameBack({ ...gig, refundedCents: 400 })).toBe(4);
  expect(cameBack({ ...gig, refundedCents: 400, bankReturnedCents: 999 })).toBe(13.99);
  expect(cameBack({ ...gig, refundedCents: 0 })).toBe(0);
  // Kept from before a failed refund was taken off
  expect(cameBack({ ...gig, refundedCents: 2000 })).toBe(0);
});
