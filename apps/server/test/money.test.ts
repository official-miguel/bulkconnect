import { describe, expect, it } from 'vitest';
import { kesToCents, normalizePaymentRef } from '../src/lib/money.js';

describe('kesToCents', () => {
  it.each([
    ['500', 50_000],
    [500, 50_000],
    ['0.8', 80],
    ['0.80', 80],
    ['1,250.50', 125_050],
    [' 12 ', 1_200],
    [0.5, 50],
  ])('%s -> %s cents', (input, expected) => expect(kesToCents(input)).toBe(expected));

  it.each(['0', '0.00', '-5', '1.234', 'abc', '', '1e3', '12.'])('rejects %s', (input) => expect(kesToCents(input)).toBeNull());
});

describe('normalizePaymentRef', () => {
  it('removes spaces and upper-cases', () => expect(normalizePaymentRef(' qjk3 h5xy2z ')).toBe('QJK3H5XY2Z'));
});
