import { Agent, request } from 'undici';
import type { FailureKind, OutboundSms, SendResult, SmsProvider } from './types.js';

// SMSMobivas REST API v2 adapter (docs: dashboard > Developer API).
// Speed: one kept-open connection pool to SMSMobivas, so sends skip the TCP + TLS handshake
// (measured ~0.3-0.4 s saved per request from Nairobi on 17-Dec-2026).

const INVALID_NUMBER = 13;
const PERMANENT = new Set([3, 4, 12, 13, 15, 17, 20, 24, 1026, 1029, 1044, 1081, 1082, 1091, 1092]);
const UPSTREAM = new Set([1, 7, 9, 10, 11, 42, 1025, 1047, 1083, 1084, 1085, 1090]);
// everything else (6, 33, 34, 36, 1093-1095, unknown codes, network errors) is transient

const DESCRIPTIONS: Record<number, string> = {
  3: 'Sender ID cannot be blank',
  4: 'Message cannot be blank',
  6: 'Provider internal error',
  7: 'Invalid provider API credentials',
  9: 'Provider account locked',
  10: 'Unauthorized API access',
  11: 'Server IP not whitelisted at provider',
  12: 'Message too long',
  13: 'Invalid mobile number',
  15: 'Invalid sender ID',
  33: 'Provider queue unavailable',
  34: 'Provider could not create campaign, try again',
  42: 'Too many numbers in one request',
  1025: 'Provider account out of credit',
  1029: 'Sender ID not valid for this message',
  1044: 'Message blocked as spam',
  1047: 'Provider account inactive',
  1090: 'Provider account validity expired',
};

export function classifyMobivasError(code: number): FailureKind {
  if (PERMANENT.has(code)) return 'permanent';
  if (UPSTREAM.has(code)) return 'upstream';
  return 'transient';
}

interface MobivasResponse<T> {
  ErrorCode: number | string;
  ErrorDescription?: string;
  Data: T;
}

interface NumberResult {
  MobileNumber: string;
  MessageId: string;
  MessageErrorCode?: number | string;
  MessageErrorDescription?: string;
}

export interface MobivasOptions {
  baseUrl: string; // e.g. https://user.smsmobivas.co.ke/api/v2
  apiKey: string;
  clientId: string;
  timeoutMs?: number;
}

export class MobivasProvider implements SmsProvider {
  readonly name = 'mobivas';
  private readonly agent: Agent;
  private readonly base: string;

  constructor(private readonly opts: MobivasOptions) {
    this.base = opts.baseUrl.replace(/\/$/, '');
    this.agent = new Agent({
      keepAliveTimeout: 60_000,
      keepAliveMaxTimeout: 600_000,
      connections: 50,
      pipelining: 1,
      connect: { timeout: 5_000 },
    });
  }

  /** Opens the connection ahead of time so the first OTP doesn't pay the handshake. */
  async warmUp(): Promise<void> {
    await this.getBalance().catch(() => {});
  }

  async getBalance(): Promise<number> {
    const qs = new URLSearchParams({ ApiKey: this.opts.apiKey, ClientId: this.opts.clientId });
    const res = await this.call<Array<{ PluginType: string; Credits: string | number }>>('GET', `/Balance?${qs}`);
    const code = Number(res.ErrorCode);
    if (code !== 0) throw new Error(`Mobivas balance error ${code}: ${res.ErrorDescription ?? ''}`);
    const sms = res.Data?.find((d) => d.PluginType === 'SMS') ?? res.Data?.[0];
    // Credits sometimes come back with a currency symbol, e.g. "€0.6991"
    return Number(String(sms?.Credits ?? '0').replace(/[^0-9.\-]/g, ''));
  }

  async send(messages: OutboundSms[]): Promise<SendResult[]> {
    if (messages.length === 0) return [];
    const first = messages[0]!;
    const sameText = messages.every((m) => m.body === first.body && m.senderId === first.senderId);
    const unicode = messages.some((m) => m.encoding === 'UCS2');

    const common = {
      ApiKey: this.opts.apiKey,
      ClientId: this.opts.clientId,
      SenderId: first.senderId,
      Is_Unicode: unicode,
      Is_Flash: false,
      IsRegisteredForDelivery: true,
      DataCoding: unicode ? '8' : '0',
    };

    let res: MobivasResponse<NumberResult[] | null>;
    try {
      if (sameText) {
        // One text to one or many numbers: SendSMS
        res = await this.call('POST', '/SendSMS', {
          ...common,
          Message: first.body,
          MobileNumbers: messages.map((m) => m.to).join(','),
        });
      } else {
        if (messages.some((m) => m.senderId !== first.senderId)) {
          throw new Error('SendBulkSMS batch must share one sender ID');
        }
        // A different text per number (personalised): SendBulkSMS
        res = await this.call('POST', '/SendBulkSMS', {
          ...common,
          MessageParameters: messages.map((m) => ({ Number: m.to, Text: m.body })),
        });
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return messages.map((m) => ({ id: m.id, ok: false, kind: 'transient', code: 'NETWORK', message: msg }));
    }

    const code = Number(res.ErrorCode);
    if (code === INVALID_NUMBER && messages.length > 1) {
      // One bad number makes SMSMobivas reject the whole request. Split in halves until the bad number(s)
      // stand alone, so everyone else still gets their message (about 2·log2(n) extra calls per bad number).
      const mid = Math.ceil(messages.length / 2);
      const [a, b] = await Promise.all([this.send(messages.slice(0, mid)), this.send(messages.slice(mid))]);
      return [...a, ...b];
    }
    if (code !== 0) {
      const kind = classifyMobivasError(code);
      const message = DESCRIPTIONS[code] ?? res.ErrorDescription ?? 'Provider error';
      return messages.map((m) => ({ id: m.id, ok: false, kind, code: `MV${code}`, message }));
    }

    // Match results back to our messages by phone number (they may come back without 254 prefix or reordered).
    const byNumber = new Map<string, NumberResult>();
    for (const r of res.Data ?? []) byNumber.set(last9(r.MobileNumber), r);

    return messages.map((m, i): SendResult => {
      const r = byNumber.get(last9(m.to)) ?? res.Data?.[i];
      if (!r) return { id: m.id, ok: false, kind: 'transient', code: 'NO_RESULT', message: 'Provider returned no result for this number' };
      const perCode = r.MessageErrorCode === undefined ? 0 : Number(r.MessageErrorCode);
      if (perCode !== 0) {
        return {
          id: m.id,
          ok: false,
          kind: classifyMobivasError(perCode),
          code: `MV${perCode}`,
          message: DESCRIPTIONS[perCode] ?? r.MessageErrorDescription ?? 'Provider error',
        };
      }
      if (!r.MessageId) return { id: m.id, ok: false, kind: 'transient', code: 'NO_ID', message: 'Provider returned no message id' };
      return { id: m.id, ok: true, providerMessageId: r.MessageId };
    });
  }

  private async call<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<MobivasResponse<T>> {
    const timeout = this.opts.timeoutMs ?? 10_000;
    const res = await request(this.base + path, {
      method,
      dispatcher: this.agent,
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      headersTimeout: timeout,
      bodyTimeout: timeout,
    });
    const text = await res.body.text();
    if (res.statusCode >= 500) throw new Error(`Mobivas HTTP ${res.statusCode}`);
    try {
      return JSON.parse(text) as MobivasResponse<T>;
    } catch {
      throw new Error(`Mobivas returned non-JSON (HTTP ${res.statusCode})`);
    }
  }

  async close(): Promise<void> {
    await this.agent.close();
  }
}

function last9(n: string): string {
  return String(n).replace(/\D/g, '').slice(-9);
}
