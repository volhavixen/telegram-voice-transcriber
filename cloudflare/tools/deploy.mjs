#!/usr/bin/env node
// Deploy only after a complete, read-only Workers Free plan check.
import { randomBytes } from 'node:crypto';
import { readFile, lstat, writeFile, mkdir, realpath } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';
import { accessReady } from '../src/rules.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const wrangler = join(root, 'node_modules', 'wrangler', 'bin', 'wrangler.js');
const configPath = join(root, 'wrangler.jsonc');
const secretPath = join(root, '.env.webhook-secret');
const tempPath = join(root, '.wrangler', 'deploy-tmp');
const accountId = process.env.CLOUDFLARE_ACCOUNT_ID;
let apiToken = process.env.CLOUDFLARE_API_TOKEN;
const billingApiToken = process.env.CLOUDFLARE_BILLING_API_TOKEN;
let authKind = 'api_token';
const api = 'https://api.cloudflare.com/client/v4';

function insist(condition, message) {
  if (!condition) throw new Error(message);
}

export function environmentForWrangler(source = process.env) {
  const env = { ...source };
  delete env.CLOUDFLARE_BILLING_API_TOKEN;
  return env;
}

async function safeWranglerEnv() {
  await mkdir(tempPath, { recursive: true, mode: 0o700 });
  const actual = await realpath(tempPath);
  insist(actual.startsWith(`${root}${sep}`), 'Временный каталог Wrangler вышел за пределы проекта.');
  return { ...environmentForWrangler(), CI: 'true', CLOUDFLARE_SEND_METRICS: 'false',
    WRANGLER_WRITE_LOGS: 'false', WRANGLER_HIDE_BANNER: 'true', TMPDIR: actual };
}

// JSONC comments may occur outside strings. Wrangler's config is parsed locally
// only to reject extra products, paid settings, and accidental secret variables.
function withoutComments(input) {
  let output = '';
  let string = false;
  let escape = false;
  for (let i = 0; i < input.length; i++) {
    const c = input[i];
    if (string) {
      output += c;
      if (escape) escape = false;
      else if (c === '\\') escape = true;
      else if (c === '"') string = false;
    } else if (c === '"') {
      string = true;
      output += c;
    } else if (c === '/' && input[i + 1] === '/') {
      while (i < input.length && input[i] !== '\n') i++;
      output += '\n';
    } else if (c === '/' && input[i + 1] === '*') {
      i += 2;
      while (i < input.length && !(input[i] === '*' && input[i + 1] === '/')) i++;
      insist(i < input.length, 'Незакрытый комментарий Wrangler config.');
      i++;
    } else output += c;
  }
  return output.replace(/,\s*([}\]])/g, '$1');
}

export function validateConfig(config) {
  const keys = ['$schema', 'name', 'main', 'compatibility_date', 'workers_dev',
    'preview_urls', 'send_metrics', 'observability', 'ai', 'durable_objects', 'migrations', 'vars'];
  insist(Object.keys(config).every(key => keys.includes(key)), 'Wrangler config содержит неподтверждённые настройки.');
  insist(config.name === 'telegram-voice-transcriber' && config.main === 'src/index.js' &&
    config.workers_dev === true && config.preview_urls === false &&
    config.send_metrics === false && config.observability?.enabled === false &&
    Object.keys(config.observability).length === 1,
  'Wrangler config не соответствует проверенной конфигурации Worker.');
  insist(config.ai?.binding === 'AI' && Object.keys(config.ai).length === 1 &&
    Array.isArray(config.durable_objects?.bindings) &&
    config.durable_objects.bindings.length === 1 &&
    config.durable_objects.bindings[0]?.name === 'BOT_STATE' &&
    config.durable_objects.bindings[0]?.class_name === 'BotState' &&
    Object.keys(config.durable_objects).length === 1 &&
    Object.keys(config.durable_objects.bindings[0]).length === 2,
  'Разрешены только AI и SQLite Durable Object BOT_STATE.');
  insist(Array.isArray(config.migrations) && config.migrations.length === 1 &&
    config.migrations[0]?.tag === 'v1' &&
    JSON.stringify(config.migrations[0]?.new_sqlite_classes) === '["BotState"]' &&
    Object.keys(config.migrations[0]).length === 2,
  'Ожидалась единственная SQLite DO migration v1.');
  insist(config.vars && Object.keys(config.vars).length === 1 &&
    ['public', 'private'].includes(config.vars.ACCESS_MODE),
  'Wrangler config должен задавать только ACCESS_MODE=public или private.');
}

export function assertFreeSubscriptions(subscriptions) {
  insist(Array.isArray(subscriptions), 'Список подписок недоступен.');
  for (const sub of subscriptions) {
    const plan = sub?.rate_plan;
    insist(typeof plan?.id === 'string' && typeof sub?.state === 'string',
      'Неизвестный формат подписки; тариф не подтверждён.');
    insist(['Cancelled', 'Failed', 'Expired', 'Paid', 'Provisioned', 'Trial', 'AwaitingPayment'].includes(sub.state),
      'Неизвестный статус подписки; тариф не подтверждён.');
    const id = plan.id.toLowerCase();
    const title = String(plan.public_name ?? '').toLowerCase();
    if (!id.includes('workers') && !title.includes('workers')) continue;
    const free = (id === 'workers_free' || (id === 'free' && title === 'workers free')) &&
      sub.price === 0 && plan.is_contract === false && plan.externally_managed === false &&
      ['Paid', 'Provisioned'].includes(sub.state);
    insist(free, 'Workers Free не подтверждён: есть платная либо неизвестная Workers-подписка.');
  }
  // With no active Workers subscription, Cloudflare defaults accounts to Workers Free.
}

async function credential() {
  insist(/^[a-f0-9]{32}$/i.test(accountId ?? ''), 'Задайте CLOUDFLARE_ACCOUNT_ID (32 hex).');
  insist(!process.env.CLOUDFLARE_API_KEY && !process.env.CLOUDFLARE_EMAIL,
    'Global API key не поддерживается.');
  insist(!billingApiToken || /^[A-Za-z0-9_-]{20,}$/.test(billingApiToken),
    'CLOUDFLARE_BILLING_API_TOKEN некорректен.');
  if (!apiToken) {
    authKind = 'oauth';
    apiToken = await readWranglerOAuthToken();
  }
  insist(typeof apiToken === 'string' && apiToken.length >= 20,
    'Нужен Wrangler OAuth либо CLOUDFLARE_API_TOKEN с Workers Admin.');
}

export function selectApiToken(path, workerToken, billingToken) {
  insist(path === '/workers/subdomain' || /^\/subscriptions\?page=\d+&per_page=\d+$/.test(path),
    'Неподтверждённый путь Cloudflare API.');
  if (path.startsWith('/subscriptions?') && billingToken) {
    insist(/^[A-Za-z0-9_-]{20,}$/.test(billingToken),
      'CLOUDFLARE_BILLING_API_TOKEN некорректен.');
    return billingToken;
  }
  return workerToken;
}

export function assertApiResponse(response, path, kind, usingBillingToken) {
  insist(response.ok, response.status === 403 && path.startsWith('/subscriptions?') ?
    usingBillingToken ? 'CLOUDFLARE_BILLING_API_TOKEN не даёт Billing Read для этого аккаунта.' :
      kind === 'oauth' ? 'Wrangler OAuth не даёт Billing Read; задайте CLOUDFLARE_BILLING_API_TOKEN с Billing Read.' :
        'CLOUDFLARE_API_TOKEN не даёт Billing Read для этого аккаунта.' :
    `Cloudflare API отказал (HTTP ${response.status}); тариф не подтверждён.`);
}

async function readWranglerOAuthToken() {
  const env = await safeWranglerEnv();
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, [wrangler, 'auth', 'token', '--json'], {
      cwd: root, env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout.on('data', chunk => {
      output += chunk.toString();
      if (output.length > 16384) child.kill();
    });
    child.stderr.resume();
    child.on('error', () => reject(new Error('Wrangler auth недоступен.')));
    child.on('close', code => {
      if (code !== 0 || output.length > 16384) {
        reject(new Error('Wrangler OAuth недоступен; задайте CLOUDFLARE_API_TOKEN.'));
        return;
      }
      try {
        const data = JSON.parse(output);
        insist(data.type === 'oauth' && typeof data.token === 'string',
          'Wrangler не вернул OAuth token.');
        resolvePromise(data.token);
      } catch { reject(new Error('Wrangler OAuth не дал проверяемый токен.')); }
    });
  });
}

async function cfGet(path) {
  let response;
  const selectedToken = selectApiToken(path, apiToken, billingApiToken);
  try {
    response = await fetch(`${api}/accounts/${accountId}${path}`, {
      headers: { Authorization: `Bearer ${selectedToken}` },
      signal: AbortSignal.timeout(15000),
    });
  } catch { throw new Error('Cloudflare API недоступен; тариф не подтверждён.'); }
  assertApiResponse(response, path, authKind,
    Boolean(billingApiToken && path.startsWith('/subscriptions?')));
  let body;
  try { body = await response.json(); }
  catch { throw new Error('Cloudflare API вернул не-JSON; тариф не подтверждён.'); }
  insist(body?.success === true, 'Cloudflare API не подтвердил запрос; тариф не подтверждён.');
  return body;
}

export async function verifyFree(get = cfGet) {
  const all = [];
  const ids = new Set();
  let total = null;
  let pagination = null;
  for (let page = 1; page <= 20; page++) {
    const body = await get(`/subscriptions?page=${page}&per_page=50`);
    const info = body.result_info;
    insist(body.success === true && Array.isArray(body.result) && info &&
      body.result.length <= 50, 'Неполный список подписок; тариф не подтверждён.');
    const counted = Object.hasOwn(info, 'total_count');
    const currentPagination = counted ? 'counted' : 'terminal';
    if (pagination === null) pagination = currentPagination;
    insist(pagination === currentPagination,
      'Пагинация подписок изменилась; тариф не подтверждён.');
    if (counted) {
      insist(Number.isSafeInteger(info.total_count) && info.total_count >= 0 &&
        info.total_count <= 1000 && (info.page === undefined || info.page === page),
      'Неполный список подписок; тариф не подтверждён.');
      if (total === null) total = info.total_count;
      insist(total === info.total_count && all.length + body.result.length <= total,
        'Пагинация подписок изменилась; тариф не подтверждён.');
    } else {
      // Live subscriptions responses can omit total_count. Follow every numbered
      // page until an explicitly terminal empty page, as the SDK does for arrays.
      // Never trust next_page=false on a nonempty page as proof of completeness.
      insist(info.page === page && info.per_page === 50 &&
        typeof info.next_page === 'boolean' &&
        Object.keys(info).every(key => ['page', 'per_page', 'next_page'].includes(key)),
      'Неполный список подписок; тариф не подтверждён.');
    }
    for (const sub of body.result) {
      insist(typeof sub?.id === 'string' && !ids.has(sub.id),
        'Повтор или неизвестный ID подписки; тариф не подтверждён.');
      ids.add(sub.id);
      all.push(sub);
    }
    if ((counted && all.length === total) ||
      (!counted && body.result.length === 0 && info.next_page === false)) {
      assertFreeSubscriptions(all);
      return;
    }
    insist(body.result.length > 0, 'Пагинация подписок оборвалась; тариф не подтверждён.');
  }
  throw new Error('Список подписок слишком длинный; тариф не подтверждён.');
}

export async function readSecrets(config, read = readFile) {
  const deploymentConfig = config ?? JSON.parse(withoutComments(await read(configPath, 'utf8')));
  validateConfig(deploymentConfig);
  let source;
  try { source = parseEnv(await read(resolve(root, '..', '.env'), 'utf8')); }
  catch { throw new Error('Не удалось прочитать ../.env с BOT_TOKEN.'); }
  const token = source.BOT_TOKEN;
  const users = source.ALLOWED_USER_IDS ?? '';
  insist(/^\d{6,}:[A-Za-z0-9_-]{20,}$/.test(token ?? ''), 'BOT_TOKEN в ../.env отсутствует или некорректен.');
  insist(accessReady(deploymentConfig.vars.ACCESS_MODE, users),
    'Для ACCESS_MODE=private ALLOWED_USER_IDS в ../.env должен содержать ID через запятую.');
  return { BOT_TOKEN: token, ALLOWED_USER_IDS: users.split(',').map(x => x.trim()).join(',') };
}

export async function readStoredWebhookSecret() {
  const stat = await lstat(secretPath);
  insist(stat.isFile() && !stat.isSymbolicLink() && (stat.mode & 0o077) === 0,
    'Файл webhook secret должен быть обычным файлом mode 0600.');
  const value = parseEnv(await readFile(secretPath, 'utf8')).WEBHOOK_SECRET;
  insist(/^[a-f0-9]{64}$/.test(value ?? ''), 'Сохранённый webhook secret некорректен.');
  return value;
}

async function webhookSecret() {
  let exists = false;
  try {
    const stat = await lstat(secretPath);
    insist(stat.isFile() && !stat.isSymbolicLink() && (stat.mode & 0o077) === 0,
      'Файл webhook secret должен быть обычным файлом mode 0600.');
    exists = true;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  if (!exists) {
    const value = randomBytes(32).toString('hex');
    await writeFile(secretPath, `WEBHOOK_SECRET=${value}\n`, { flag: 'wx', mode: 0o600 });
  }
  return readStoredWebhookSecret();
}

async function workerSubdomain() {
  const body = await cfGet('/workers/subdomain');
  const subdomain = body.result?.subdomain;
  insist(typeof subdomain === 'string' && /^[a-z0-9-]+$/.test(subdomain),
    'Для проверки нужен настроенный workers.dev subdomain.');
  return subdomain;
}

async function runWrangler(args, input) {
  const env = await safeWranglerEnv();
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, [wrangler, ...args], {
      cwd: root,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    // Wrangler output can include URLs or diagnostics with sensitive data.
    // Discard it and report only a stage and exit status.
    child.stdout.resume();
    child.stderr.resume();
    child.on('error', () => reject(new Error('Wrangler не запустился.')));
    child.on('close', (code) => code === 0 ? resolvePromise() :
      reject(new Error(`Wrangler ${args[0]} завершился с кодом ${code ?? 'unknown'}.`)));
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

async function main() {
  const mode = process.argv[2] ?? 'deploy';
  insist(['check', 'deploy'].includes(mode) && process.argv.length <= 3,
    'Использование: node tools/deploy.mjs [check|deploy]');
  await credential();
  const config = JSON.parse(withoutComments(await readFile(configPath, 'utf8')));
  validateConfig(config);
  const secrets = mode === 'deploy' ? await readSecrets(config) : null;
  await verifyFree();
  if (mode === 'check') {
    console.log('Workers Free: подтверждено через Cloudflare API; изменений нет.');
    return;
  }
  const subdomain = await workerSubdomain();
  secrets.WEBHOOK_SECRET = await webhookSecret();
  // No retries: the result of a failed deployment or secret write may be unclear.
  await verifyFree();
  await runWrangler(['deploy', '--config', configPath], undefined);
  console.log('Код Worker развёрнут. Проверяю тариф перед загрузкой секретов.');
  await verifyFree();
  await runWrangler(['secret', 'bulk', '--config', configPath], `${JSON.stringify(secrets)}\n`);
  console.log('Секреты загружены одним запросом. Проверяю Worker.');
  await verifyFree();
  const healthUrl = `https://telegram-voice-transcriber.${subdomain}.workers.dev/health`;
  let response;
  try { response = await fetch(healthUrl, { signal: AbortSignal.timeout(15000) }); }
  catch { throw new Error('Worker развёрнут, но /health недоступен. Не переключайте Telegram.'); }
  let health;
  try { health = await response.json(); } catch { /* treated below */ }
  insist(response.ok && health?.ok === true && health?.version === 'cloudflare-v1',
    'Worker развёрнут, но /health не подтвердил готовность. Не переключайте Telegram.');
  console.log(`Готово: ${healthUrl}. Telegram ещё не переключён.`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    console.error(`Остановлено: ${error.message}`);
    process.exitCode = 1;
  });
}
