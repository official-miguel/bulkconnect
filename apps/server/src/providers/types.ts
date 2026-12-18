// Every SMS provider (SMSMobivas now, a backup provider later) implements this interface,
// so the rest of the app never depends on one provider's API.

export interface OutboundSms {
  /** our message id */
  id: string;
  to: string; // 2547XXXXXXXX
  body: string;
  senderId: string;
  encoding: 'GSM7' | 'UCS2';
}

/**
 * - transient: try again shortly (timeouts, provider busy)
 * - upstream:  problem with OUR provider account (no credit, key/IP issue) - retry later and alert the admin
 * - permanent: the message itself is bad (invalid number/sender, spam) - fail it and refund the customer
 */
export type FailureKind = 'transient' | 'upstream' | 'permanent';

export type SendResult =
  | { id: string; ok: true; providerMessageId: string }
  | { id: string; ok: false; kind: FailureKind; code: string; message: string };

export interface SmsProvider {
  readonly name: string;
  /** Sends messages; one result per input message, in any order. Never throws for provider errors. */
  send(messages: OutboundSms[]): Promise<SendResult[]>;
  /** Remaining provider credit, in provider units. */
  getBalance(): Promise<number>;
}
