// Gives (or takes away) platform-admin access for an existing dashboard user.
//   npm run make-admin -- owner@example.com
//   npm run make-admin -- owner@example.com --remove
// There is deliberately no way to become admin from the website.
import { pool } from '../db.js';

async function main() {
  const args = process.argv.slice(2);
  const remove = args.includes('--remove');
  const email = args.find((a) => !a.startsWith('--'))?.trim().toLowerCase();
  if (!email) {
    console.error('Usage: npm run make-admin -- <email> [--remove]');
    process.exitCode = 1;
    return;
  }
  const { config } = await import('../config.js');
  if (!remove && email !== config.ADMIN_EMAIL) {
    console.error(`Only ${config.ADMIN_EMAIL} can be an admin.`);
    process.exitCode = 1;
    return;
  }
  const { rows } = await pool.query<{ name: string; is_admin: boolean }>(
    'UPDATE users SET is_admin = $2 WHERE email = $1 RETURNING name, is_admin',
    [email, !remove],
  );
  if (!rows[0]) {
    console.error(`No user with email ${email}. They must sign up in the dashboard first.`);
    process.exitCode = 1;
    return;
  }
  console.log(remove ? `${rows[0].name} <${email}> is no longer an admin.` : `${rows[0].name} <${email}> is now an admin. Log out and in again if the Admin link doesn't show.`);
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => pool.end());
