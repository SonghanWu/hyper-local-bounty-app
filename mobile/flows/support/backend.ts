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

/** The newest 6-digit code mailed to this address. */
export async function mailedCode(email: string): Promise<string> {
  for (let i = 0; i < 100; i++) {
    const log = fs.readFileSync(process.env.FLOW_BACKEND_LOG!, 'utf8');
    const mail = log.split('[MAIL:log] ').filter((m) => m.startsWith(`to=${email} `)).pop();
    const code = mail?.match(/\b\d{6}\b/)?.[0];
    if (code) return code;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`No code was mailed to ${email}`);
}
