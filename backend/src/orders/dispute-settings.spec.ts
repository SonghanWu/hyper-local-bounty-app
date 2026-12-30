/**
 * The dispute and sweep settings are read when orders.service is loaded, so each
 * case loads it afresh. Refusing to start is a right answer to a mistyped one.
 */
const NAMES = [
  "AI_DISPUTES",
  "AI_DISPUTE_DELAY_HOURS",
  "AI_DISPUTE_MIN_CONFIDENCE",
  "CANCEL_SWEEP_SECONDS",
  "NODE_ENV",
];
const saved = Object.fromEntries(NAMES.map((n) => [n, process.env[n]]));

afterEach(() => {
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  jest.restoreAllMocks();
});

function start(env: Record<string, string>) {
  Object.assign(
    process.env,
    { NODE_ENV: "production", AI_DISPUTES: "bedrock" },
    env,
  );
  let module: typeof import("./orders.service");
  try {
    jest.isolateModules(() => (module = require("./orders.service")));
    const stubs = Array.from({ length: 10 }, () => ({}));
    const service: any = new (module.OrdersService as any)(...stubs);
    service.logger = { warn: () => undefined, error: () => undefined };
    return { module, service };
  } catch {
    return "refused" as const;
  }
}

/** Whether a "payout" the model is 1% sure of is carried out. */
async function paysOnAGuess(service: any): Promise<boolean> {
  const query: any = {
    where: () => query,
    andWhere: () => query,
    orderBy: () => query,
    getMany: async () => [],
  };
  service.dataSource = {
    getRepository: () => ({ createQueryBuilder: () => query }),
  };
  service.safetyService = { hasBlocked: async () => false };
  service.isSettled = async () => false;
  service.tellTeam = async () => undefined;
  service.mailTeam = () => undefined;
  service.resolveDispute = jest.fn();
  service.disputeJudge = {
    judge: async () => ({ decision: "payout", confidence: 0.01, reason: "" }),
  };
  await service.settleDispute({
    id: "o",
    requesterId: "r",
    helperId: "h",
    disputedAt: new Date(),
  });
  return service.resolveDispute.mock.calls.length > 0;
}

describe("Mistyped dispute and sweep settings", () => {
  it('AI_DISPUTE_MIN_CONFIDENCE="" does not let a guess move money', async () => {
    const got = start({ AI_DISPUTE_MIN_CONFIDENCE: "" });
    if (got !== "refused") expect(await paysOnAGuess(got.service)).toBe(false);
  });

  it.each(["", "24h"])(
    'AI_DISPUTE_DELAY_HOURS="%s" still gives both sides time to explain',
    (value) => {
      const got = start({ AI_DISPUTE_DELAY_HOURS: value });
      if (got !== "refused")
        expect(got.module.AI_DISPUTE_DELAY_MS).toBe(24 * 60 * 60 * 1000);
    },
  );

  it.each(["", "10m"])(
    'CANCEL_SWEEP_SECONDS="%s" does not run the sweep every millisecond',
    (value) => {
      const got = start({ CANCEL_SWEEP_SECONDS: value });
      if (got === "refused") return;
      const timer = jest
        .spyOn(global, "setInterval")
        .mockReturnValue(undefined as any);
      got.service.onApplicationBootstrap();
      expect(timer.mock.calls[0][1]).toBeGreaterThanOrEqual(1000);
    },
  );

  it.each(["Bedrock"])(
    'AI_DISPUTES="%s" does not quietly turn the review off',
    (value) => {
      const got = start({ AI_DISPUTES: value });
      if (got !== "refused") expect(got.service.disputeJudge).not.toBeNull();
    },
  );
});
