import { execFileSync } from "child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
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
    ).toContain('helper: "箱子我中午搬到门厅了。"');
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

  describe("an older commit whose turn comes late", () => {
    /** Runs the step as the runner does, with git and AWS answering as told. */
    const isSkipped = (attempt: number, image: "found" | "missing" | "denied", contained = true) => {
      const step = workflow.slice(workflow.indexOf("id: newer"));
      const [, script] = step.match(/run: \|\n((?: {10}.*\n|\n)+)/)!;
      const dir = mkdtempSync(join(tmpdir(), "deploy-"));
      const command = (name: string, body: string) =>
        writeFileSync(join(dir, name), `#!/bin/bash\n${body}\n`, { mode: 0o755 });
      const images = {
        found: "echo '{}'",
        missing: "echo 'An error occurred (ImageNotFoundException) when calling DescribeImages' >&2; exit 254",
        denied: "echo 'An error occurred (AccessDeniedException) when calling DescribeImages' >&2; exit 254",
      };
      command(
        "aws",
        `case "$2" in describe-images) ${images[image]} ;; describe-services) echo def:9 ;; *) echo registry/app:newer ;; esac`,
      );
      command("git", contained ? "exit 0" : "exit 1");
      const output = join(dir, "output");
      writeFileSync(output, "");
      try {
        execFileSync("bash", ["-e", "-c", script], {
          env: {
            PATH: `${dir}:${process.env.PATH}`,
            GITHUB_OUTPUT: output,
            GITHUB_SHA: "older",
            GITHUB_RUN_ATTEMPT: String(attempt),
            ECR_REPOSITORY: "app",
            ECS_CLUSTER: "c",
            ECS_SERVICE: "s",
          },
        });
        return readFileSync(output, "utf8").includes("live=yes");
      } finally {
        rmSync(dir, { recursive: true });
      }
    };

    it("is not put over the newer one, also when only its failed test was run again", () => {
      expect(isSkipped(1, "missing")).toBe(true);
      expect(isSkipped(2, "missing")).toBe(true);
    });

    it("is deployed when it is not in what is live", () => {
      expect(isSkipped(1, "missing", false)).toBe(false);
      expect(isSkipped(2, "missing", false)).toBe(false);
    });

    it("is deployed again when somebody goes back to it on purpose", () => {
      expect(isSkipped(2, "found")).toBe(false);
      expect(isSkipped(2, "denied")).toBe(false);
    });
  });
});
