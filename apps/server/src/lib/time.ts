/** Promotional SMS may only go out 07:00-19:00 Kenya time (UTC+3). Returns null if now is fine. */
export function nextAllowedPromoTime(now: Date): Date | null {
  const eatHour = (now.getUTCHours() + 3) % 24;
  if (eatHour >= 7 && eatHour < 19) return null;
  const next = new Date(now);
  next.setUTCHours(4, 0, 0, 0); // 07:00 EAT
  if (next <= now) next.setUTCDate(next.getUTCDate() + 1);
  return next;
}
