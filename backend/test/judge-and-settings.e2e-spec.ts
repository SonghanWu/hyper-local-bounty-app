import { readFileSync } from "fs";
import { join } from "path";
import { BedrockDisputeJudge, DisputeJudge } from "../src/orders/dispute-judge";
import { OrderPaymentStatus, OrderStatus } from "../src/orders/order.entity";
import { User } from "../src/users/user.entity";
import { Harness, HOUR } from "./harness";

jest.setTimeout(60000);

let h: Harness;
let ann: User;
let ben: User;
let fake: DisputeJudge;

beforeAll(async () => {
  h = await Harness.start();
  fake = h.orders.disputeJudge!;
});
afterAll(() => h.stop());
beforeEach(async () => {
  // A sweep takes ten at a time, and other files leave disputes behind
  await h.db.query(
    'UPDATE orders SET "aiReviewedAt" = now() WHERE "aiReviewedAt" IS NULL',
  );
  ann = await h.user("Ann", false);
  ben = await h.user("Ben");
  h.mails.length = 0;
});
afterEach(() => {
  h.orders.disputeJudge = fake;
});

/** The real judge in the running server, with only the AWS client's `send` replaced. */
function bedrock(send: () => Promise<unknown>) {
  const judge = new BedrockDisputeJudge("us.amazon.nova-pro-v1:0", "us-east-1");
  const spy = jest
    .spyOn((judge as any).client, "send")
    .mockImplementation(send as any);
  h.orders.disputeJudge = judge;
  return spy;
}
const answer = (ruling: object) => async () => ({
  output: { message: { content: [{ text: JSON.stringify(ruling) }] } },
});

describe("The real judge in the running server", () => {
  it("settles a dispute held in Chinese and tells both the reason", async () => {
    const order = await h.disputedOrder(ann, ben);
    await h.say(order, ben, "箱子我中午搬到门厅了。");
    const send = bedrock(
      answer({
        decision: "payout",
        confidence: 0.9,
        reason: "聊天显示箱子已搬到。",
      }),
    );
    await h.orders.settleDisputes();

    expect(
      (send.mock.calls[0][0] as any).input.messages[0].content[0].text,
    ).toContain("helper: 箱子我中午搬到门厅了。");
    expect((await h.order(order.id)).paymentStatus).toBe(
      OrderPaymentStatus.PAID_OUT,
    );
    await new Promise((r) => setTimeout(r, 200));
    for (const { email } of [ann, ben]) {
      expect(
        h.mails.some(
          (m) => m.to === email && m.text.includes("聊天显示箱子已搬到。"),
        ),
      ).toBe(true);
    }
  });

  it("throttled: the money stays put, and a later sweep settles it once", async () => {
    const order = await h.disputedOrder(ann, ben);
    const send = bedrock(
      answer({ decision: "refund", confidence: 0.95, reason: "No show." }),
    );
    send.mockRejectedValueOnce(
      Object.assign(new Error("Too many requests"), {
        name: "ThrottlingException",
      }),
    );
    await h.orders.settleDisputes();
    expect((await h.order(order.id)).paymentStatus).toBe(
      OrderPaymentStatus.PAID,
    );
    await h.orders.settleDisputes();
    await h.orders.settleDisputes();
    expect(h.refundsFor(order)).toHaveLength(1);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("while a review is unanswered, later sweeps still pay helpers who are due", async () => {
    await h.disputedOrder(ann, ben);
    let answerNow: () => void;
    const send = bedrock(
      () =>
        new Promise(
          (resolve) =>
            (answerNow = () =>
              resolve({ output: { message: { content: [] } } })),
        ),
    );
    const sweep = () => (h.orders as any).sweep() as Promise<void>;
    const first = sweep();
    for (let i = 0; i < 200 && !send.mock.calls.length; i++)
      await new Promise((r) => setTimeout(r, 50));
    expect(send).toHaveBeenCalled();
    try {
      // 73 hours without a word from the requester: the helper is due
      const { id } = await h.acceptedOrder(ann, ben);
      await h.orders.markDone(id, ben.id);
      await h.set(id, { doneAt: new Date(Date.now() - 73 * HOUR) });
      // The first sweep may still be at its own deadlines, and those take turns
      await (h.orders as any).running.get("Order deadlines");
      await sweep();
      expect((await h.order(id)).status).toBe(OrderStatus.COMPLETED);
    } finally {
      answerNow!();
      await first;
    }
  });
});

describe("Deploying", () => {
  it("a server that stops while the model is thinking leaves the dispute to the next one", async () => {
    const order = await h.disputedOrder(ann, ben);
    const send = bedrock(() => new Promise(() => undefined));
    void (h.orders as any).sweep();
    for (let i = 0; i < 200 && !send.mock.calls.length; i++)
      await new Promise((r) => setTimeout(r, 50));
    expect((await h.order(order.id)).aiClaimedAt).not.toBeNull();
    await h.stop();
    h = await Harness.start();
    fake = h.orders.disputeJudge!;
    expect((await h.order(order.id)).aiClaimedAt).toBeNull();
  });

  const workflow = readFileSync(
    join(__dirname, "../../.github/workflows/deploy.yml"),
    "utf8",
  );

  it("two merges in a row cannot deploy at the same time or out of order", () => {
    expect(workflow).toMatch(/^\s*concurrency:/m);
  });
});
