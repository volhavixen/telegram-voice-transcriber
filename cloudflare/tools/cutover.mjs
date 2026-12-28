import { fileURLToPath } from 'node:url';
import { readSecrets, readStoredWebhookSecret } from './deploy.mjs';

// Print only fixed error codes: caught HTTP errors may contain credential URLs.
async function telegram(token, method, body = {}) {
  let response, data;
  try {
    response = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body), signal: AbortSignal.timeout(20000),
    });
    data = await response.json();
  } catch { throw new Error('TELEGRAM_RESULT_UNKNOWN_CHECK_STATUS'); }
  if (!response.ok || !data.ok) throw new Error('TELEGRAM_REJECTED');
  return data.result;
}

export function workerUrl(raw) {
  const url = new URL(raw);
  if (url.protocol !== 'https:' || !url.hostname.endsWith('.workers.dev') ||
      url.username || url.password || url.port || url.search || url.hash ||
      (url.pathname !== '/' && url.pathname !== '/telegram')) throw new Error('INVALID_WORKER_URL');
  return `${url.origin}/telegram`;
}

export function ensureStopped(pid, probe = process.kill) {
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error('POLLING_PID_REQUIRED');
  try { probe(pid, 0); }
  catch (error) {
    if (error.code === 'ESRCH') return;
    throw new Error('POLLING_STOP_UNCONFIRMED');
  }
  throw new Error('POLLING_STILL_RUNNING');
}

export async function main(args = process.argv.slice(2)) {
  const value = flag => args[args.indexOf(flag) + 1];
  const switching = args.includes('--switch');
  if (!switching && !args.includes('--status')) throw new Error('USE_STATUS_OR_SWITCH');
  const env = await readSecrets();
  const token = env.BOT_TOKEN;
  if (!token) throw new Error('BOT_TOKEN_MISSING');
  const target = args.includes('--url') ? workerUrl(value('--url')) : null;
  if (switching) {
    if (!target) throw new Error('WORKER_URL_REQUIRED');
    ensureStopped(Number(value('--polling-pid')));
    let response, health;
    try {
      response = await fetch(new URL('/health', target), { signal: AbortSignal.timeout(15000) });
      health = await response.json();
    } catch { throw new Error('WORKER_HEALTH_UNCONFIRMED'); }
    if (!response.ok || health.ok !== true || health.version !== 'cloudflare-v1' ||
        health.limits?.audioSeconds !== 600 || health.limits?.audioBytes !== 8388608) {
      throw new Error('WORKER_NOT_READY');
    }
    const previous = await telegram(token, 'getWebhookInfo');
    if (previous.url && previous.url !== target) throw new Error('DIFFERENT_WEBHOOK_PRESENT');
    const secret = await readStoredWebhookSecret();
    ensureStopped(Number(value('--polling-pid')));
    await telegram(token, 'setWebhook', { url: target, secret_token: secret,
      drop_pending_updates: false, allowed_updates: ['message'], max_connections: 1 });
  }
  const info = await telegram(token, 'getWebhookInfo');
  console.log(JSON.stringify({ webhook_configured: Boolean(info.url),
    target_matches: target ? info.url === target : null,
    pending_update_count: info.pending_update_count,
    last_error_date: info.last_error_date ?? null,
    // Error descriptions may contain a remote URL. Keep them out of terminal logs.
    has_last_error: Boolean(info.last_error_message),
  }, null, 2));
  if (switching && info.url !== target) throw new Error('WEBHOOK_SWITCH_UNCONFIRMED');
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    const safe = /^[A-Z_]+$/.test(error.message) ? error.message : 'CUTOVER_FAILED';
    console.error(safe);
    process.exitCode = 1;
  });
}
