// A fake SMSMobivas API for local development and tests. Sends nothing real and costs nothing.
// Behaviour:
//   - number 254700000013          -> error 13 (invalid number, permanent)
//   - message containing "#flaky"   -> first attempt error 34 (temporary), then success
//   - numbers ending in 99          -> delivery report UNDELIV, everything else DELIVRD
//   - every accepted message gets a delivery report posted to our webhook ~1.5 s later
import Fastify from 'fastify';
import { randomUUID } from 'node:crypto';

const PORT = Number(process.env.MOCK_PORT ?? 4100);
const API_KEY = process.env.MOBIVAS_API_KEY ?? 'mock-api-key';
const CLIENT_ID = process.env.MOBIVAS_CLIENT_ID ?? 'mock-client-id';
const DLR_URL = `${process.env.PUBLIC_BASE_URL ?? 'http://localhost:4000'}/webhooks/mobivas/dlr/${process.env.MOBIVAS_DLR_TOKEN}`;
const LATENCY_MS = Number(process.env.MOCK_LATENCY_MS ?? 150);
const VERBOSE = process.env.MOCK_VERBOSE === 'true';

const app = Fastify({ logger: false });
const flakySeen = new Set<string>();
let units = 10_000;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function authOk(b: { ApiKey?: string; ClientId?: string }) {
  return b.ApiKey === API_KEY && b.ClientId === CLIENT_ID;
}

function scheduleDlr(messageId: string, number: string) {
  setTimeout(() => {
    fetch(DLR_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ MessageId: messageId, Status: number.endsWith('99') ? 'UNDELIV' : 'DELIVRD', DoneDate: new Date().toISOString() }),
    }).catch((e) => console.error('mock: DLR post failed', e.message));
  }, 1500);
}

function accept(pairs: { number: string; text: string }[]) {
  if (pairs.some((p) => p.number === '254700000013')) return { ErrorCode: 13, ErrorDescription: 'Invalid mobile numbers', Data: null };
  const flaky = pairs.find((p) => p.text.includes('#flaky'));
  if (flaky && !flakySeen.has(flaky.text)) {
    flakySeen.add(flaky.text);
    return { ErrorCode: 34, ErrorDescription: 'Unable to create campaign at this time please try again later.', Data: null };
  }
  units -= pairs.length;
  const Data = pairs.map((p) => {
    const MessageId = randomUUID();
    scheduleDlr(MessageId, p.number);
    return { MobileNumber: p.number, MessageId };
  });
  return { ErrorCode: 0, ErrorDescription: 'Success', Data };
}

app.get('/api/v2/Balance', async (req) => {
  const q = req.query as { ApiKey?: string; ClientId?: string };
  await sleep(LATENCY_MS);
  if (!authOk(q)) return { ErrorCode: 7, ErrorDescription: 'Invalid ApiCredentials', Data: null };
  return { ErrorCode: 0, ErrorDescription: 'Success', Data: [{ PluginType: 'SMS', Credits: units }] };
});

app.post('/api/v2/SendSMS', async (req) => {
  const b = req.body as { ApiKey?: string; ClientId?: string; MobileNumbers: string; Message: string };
  await sleep(LATENCY_MS);
  if (!authOk(b)) return { ErrorCode: 7, ErrorDescription: 'Invalid ApiCredentials', Data: null };
  const result = accept(b.MobileNumbers.split(',').map((n) => ({ number: n, text: b.Message })));
  if (VERBOSE || result.ErrorCode !== 0) console.log(`mock SendSMS -> ${b.MobileNumbers.split(',').length} number(s): ErrorCode ${result.ErrorCode}`);
  return result;
});

app.post('/api/v2/SendBulkSMS', async (req) => {
  const b = req.body as { ApiKey?: string; ClientId?: string; MessageParameters: { Number: string; Text: string }[] };
  await sleep(LATENCY_MS);
  if (!authOk(b)) return { ErrorCode: 7, ErrorDescription: 'Invalid ApiCredentials', Data: null };
  const result = accept(b.MessageParameters.map((p) => ({ number: p.Number, text: p.Text })));
  if (VERBOSE || result.ErrorCode !== 0) console.log(`mock SendBulkSMS -> ${b.MessageParameters.length} message(s): ErrorCode ${result.ErrorCode}`);
  return result;
});

await app.listen({ port: PORT, host: process.env.MOCK_HOST ?? '127.0.0.1' });
console.log(`mock SMSMobivas listening on http://127.0.0.1:${PORT}/api/v2 (DLRs -> ${DLR_URL.replace(/dlr\/.*/, 'dlr/***')})`);
