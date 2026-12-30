import { PaymentsService } from "./payments.service";

/** A mistyped setting must stop the server (or be ignored), never change what is charged or paid. */
const LIVE = {
  NODE_ENV: "production",
  PAYMENTS_MODE: "stripe",
  STRIPE_SECRET_KEY: "rk_live_x",
  STRIPE_WEBHOOK_SECRET: "whsec_x",
  STRIPE_PUBLISHABLE_KEY: "pk_live_x",
};

function start(env: Record<string, string>): PaymentsService | "refused" {
  try {
    const service = new PaymentsService(
      { get: (key: string) => env[key] } as any,
      {} as any,
    );
    service.onModuleInit();
    return service;
  } catch {
    return "refused";
  }
}

describe("Mistyped payment settings", () => {
  it.each([
    [
      "PLATFORM_FEE_PERCENTAGE",
      "",
      (s: PaymentsService) => s.feeCents(2000),
      300,
    ],
    [
      "PLATFORM_FEE_PERCENTAGE",
      "15%",
      (s: PaymentsService) => s.feeCents(2000),
      300,
    ],
    [
      "PLATFORM_FEE_PERCENTAGE",
      "150",
      (s: PaymentsService) => s.feeCents(2000),
      300,
    ],
    [
      "PLATFORM_FEE_PERCENTAGE",
      "-15",
      (s: PaymentsService) => s.feeCents(2000),
      300,
    ],
    ["MIN_REWARD_USD", "abc", (s: PaymentsService) => s.minRewardCents, 1000],
    [
      "MAX_REWARD_USD",
      "1,000",
      (s: PaymentsService) => s.maxRewardCents,
      20000,
    ],
    ["MIN_PAYOUT_USD", "", (s: PaymentsService) => s.minPayoutCents, 2500],
    ["PAYMENTS_MODE", "Stripe", (s: PaymentsService) => s.enabled, true],
  ] as const)('%s="%s"', (name, value, read, normal) => {
    const service = start({ ...LIVE, [name]: value });
    if (service !== "refused") expect(read(service)).toBe(normal);
  });
});
