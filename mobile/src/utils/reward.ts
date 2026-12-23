/** Dollars typed by hand: "12", "12.5", "12,50" or "$12". Null if it isn't an amount. */
export function parseReward(text: string): number | null {
  const match = text.trim().match(/^\$?\s*(\d+)(?:[.,](\d{1,2})?)?$/);
  const amount = match ? Number(`${match[1]}.${match[2] ?? 0}`) : 0;
  return amount > 0 ? amount : null;
}
