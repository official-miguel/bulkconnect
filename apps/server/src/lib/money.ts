/**
 * Turns a KES amount typed by a person ("500", "1,250.50", 0.8) into integer cents.
 * Returns null for anything that isn't a positive amount with at most 2 decimals.
 */
export function kesToCents(input: string | number): number | null {
  const s = String(input).trim().replace(/,/g, '');
  if (!/^\d+(\.\d{1,2})?$/.test(s)) return null;
  const [whole, frac = ''] = s.split('.') as [string, string?];
  const cents = Number(whole) * 100 + Number(frac.padEnd(2, '0'));
  return Number.isSafeInteger(cents) && cents > 0 ? cents : null;
}

/** M-Pesa codes and other payment references: trimmed, spaces removed, upper-case. */
export function normalizePaymentRef(ref: string): string {
  return ref.replace(/\s+/g, '').toUpperCase();
}
