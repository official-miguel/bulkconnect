import cluster from 'node:cluster';
import { availableParallelism } from 'node:os';
import { config } from './config.js';

// API_WORKERS = how many CPU cores the API uses (default 1). Each worker is a full copy of the API;
// the OS spreads incoming connections between them. Everything shared lives in Postgres/Redis.
const workers = Math.max(1, Math.min(Number(process.env.API_WORKERS ?? 1) || 1, availableParallelism()));

if (workers > 1 && cluster.isPrimary) {
  console.log(`API starting ${workers} workers on port ${config.API_PORT}`);
  for (let i = 0; i < workers; i++) cluster.fork();
  cluster.on('exit', (worker, code) => {
    if (code !== 0) {
      console.error(`API worker ${worker.process.pid} died (code ${code}); starting a new one`);
      cluster.fork();
    }
  });
  const stop = () => {
    for (const w of Object.values(cluster.workers ?? {})) w?.process.kill('SIGTERM');
    setTimeout(() => process.exit(0), 5000).unref();
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
} else {
  const { buildServer } = await import('./api/server.js');
  const { provider } = await import('./providers/index.js');
  const { pool, relaxedPool } = await import('./db.js');
  const { redis } = await import('./queues.js');
  const { listenForAccountChanges } = await import('./services/accounts.js');

  const app = buildServer();
  // admin changes (suspend, price) made in another API worker reach this one's cache immediately
  const accountSub = await listenForAccountChanges();

  // Open the provider connection before the first OTP arrives.
  await provider.warmUp();
  await app.listen({ port: config.API_PORT, host: '0.0.0.0' });

  const shutdown = async () => {
    await app.close();
    await provider.close();
    await Promise.all([pool.end(), relaxedPool.end()]);
    redis.disconnect();
    accountSub.disconnect();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
