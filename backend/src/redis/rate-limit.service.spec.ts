import { RateLimitService } from './rate-limit.service';

function setup({ down = false } = {}) {
  const counts = new Map<string, number>();
  const ttls = new Map<string, number>();
  const known = new Map<string, number>();
  const client = {
    set: async (key: string, value: number) => void known.set(key, value),
    get: async (key: string) => known.get(key) ?? null,
    del: async (keys: string[]) => keys.forEach((key) => counts.delete(key)),
    multi: () => {
      let key: string;
      let by: number;
      const chain = {
        incrBy: (k: string, n: number) => ((key = k), (by = n), chain),
        set: (k: string, _: number, { EX }: { EX: number }) => (ttls.has(k) || ttls.set(k, EX), chain),
        exec: async () => {
          counts.set(key, (counts.get(key) ?? 0) + by);
          return [null, counts.get(key)];
        },
      };
      return chain;
    },
  };
  const getClient = () => {
    if (down) throw new Error('Redis is down');
    return client;
  };
  return { throttle: new RateLimitService({ getClient } as any), counts, ttls };
}

const fail = async (throttle: RateLimitService, times: number, id = 'a@test.com', ip = '1.1.1.1') => {
  for (let i = 0; i < times; i++) await throttle.login(id, ip, async () => null);
};
const succeed = (throttle: RateLimitService, id: string, ip: string) => throttle.login(id, ip, async () => 'them');

describe('Rate limits', () => {
  it('refuses after 10 failures, for 15 minutes', async () => {
    const { throttle, ttls } = setup();
    await fail(throttle, 9);
    await expect(succeed(throttle, 'a@test.com', '1.1.1.1')).resolves.toBe('them');
    await fail(throttle, 1);
    await expect(succeed(throttle, 'a@test.com', '1.1.1.1')).rejects.toMatchObject({ status: 429 });
    expect(new Set(ttls.values())).toEqual(new Set([900]));
  });

  it("can't be dodged with capitals or spaces, and doesn't lock out the owner elsewhere", async () => {
    const { throttle } = setup();
    await fail(throttle, 10);
    await expect(succeed(throttle, ' A@Test.com ', '1.1.1.1')).rejects.toMatchObject({ status: 429 });
    await expect(succeed(throttle, 'a@test.com', '2.2.2.2')).resolves.toBe('them');
    await expect(succeed(throttle, 'b@test.com', '1.1.1.1')).resolves.toBe('them');
  });

  it('does not count logins that went well, or that the server could not check', async () => {
    const { throttle } = setup();
    await fail(throttle, 9);
    for (let i = 0; i < 20; i++) await succeed(throttle, 'a@test.com', '1.1.1.1');
    const broken = throttle.login('a@test.com', '1.1.1.1', () => Promise.reject(new Error('Database')));
    await expect(broken).rejects.toThrow('Database');
    await expect(succeed(throttle, 'a@test.com', '1.1.1.1')).resolves.toBe('them');
  });

  it('keeps addresses out of Redis key names', async () => {
    const { throttle, counts } = setup();
    await fail(throttle, 1);
    expect([...counts.keys()][0]).not.toContain('test.com');
  });

  it('lets people log in while Redis is down', async () => {
    const { throttle } = setup({ down: true });
    await fail(throttle, 20);
    await expect(succeed(throttle, 'a@test.com', '1.1.1.1')).resolves.toBe('them');
  });
});
