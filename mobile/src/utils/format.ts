/** "$20" or "$12.50". The API returns decimals as strings. */
export function formatMoney(amount: number | string): string {
  const value = Number(amount);
  return `$${Number.isInteger(value) ? value : value.toFixed(2)}`;
}

/** Rounded distance, e.g. "350 m" or "1.2 km". */
export function formatDistance(meters: number): string {
  return Math.round(meters) >= 1000 ? `${Number((meters / 1000).toFixed(1))} km` : `${Math.round(meters)} m`;
}
