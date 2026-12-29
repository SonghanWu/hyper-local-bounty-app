import fs from 'fs';

/** What Stripe does: POST an event to our webhook. */
export async function stripeEvent(type: string, object: Record<string, unknown>) {
  const response = await fetch(`${process.env.FLOW_URL}/payments/webhook`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ type, data: { object } }),
  });
  if (!response.ok) throw new Error(`The webhook answered ${response.status}`);
}

/** What the backend really sent to the helper's Stripe account for this gig. */
export async function sentToHelper(orderId: string): Promise<string> {
  for (let i = 0; i < 100; i++) {
    const log = fs.readFileSync(process.env.FLOW_BACKEND_LOG!, 'utf8');
    const amount = log.match(new RegExp(`Stripe payout for order ${orderId}: (\\$[\\d.]+) to helper`))?.[1];
    if (amount) return amount;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`Nothing was paid out for ${orderId}`);
}

/** The newest code mailed to this address: 6 digits, or 8 to reset a password. */
export async function mailedCode(email: string, digits = 6): Promise<string> {
  for (let i = 0; i < 100; i++) {
    const log = fs.readFileSync(process.env.FLOW_BACKEND_LOG!, 'utf8');
    const mail = log.split('[MAIL:log] ').filter((m) => m.startsWith(`to=${email} `)).pop();
    const code = mail?.match(new RegExp(`\\b\\d{${digits}}\\b`))?.[0];
    if (code) return code;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`No code was mailed to ${email}`);
}
