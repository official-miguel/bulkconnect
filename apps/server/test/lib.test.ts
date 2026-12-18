import { describe, expect, it } from 'vitest';
import { normalizeKenyanMsisdn, normalizeRecipients } from '../src/lib/phone.js';
import { countSegments } from '../src/lib/segments.js';
import { nextAllowedPromoTime } from '../src/lib/time.js';
import { classifyMobivasError } from '../src/providers/mobivas.js';
import { parseDlrPayload } from '../src/services/dlr-parse.js';

describe('normalizeKenyanMsisdn', () => {
  it.each([
    ['0712345678', '254712345678'],
    ['0112345678', '254112345678'],
    ['+254 712 345 678', '254712345678'],
    ['254712345678', '254712345678'],
    ['712345678', '254712345678'],
    ['00254712345678', '254712345678'],
    ['0712-345-678', '254712345678'],
  ])('%s -> %s', (input, expected) => expect(normalizeKenyanMsisdn(input)).toBe(expected));

  it.each(['0812345678', '12345', '2547123456789', 'abc', '', '+1 555 123 4567'])('rejects %s', (input) =>
    expect(normalizeKenyanMsisdn(input)).toBeNull(),
  );

  it('dedupes recipients across formats', () => {
    const r = normalizeRecipients(['0712345678', '+254712345678', 'nope', '0722000000']);
    expect(r.valid).toEqual(['254712345678', '254722000000']);
    expect(r.invalid).toEqual(['nope']);
    expect(r.duplicates).toBe(1);
  });
});

describe('countSegments', () => {
  it('plain text up to 160 chars is 1 GSM segment', () => {
    expect(countSegments('a'.repeat(160))).toMatchObject({ encoding: 'GSM7', segments: 1, remainingInSegment: 0 });
  });
  it('161 GSM chars needs 2 segments of 153', () => {
    expect(countSegments('a'.repeat(161))).toMatchObject({ segments: 2, length: 161 });
    expect(countSegments('a'.repeat(306)).segments).toBe(2);
    expect(countSegments('a'.repeat(307)).segments).toBe(3);
  });
  it('extended GSM chars count double', () => {
    expect(countSegments('€'.repeat(80))).toMatchObject({ encoding: 'GSM7', length: 160, segments: 1 });
    expect(countSegments('{'.repeat(81)).segments).toBe(2);
  });
  it('emoji switch to UCS-2 (70 / 67)', () => {
    expect(countSegments('Hi 👋')).toMatchObject({ encoding: 'UCS2', length: 5, segments: 1 });
    expect(countSegments('ü'.repeat(70)).encoding).toBe('GSM7'); // ü is in the GSM alphabet
    expect(countSegments('ş'.repeat(70))).toMatchObject({ encoding: 'UCS2', segments: 1 });
    expect(countSegments('ş'.repeat(71)).segments).toBe(2);
  });
  it('empty message is 0 segments', () => expect(countSegments('').segments).toBe(0));
});

describe('nextAllowedPromoTime (07:00-19:00 EAT)', () => {
  it('allows midday', () => expect(nextAllowedPromoTime(new Date('2026-12-17T09:00:00Z'))).toBeNull()); // 12:00 EAT
  it('delays late evening to 07:00 next day', () =>
    expect(nextAllowedPromoTime(new Date('2026-12-17T17:30:00Z'))?.toISOString()).toBe('2026-12-18T04:00:00.000Z')); // 20:30 EAT
  it('delays early morning to 07:00 same day', () =>
    expect(nextAllowedPromoTime(new Date('2026-12-17T01:00:00Z'))?.toISOString()).toBe('2026-12-17T04:00:00.000Z')); // 04:00 EAT
  it('delays just after midnight EAT (still previous UTC day)', () =>
    expect(nextAllowedPromoTime(new Date('2026-12-17T21:30:00Z'))?.toISOString()).toBe('2026-12-18T04:00:00.000Z')); // 00:30 EAT
});

describe('classifyMobivasError', () => {
  it('invalid number / sender / spam are permanent', () => {
    for (const c of [13, 15, 1044]) expect(classifyMobivasError(c)).toBe('permanent');
  });
  it('our account problems are upstream', () => {
    for (const c of [7, 11, 1025]) expect(classifyMobivasError(c)).toBe('upstream');
  });
  it('busy / internal errors are transient', () => {
    for (const c of [6, 33, 34, 9999]) expect(classifyMobivasError(c)).toBe('transient');
  });
});

describe('parseDlrPayload', () => {
  it('reads common field spellings', () => {
    expect(parseDlrPayload({ MessageId: 'abc', Status: 'delivrd', DoneDate: '2026-12-17' })).toEqual({
      providerMessageId: 'abc', status: 'DELIVRD', errorCode: undefined, doneAt: '2026-12-17',
    });
    expect(parseDlrPayload({ msg_id: 'x', dlr_status: 'UNDELIV', err: '001' })).toMatchObject({ providerMessageId: 'x', status: 'UNDELIV', errorCode: '001' });
  });
  it('returns null without id or status', () => expect(parseDlrPayload({ Status: 'DELIVRD' })).toBeNull());
});
