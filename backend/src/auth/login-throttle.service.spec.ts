import { LoginThrottleService } from './login-throttle.service';

function setup({ down = false } = {}) {
  const counts = new Map<string, number>();
  const ttls = new Map<string, number>();
  const client = {
    get: async (key: string) => counts.get(key) ?? null,
    multi: () => {
      let key: string;
      const chain = {
        incr: (k: string) => ((key = k), chain),
        expire: (k: string, seconds: number) => (ttls.set(k, seconds), chain),
        exec: async () => {
          counts.set(key, (counts.get(key) ?? 0) + 1);
          return [counts.get(key), true];
        },
      };
      return chain;
    },
  };
  const getClient = () => {
    if (down) throw new Error('Redis is down');
    return client;
  };
  return { throttle: new LoginThrottleService({ getClient } as any), counts, ttls };
}

const fail = async (throttle: LoginThrottleService, times: number, id = 'a@test.com', ip = '1.1.1.1') => {
  for (let i = 0; i < times; i++) await throttle.recordFailure(id, ip);
};

describe('Login throttle', () => {
  it('refuses after 10 failures, for 15 minutes', async () => {
    const { throttle, ttls } = setup();
    await fail(throttle, 9);
    await expect(throttle.assertAllowed('a@test.com', '1.1.1.1')).resolves.toBeUndefined();
    await fail(throttle, 1);
    await expect(throttle.assertAllowed('a@test.com', '1.1.1.1')).rejects.toMatchObject({ status: 429 });
    expect([...ttls.values()]).toEqual([900]);
  });

  it("can't be dodged with capitals or spaces, and doesn't lock out the owner elsewhere", async () => {
    const { throttle } = setup();
    await fail(throttle, 10);
    await expect(throttle.assertAllowed(' A@Test.com ', '1.1.1.1')).rejects.toMatchObject({ status: 429 });
    await expect(throttle.assertAllowed('a@test.com', '2.2.2.2')).resolves.toBeUndefined();
    await expect(throttle.assertAllowed('b@test.com', '1.1.1.1')).resolves.toBeUndefined();
  });

  it('keeps addresses out of Redis key names', async () => {
    const { throttle, counts } = setup();
    await fail(throttle, 1);
    expect([...counts.keys()][0]).not.toContain('test.com');
  });

  it('lets people log in while Redis is down', async () => {
    const { throttle } = setup({ down: true });
    await fail(throttle, 20);
    await expect(throttle.assertAllowed('a@test.com', '1.1.1.1')).resolves.toBeUndefined();
  });
});
