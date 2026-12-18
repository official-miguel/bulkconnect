// Creates N load-test accounts (KES 100,000 each) and writes their API keys to a file.
// Usage: npx tsx --env-file=../../.env src/scripts/loadtest-setup.ts <count> <outFile>
// Development only.
import { writeFileSync } from 'node:fs';
import { pool, withTx } from '../db.js';
import { config, testFeatures } from '../config.js';
import { generateApiKey } from '../services/accounts.js';

if (!testFeatures) throw new Error('Refusing to create load-test accounts in production');

const count = Number(process.argv[2] ?? 20);
const out = process.argv[3];
if (!out) throw new Error('Pass an output file for the keys');

const keys: string[] = [];
for (let i = 0; i < count; i++) {
  const email = `load${i}@loadtest.local`;
  const key = await withTx(async (tx) => {
    const { rows } = await tx.query<{ id: string }>(
      `INSERT INTO accounts (name, email, price_per_segment_cents) VALUES ($1, $2, $3)
       ON CONFLICT (email) DO UPDATE SET name = EXCLUDED.name RETURNING id`,
      [`Load test ${i}`, email, config.DEFAULT_PRICE_PER_SEGMENT_CENTS],
    );
    const accountId = rows[0]!.id;
    await tx.query(
      `INSERT INTO wallets (account_id, balance_cents) VALUES ($1, 10000000)
       ON CONFLICT (account_id) DO UPDATE SET balance_cents = 10000000`,
      [accountId],
    );
    // keep the ledger consistent with the wallet: one adjustment entry that sets the balance
    await tx.query(
      `INSERT INTO ledger_entries (account_id, amount_cents, balance_after_cents, kind, ref_type, note)
       SELECT $1, 10000000 - COALESCE((SELECT balance_after_cents FROM ledger_entries WHERE account_id = $1 ORDER BY created_at DESC, id DESC LIMIT 1), 0),
              10000000, 'adjustment', 'admin', 'Load test credit'`,
      [accountId],
    );
    const k = generateApiKey();
    await tx.query('INSERT INTO api_keys (account_id, name, prefix, key_hash) VALUES ($1, $2, $3, $4)', [accountId, 'load test', k.prefix, k.hash]);
    return k.key;
  });
  keys.push(key);
}
writeFileSync(out, keys.join('\n'));
console.log(`created/updated ${count} load-test accounts; keys written to ${out}`);
await pool.end();
