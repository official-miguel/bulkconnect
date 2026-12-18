import type { Tx } from '../db.js';

export class InsufficientBalanceError extends Error {
  constructor(public readonly requiredCents: number, public readonly balanceCents: number) {
    super('Insufficient wallet balance');
  }
}

interface Ref {
  refType: string;
  refId: string;
  note?: string;
}

/**
 * Takes money out of a wallet atomically. The `balance >= amount` check and the update happen in one
 * statement, so two parallel sends can never overspend the same balance.
 */
export async function debit(tx: Tx, accountId: string, amountCents: number, ref: Ref): Promise<number> {
  if (amountCents <= 0) return currentBalance(tx, accountId);
  const { rows } = await tx.query<{ balance_cents: number }>(
    `UPDATE wallets SET balance_cents = balance_cents - $2, updated_at = now()
      WHERE account_id = $1 AND balance_cents >= $2
      RETURNING balance_cents`,
    [accountId, amountCents],
  );
  if (!rows[0]) throw new InsufficientBalanceError(amountCents, await currentBalance(tx, accountId));
  await ledger(tx, accountId, -amountCents, rows[0].balance_cents, 'debit', ref);
  return rows[0].balance_cents;
}

/** Puts money into a wallet (top-up, refund or admin adjustment). */
export async function credit(
  tx: Tx,
  accountId: string,
  amountCents: number,
  kind: 'topup' | 'refund' | 'adjustment',
  ref: Ref,
): Promise<number> {
  const { rows } = await tx.query<{ balance_cents: number }>(
    `INSERT INTO wallets (account_id, balance_cents) VALUES ($1, $2)
     ON CONFLICT (account_id) DO UPDATE SET balance_cents = wallets.balance_cents + EXCLUDED.balance_cents, updated_at = now()
     RETURNING balance_cents`,
    [accountId, amountCents],
  );
  await ledger(tx, accountId, amountCents, rows[0]!.balance_cents, kind, ref);
  return rows[0]!.balance_cents;
}

/**
 * Takes money out as a correction (admin), recorded as an 'adjustment' so it never counts as SMS revenue.
 * Like debit(), the balance check and the update are one statement: the balance can't go below zero.
 */
export async function removeCredit(tx: Tx, accountId: string, amountCents: number, ref: Ref): Promise<number> {
  if (amountCents <= 0) throw new Error('amountCents must be positive');
  const { rows } = await tx.query<{ balance_cents: number }>(
    `UPDATE wallets SET balance_cents = balance_cents - $2, updated_at = now()
      WHERE account_id = $1 AND balance_cents >= $2
      RETURNING balance_cents`,
    [accountId, amountCents],
  );
  if (!rows[0]) throw new InsufficientBalanceError(amountCents, await currentBalance(tx, accountId));
  await ledger(tx, accountId, -amountCents, rows[0].balance_cents, 'adjustment', ref);
  return rows[0].balance_cents;
}

async function currentBalance(tx: Tx, accountId: string): Promise<number> {
  const { rows } = await tx.query<{ balance_cents: number }>('SELECT balance_cents FROM wallets WHERE account_id = $1', [accountId]);
  return rows[0]?.balance_cents ?? 0;
}

async function ledger(tx: Tx, accountId: string, amount: number, after: number, kind: string, ref: Ref) {
  await tx.query(
    `INSERT INTO ledger_entries (account_id, amount_cents, balance_after_cents, kind, ref_type, ref_id, note)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [accountId, amount, after, kind, ref.refType, ref.refId, ref.note ?? null],
  );
}
