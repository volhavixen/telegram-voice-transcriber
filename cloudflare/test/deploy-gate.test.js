import test from 'node:test';
import assert from 'node:assert/strict';
import { assertApiResponse, assertFreeSubscriptions, environmentForWrangler,
  readSecrets, selectApiToken, validateConfig, verifyFree } from '../tools/deploy.mjs';

const free = (id = 'free-1') => ({
  id, state: 'Provisioned', price: 0,
  rate_plan: { id: 'WORKERS_FREE', public_name: 'Workers Free',
    is_contract: false, externally_managed: false },
});

const page = (result, number, total) => ({
  success: true, result, result_info: { page: number, total_count: total },
});

test('only documented free/default Workers plans pass', () => {
  assert.doesNotThrow(() => assertFreeSubscriptions([]));
  assert.doesNotThrow(() => assertFreeSubscriptions([free()]));
  assert.throws(() => assertFreeSubscriptions([{ ...free(), price: 5 }]));
  assert.throws(() => assertFreeSubscriptions([{ ...free(), state: 'Trial' }]));
  assert.throws(() => assertFreeSubscriptions([{ ...free(), state: 'Cancelled',
    rate_plan: { ...free().rate_plan, id: 'WORKERS_PAID' } }]));
  assert.throws(() => assertFreeSubscriptions([{ ...free(), rate_plan: {
    ...free().rate_plan, id: 'WORKERS_PAID' } }]));
  assert.throws(() => assertFreeSubscriptions([{ ...free(), rate_plan: {
    ...free().rate_plan, id: 'WORKERS_UNKNOWN' } }]));
  assert.throws(() => assertFreeSubscriptions([{ ...free(), state: 'Unknown' }]));
});

test('all subscription pages are inspected before acceptance', async () => {
  const paths = [];
  const get = async path => {
    paths.push(path);
    return paths.length === 1 ? page([free('a')], 1, 2) : page([free('b')], 2, 2);
  };
  await verifyFree(get);
  assert.deepEqual(paths, ['/subscriptions?page=1&per_page=50',
    '/subscriptions?page=2&per_page=50']);
});

test('incomplete or changing pagination fails closed', async () => {
  await assert.rejects(verifyFree(async () => ({ success: true, result: [] })));
  await assert.rejects(verifyFree(async () => page([], 1, 1)));
  let call = 0;
  await assert.rejects(verifyFree(async () => ++call === 1 ?
    page([free('a')], 1, 2) : page([free('a')], 2, 2)));
  call = 0;
  await assert.rejects(verifyFree(async () => ++call === 1 ?
    page([free('a')], 1, 2) : page([{ ...free('b'), price: 5 }], 2, 2)));
});

const terminalPage = (result, number, next = false) => ({
  success: true, result, result_info: { page: number, per_page: 50, next_page: next },
});

test('live pagination without total_count requires an explicit empty terminal page', async () => {
  await verifyFree(async () => terminalPage([], 1));
  const paths = [];
  await verifyFree(async path => {
    paths.push(path);
    return paths.length === 1 ? terminalPage([free()], 1) : terminalPage([], 2);
  });
  assert.equal(paths.length, 2);
  assert.match(paths[1], /page=2&/);
});

test('uncounted pages cannot hide a paid plan after a false next_page flag', async () => {
  let call = 0;
  await assert.rejects(verifyFree(async () => {
    call++;
    if (call === 1) return terminalPage([free('a')], 1);
    if (call === 2) return terminalPage([{ ...free('b'), price: 5 }], 2);
    return terminalPage([], 3);
  }), /платная либо неизвестная/);
  assert.equal(call, 3);
});

test('uncounted malformed, repeated, inconsistent and endless pages fail closed', async () => {
  for (const info of [{}, { page: 1, per_page: 50 },
    { page: 1, per_page: 50, next_page: null },
    { page: 2, per_page: 50, next_page: false },
    { page: 1, per_page: 25, next_page: false }]) {
    await assert.rejects(verifyFree(async () => ({ success: true, result: [], result_info: info })));
  }
  await assert.rejects(verifyFree(async () => terminalPage([], 1, true)));
  let call = 0;
  await assert.rejects(verifyFree(async () => terminalPage([free('same')], ++call)));
  call = 0;
  await assert.rejects(verifyFree(async () => ++call === 1 ?
    terminalPage([free('a')], 1) : page([], 2, 1)));
  call = 0;
  await assert.rejects(verifyFree(async () => terminalPage([free(`id-${++call}`)], call)));
  assert.equal(call, 20);
});

test('only AI and one SQLite Durable Object are configured', () => {
  const config = {
    name: 'telegram-voice-transcriber', main: 'src/index.js', workers_dev: true,
    preview_urls: false, send_metrics: false, observability: { enabled: false },
    ai: { binding: 'AI' }, durable_objects: {
      bindings: [{ name: 'BOT_STATE', class_name: 'BotState' }],
    }, migrations: [{ tag: 'v1', new_sqlite_classes: ['BotState'] }],
    vars: { ACCESS_MODE: 'public' },
  };
  assert.doesNotThrow(() => validateConfig(config));
  assert.throws(() => validateConfig({ ...config, queues: {} }));
  assert.throws(() => validateConfig({ ...config, ai: { binding: 'AI', paid: true } }));
  assert.throws(() => validateConfig({ ...config, durable_objects: { bindings: [] } }));
  assert.throws(() => validateConfig({ ...config, vars: { BOT_TOKEN: 'no' } }));
  assert.throws(() => validateConfig({ ...config, vars: {} }));
  assert.throws(() => validateConfig({ ...config, vars: { ACCESS_MODE: 'unknown' } }));
  assert.throws(() => validateConfig({ ...config, vars: { ACCESS_MODE: 'public', OTHER: 'no' } }));
  assert.doesNotThrow(() => validateConfig({ ...config, vars: { ACCESS_MODE: 'private' } }));
});

test('deploy secrets honor explicit access mode without exposing the token', async () => {
  const config = {
    name: 'telegram-voice-transcriber', main: 'src/index.js', workers_dev: true,
    preview_urls: false, send_metrics: false, observability: { enabled: false },
    ai: { binding: 'AI' }, durable_objects: {
      bindings: [{ name: 'BOT_STATE', class_name: 'BotState' }],
    }, migrations: [{ tag: 'v1', new_sqlite_classes: ['BotState'] }],
    vars: { ACCESS_MODE: 'public' },
  };
  const token = `123456:${'A'.repeat(24)}`;
  const read = async () => `BOT_TOKEN=${token}\nALLOWED_USER_IDS=\n`;
  const publicSecrets = await readSecrets(config, read);
  assert.deepEqual(Object.keys(publicSecrets).sort(), ['ALLOWED_USER_IDS', 'BOT_TOKEN']);
  assert.equal(publicSecrets.ALLOWED_USER_IDS, '');
  await assert.rejects(readSecrets({ ...config, vars: { ACCESS_MODE: 'private' } }, read),
    /ALLOWED_USER_IDS/);
  await assert.rejects(readSecrets({ ...config, vars: { ACCESS_MODE: 'unexpected' } }, read),
    /ACCESS_MODE/);
  const privateSecrets = await readSecrets({ ...config, vars: { ACCESS_MODE: 'private' } },
    async () => `BOT_TOKEN=${token}\nALLOWED_USER_IDS=123, 456\n`);
  assert.equal(privateSecrets.ALLOWED_USER_IDS, '123,456');
});

test('Billing Read token is restricted to subscriptions and never reaches Wrangler', () => {
  const worker = 'w'.repeat(24);
  const billing = 'b'.repeat(24);
  assert.equal(selectApiToken('/subscriptions?page=1&per_page=50', worker, billing), billing);
  assert.equal(selectApiToken('/subscriptions?page=1&per_page=50', worker, undefined), worker);
  assert.equal(selectApiToken('/workers/subdomain', worker, billing), worker);
  assert.throws(() => selectApiToken('/workers/subdomain?x=1', worker, billing));
  assert.throws(() => selectApiToken('/subscriptions?page=1&per_page=50', worker, 'bad token'));
  const env = environmentForWrangler({ CLOUDFLARE_BILLING_API_TOKEN: billing,
    CLOUDFLARE_ACCOUNT_ID: 'a'.repeat(32), OTHER: 'keep' });
  assert.equal(Object.hasOwn(env, 'CLOUDFLARE_BILLING_API_TOKEN'), false);
  assert.equal(env.OTHER, 'keep');
  assert.throws(() => assertApiResponse({ ok: false, status: 403 },
    '/subscriptions?page=1&per_page=50', 'oauth', true), /BILLING_API_TOKEN.*Billing Read/);
  assert.throws(() => assertApiResponse({ ok: false, status: 403 },
    '/subscriptions?page=1&per_page=50', 'oauth', false), /Wrangler OAuth.*Billing Read/);
  assert.doesNotThrow(() => assertApiResponse({ ok: true, status: 200 },
    '/subscriptions?page=1&per_page=50', 'oauth', true));
});

test('the published configuration requires a private allowlist', async () => {
  const { readFile } = await import('node:fs/promises');
  const config = JSON.parse(await readFile(new URL('../wrangler.jsonc', import.meta.url), 'utf8'));
  assert.equal(config.vars.ACCESS_MODE, 'private');
  validateConfig(config);
});
