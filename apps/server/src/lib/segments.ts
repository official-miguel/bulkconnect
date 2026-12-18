// Works out how many SMS "parts" a message needs, which is what we charge for.
// GSM-7 (plain English/Swahili text): 160 chars in one SMS, 153 per part when longer.
// UCS-2 (emoji, some accents, non-Latin): 70 chars in one SMS, 67 per part when longer.

const GSM_BASIC =
  '@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !"#¤%&\'()*+,-./0123456789:;<=>?' +
  '¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà';
const GSM_EXTENDED = '^{}\\[~]|€\f'; // each costs 2 characters

const basicSet = new Set(GSM_BASIC);
const extSet = new Set(GSM_EXTENDED);

export type Encoding = 'GSM7' | 'UCS2';

export interface SegmentInfo {
  encoding: Encoding;
  /** characters as counted by the network (GSM extended chars count 2; UCS-2 counts UTF-16 units) */
  length: number;
  segments: number;
  /** characters left before another segment is needed */
  remainingInSegment: number;
}

export function countSegments(text: string): SegmentInfo {
  let gsmLength = 0;
  let isGsm = true;
  for (const ch of text) {
    if (basicSet.has(ch)) gsmLength += 1;
    else if (extSet.has(ch)) gsmLength += 2;
    else {
      isGsm = false;
      break;
    }
  }

  if (isGsm) return build('GSM7', gsmLength, 160, 153);
  return build('UCS2', text.length, 70, 67); // text.length = UTF-16 code units, as UCS-2 counts them
}

function build(encoding: Encoding, length: number, single: number, multi: number): SegmentInfo {
  if (length === 0) return { encoding, length, segments: 0, remainingInSegment: single };
  if (length <= single) return { encoding, length, segments: 1, remainingInSegment: single - length };
  const segments = Math.ceil(length / multi);
  return { encoding, length, segments, remainingInSegment: segments * multi - length };
}

/** Max segments we accept in one message (protects customers from accidental huge bills). */
export const MAX_SEGMENTS = 6;
