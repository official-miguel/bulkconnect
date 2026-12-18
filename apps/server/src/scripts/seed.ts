// Creates a local test account with KES 1,000 credit and an API key.
// Usage: npm run seed            (prints the new test API key once - it is not stored anywhere in plain text)
import { randomBytes } from 'node:crypto';
import { pool, withTx } from '../db.js';
import { config, testFeatures } from '../config.js';
import { generateApiKey } from '../services/accounts.js';
import { credit } from '../services/wallet.js';

if (!testFeatures) {
  console.error('Refusing to seed test data in production');
  process.exit(1);
}

const email = process.argv[2] ?? 'test@bulkconnect.local';
const webhookUrl = process.argv[3] ?? null;

const { key, prefix, hash } = generateApiKey();

await withTx(async (tx) => {
  const { rows } = await tx.query<{ id: string }>(
    `INSERT INTO accounts (name, email, price_per_segment_cents, webhook_url, webhook_secret)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (email) DO UPDATE SET webhook_url = EXCLUDED.webhook_url
     RETURNING id`,
    ['Test Account', email, config.DEFAULT_PRICE_PER_SEGMENT_CENTS, webhookUrl, randomBytes(24).toString('hex')],
  );
  const accountId = rows[0]!.id;
  await tx.query(`INSERT INTO api_keys (account_id, name, prefix, key_hash) VALUES ($1, 'seed key', $2, $3)`, [accountId, prefix, hash]);
  await tx.query('INSERT INTO wallets (account_id) VALUES ($1) ON CONFLICT DO NOTHING', [accountId]);
  await credit(tx, accountId, 100_000, 'adjustment', { refType: 'admin', refId: 'seed', note: 'Test credit KES 1,000' });
  console.log(`account:  ${accountId} (${email})`);
});

console.log(`api key:  ${key}`);
console.log('Save this test key now; only its hash is stored.');
await pool.end();
