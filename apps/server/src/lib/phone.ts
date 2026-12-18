// Kenyan mobile numbers: 07XX / 01XX (9 digits after the 0), stored as 2547XXXXXXXX / 2541XXXXXXXX.

const KE_MOBILE = /^254(7\d{8}|1\d{8})$/;

/** Returns the number as 2547XXXXXXXX, or null if it is not a valid Kenyan mobile number. */
export function normalizeKenyanMsisdn(input: string): string | null {
  let n = input.replace(/[\s\-().]/g, '');
  if (n.startsWith('+')) n = n.slice(1);
  if (n.startsWith('00')) n = n.slice(2);
  if (/^0[17]\d{8}$/.test(n)) n = '254' + n.slice(1);
  else if (/^[17]\d{8}$/.test(n)) n = '254' + n;
  return KE_MOBILE.test(n) ? n : null;
}

export interface NormalizedRecipients {
  valid: string[];     // unique, normalised
  invalid: string[];   // as the customer sent them
  duplicates: number;
}

export function normalizeRecipients(inputs: string[]): NormalizedRecipients {
  const seen = new Set<string>();
  const valid: string[] = [];
  const invalid: string[] = [];
  let duplicates = 0;
  for (const raw of inputs) {
    const n = normalizeKenyanMsisdn(String(raw));
    if (!n) invalid.push(String(raw));
    else if (seen.has(n)) duplicates++;
    else {
      seen.add(n);
      valid.push(n);
    }
  }
  return { valid, invalid, duplicates };
}
