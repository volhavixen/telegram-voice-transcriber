import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { build } from 'esbuild';
import { blankState, LIMITS } from '../src/rules.js';

const SECRET = 'local-test-webhook-secret-32-characters';
const RUN_ROOT = process.env.CLOUD_TEST_RUN_DIR ?? path.resolve('test/.tmp');
const bundle = await build({ entryPoints: [path.resolve('test/worker-fixture.js')],
  bundle: true, format: 'esm', platform: 'browser', write: false,
  external: ['cloudflare:workers'] });
const SCRIPT = bundle.outputFiles[0].text;
const json = (body, status = 200) => Response.json(body, { status });
const incoming = (id, media = { voice: { file_id: `file${id}`, duration: 2, file_size: 3 } }) => ({
  update_id: id, message: { message_id: id + 100, chat: { id: 123, type: 'private' },
    from: { id: 123 }, ...media },
});

async function harness(t, opts = {}) {
  await mkdir(RUN_ROOT, { recursive: true });
  const dir = await mkdtemp(path.join(RUN_ROOT, 'workerd-'));
  const calls = { getFile: [], download: [], ai: [], sendMessage: [] };
  const outboundService = async request => {
    const url = new URL(request.url);
    if (url.pathname.endsWith('/getFile')) {
      calls.getFile.push(await request.json());
      return json({ ok: true, result: opts.file ?? { file_path: 'voice/file.ogg', file_size: 3 } });
    }
    if (url.pathname.includes('/file/bot')) {
      calls.download.push(url.pathname.slice(url.pathname.lastIndexOf('/') + 1));
      return opts.downloadResponse?.() ?? new Response(new Uint8Array([1, 2, 3]));
    }
    if (url.pathname === '/ai') {
      const { model, input } = await request.json();
      calls.ai.push({ model, audioLength: input.audio.length });
      return opts.aiResponse?.() ?? json({ text: 'Распознанный текст' });
    }
    if (url.pathname.endsWith('/sendMessage')) {
      calls.sendMessage.push(await request.json());
      return opts.sendResponse?.(calls.sendMessage.length) ?? json({ ok: true, result: { message_id: 999 } });
    }
    throw new Error('unexpected outbound route');
  };
  const settings = convertV4MiniflareOptions({
    script: SCRIPT, scriptPath: path.resolve('test/worker-fixture.js'), modules: true,
    compatibilityDate: '2026-12-17', resourcePersistencePath: dir,
    bindings: { BOT_TOKEN: 'local-test-token', WEBHOOK_SECRET: SECRET,
      ALLOWED_USER_IDS: '123', ACCESS_MODE: 'private', AI: true, ...opts.bindings },
    durableObjects: { BOT_STATE: { className: 'TestBotState', useSQLite: true } },
    outboundService,
  });
  let mf = new Miniflare(settings);
  t.after(async () => { await mf.dispose(); await rm(dir, { recursive: true, force: true }); });
  const namespace = await mf.getDurableObjectNamespace('BOT_STATE');
  const stub = namespace.getByName('bot-v1');
  const post = (item, headers = { 'X-Telegram-Bot-Api-Secret-Token': SECRET }) =>
    mf.dispatchFetch('http://localhost/telegram', { method: 'POST', headers, body: JSON.stringify(item) });
  return { mf, settings, stub, calls, post, dir,
    async restart() {
      await mf.dispose();
      mf = new Miniflare(settings);
      return (await mf.getDurableObjectNamespace('BOT_STATE')).getByName('bot-v1');
    },
  };
}

test('real ingress rejects unauthenticated, malformed and unauthorized updates', async t => {
  const h = await harness(t);
  assert.equal((await h.mf.dispatchFetch('http://localhost/health')).status, 200);
  assert.equal((await h.post(incoming(1), {})).status, 403);
  assert.equal((await h.post(incoming(1), { 'X-Telegram-Bot-Api-Secret-Token': SECRET })).status, 200);
  assert.equal((await h.post({ ...incoming(2), message: { ...incoming(2).message, from: { id: 456 } } })).status, 200);
  assert.equal((await h.mf.dispatchFetch('http://localhost/telegram', {
    method: 'POST', headers: { 'X-Telegram-Bot-Api-Secret-Token': SECRET }, body: '{bad',
  })).status, 400);
  assert.equal((await h.mf.dispatchFetch('http://localhost/else')).status, 404);
  const state = await h.stub.inspect();
  assert.equal(state.pending.length, 1);
  assert.equal(state.updates, 1);
  assert.notEqual(await h.stub.alarmAt(), null);
  await h.stub.clearAlarm();
});

test('real SQLite DO alarm downloads once, invokes AI once and delivers transcript', async t => {
  const h = await harness(t);
  const [a, b] = await Promise.all([h.post(incoming(1)), h.post(incoming(1))]);
  assert.equal(a.status, 200);
  assert.equal(b.status, 200);
  assert.equal((await h.stub.inspect()).pending.length, 1);
  await h.stub.triggerAlarm();
  const state = await h.stub.inspect();
  assert.equal(state.pending.length, 0);
  assert.equal(state.jobs, 1);
  assert.equal(state.seconds, 2);
  assert.equal(h.calls.getFile.length, 1);
  assert.equal(h.calls.download.length, 1);
  assert.equal(h.calls.ai.length, 1);
  assert.equal(h.calls.sendMessage.length, 1);
  assert.equal(h.calls.sendMessage[0].text, 'Распознанный текст');
  assert.ok(await h.stub.alarmAt() > Date.now() + 23 * 3600000);
});

test('public ingress shares one durable budget across users and keeps private-chat gates', async t => {
  const h = await harness(t, { bindings: { ACCESS_MODE: 'public', ALLOWED_USER_IDS: '' } });
  assert.equal((await h.mf.dispatchFetch('http://localhost/health')).status, 200);
  const state = blankState(Date.now());
  state.seconds = LIMITS.dailyAudioSeconds - 2;
  await h.stub.replaceState(state);
  assert.equal((await h.post(incoming(100))).status, 200);
  await h.stub.clearAlarm();
  const other = incoming(101, { voice: { file_id: 'other', duration: 2 },
    chat: { id: 456, type: 'private' }, from: { id: 456 } });
  assert.equal((await h.post(other)).status, 200);
  await h.stub.clearAlarm();
  for (const item of [
    incoming(102, { text: '/start', chat: { id: 456, type: 'group' }, from: { id: 456 } }),
    incoming(103, { text: '/start', chat: { id: 456, type: 'private' }, from: { id: 123 } }),
    incoming(104, { text: '/start', chat: { id: -1, type: 'private' }, from: { id: -1 } }),
  ]) assert.equal(await (await h.post(item)).text(), 'Ignored');
  assert.equal((await h.post(incoming(105), {})).status, 403);
  const saved = await h.stub.inspect();
  assert.deepEqual(saved.pending.map(x => [x.chat, x.kind]), [[123, 'audio'], [456, 'text']]);
  assert.match(saved.pending[1].text, /Дневной лимит/);
  assert.equal(saved.seconds, LIMITS.dailyAudioSeconds);
  assert.equal(saved.jobs, 1);
  await h.stub.triggerAlarm();
  await h.stub.clearAlarm();
  await h.stub.triggerAlarm();
  assert.equal(h.calls.ai.length, 1);
  assert.deepEqual(h.calls.sendMessage.map(x => x.chat_id), [123, 456]);
  assert.equal((await h.stub.inspect()).pending.length, 0);
});

test('readiness and ingress fail closed for an unknown mode or empty private allowlist', async t => {
  for (const bindings of [
    { ACCESS_MODE: 'unknown' }, { ACCESS_MODE: '' },
    { ACCESS_MODE: 'private', ALLOWED_USER_IDS: '' },
  ]) {
    const h = await harness(t, { bindings });
    assert.equal((await h.mf.dispatchFetch('http://localhost/health')).status, 503);
    assert.equal((await h.post(incoming(106))).status, 503);
    assert.equal(await h.stub.inspect(), undefined);
    assert.equal(h.calls.ai.length, 0);
  }
});

test('persisted queued work survives workerd restart and handles AI failure', async t => {
  const h = await harness(t, { aiResponse: () => json({ error: 'quota' }, 429) });
  assert.equal((await h.post(incoming(10))).status, 200);
  await h.stub.clearAlarm();
  const restarted = await h.restart();
  assert.equal((await restarted.inspect()).pending.length, 1);
  await restarted.triggerAlarm();
  assert.equal(h.calls.ai.length, 1);
  assert.equal(h.calls.sendMessage.length, 1);
  assert.match(h.calls.sendMessage[0].text, /бесплатная квота/);
  assert.equal((await restarted.inspect()).pending.length, 0);
});

test('429 send rejection retries via alarm without a second AI call', async t => {
  const h = await harness(t, { sendResponse: n => n === 1
    ? json({ ok: false, parameters: { retry_after: 2 } }, 429)
    : json({ ok: true, result: { message_id: 777 } }) });
  await h.post(incoming(11));
  await h.stub.triggerAlarm();
  const interim = JSON.parse(JSON.stringify(await h.stub.inspect()));
  assert.equal(interim.pending.length, 1);
  assert.equal(interim.pending[0].next, 0);
  assert.equal(interim.pending[0].sending, false);
  assert.ok((await h.stub.alarmAt()) > Date.now());
  await h.stub.triggerAlarm();
  assert.equal(h.calls.sendMessage.length, 1);
  interim.pending[0].retryAt = 1;
  await h.stub.replaceState(interim);
  await h.stub.triggerAlarm();
  assert.equal(h.calls.ai.length, 1);
  assert.equal(h.calls.sendMessage.length, 2);
  assert.equal((await h.stub.inspect()).pending.length, 0);
});

test('uncertain send outcome stops without blind retry or duplicate AI', async t => {
  const h = await harness(t, { sendResponse: () => new Response('upstream', { status: 502 }) });
  await h.post(incoming(12));
  await h.stub.triggerAlarm();
  assert.equal(h.calls.ai.length, 1);
  assert.equal(h.calls.sendMessage.length, 1);
  assert.equal((await h.stub.inspect()).pending.length, 0);
  await h.stub.triggerAlarm();
  assert.equal(h.calls.sendMessage.length, 1);
});

test('429 retry delay beyond one hour is not shortened or retried', async t => {
  const h = await harness(t, { sendResponse: () =>
    json({ ok: false, parameters: { retry_after: 3601 } }, 429) });
  await h.post(incoming(17));
  await h.stub.clearAlarm();
  await h.stub.triggerAlarm();
  assert.equal(h.calls.ai.length, 1);
  assert.equal(h.calls.sendMessage.length, 1);
  assert.equal((await h.stub.inspect()).pending.length, 0);
  assert.ok(await h.stub.alarmAt() > Date.now() + 23 * 3600000);
});

test('interrupted inference on restart does not call AI twice', async t => {
  const h = await harness(t);
  const state = blankState(Date.now());
  state.pending.push({ id: '13', chat: 123, message: 113, kind: 'audio', file: 'file13',
    seconds: 2, phase: 'transcribing', created: Date.now(), next: 0, sending: false });
  state.jobs = 1;
  state.seconds = 2;
  await h.stub.replaceState(state);
  const restarted = await h.restart();
  assert.equal((await restarted.inspect()).pending[0].phase, 'transcribing');
  await restarted.triggerAlarm();
  assert.equal(h.calls.ai.length, 0);
  assert.match(h.calls.sendMessage[0].text, /Обработка прервалась/);
  assert.equal((await restarted.inspect()).pending.length, 0);
});

test('scheduled alarm invokes real DO without a manual trigger', async t => {
  const sent = Promise.withResolvers();
  const h = await harness(t, { sendResponse: () => {
    sent.resolve();
    return json({ ok: true, result: { message_id: 1 } });
  } });
  assert.equal((await h.post(incoming(14))).status, 200);
  await Promise.race([sent.promise, new Promise((_, reject) => {
    const timer = setTimeout(() => reject(new Error('scheduled alarm did not send')), 5000);
    timer.unref();
  })]);
  assert.equal(h.calls.ai.length, 1);
  assert.equal(h.calls.sendMessage.length, 1);
  assert.equal((await h.stub.inspect()).pending.length, 0);
});

test('streamed file at 8 MiB reaches AI; one extra byte is rejected before AI', async t => {
  const limit = 8 * 1024 * 1024;
  assert.equal(LIMITS.audioBytes, limit);
  const exact = await harness(t, { file: { file_path: 'voice/file.ogg', file_size: limit },
    downloadResponse: () => new Response(new Uint8Array(limit)) });
  await exact.post(incoming(15, { voice: { file_id: 'file15', duration: 600, file_size: limit } }));
  await exact.stub.clearAlarm();
  await exact.stub.triggerAlarm();
  assert.equal(exact.calls.ai.length, 1);
  assert.equal(exact.calls.ai[0].audioLength, 4 * Math.ceil(limit / 3));
  assert.equal(exact.calls.sendMessage.length, 1);
  const over = await harness(t, { file: { file_path: 'voice/file.ogg', file_size: limit },
    downloadResponse: () => new Response(new ReadableStream({ start(controller) {
      controller.enqueue(new Uint8Array(limit + 1));
      controller.close();
    } })) });
  await over.post(incoming(16, { voice: { file_id: 'file16', duration: 600, file_size: limit } }));
  await over.stub.clearAlarm();
  await over.stub.triggerAlarm();
  assert.equal(over.calls.ai.length, 0);
  assert.match(over.calls.sendMessage[0].text, /превышает 8 МБ/);
});

test('concurrent ingress serializes admissions and caps the persisted queue', async t => {
  const h = await harness(t);
  const responses = await Promise.all(Array.from({ length: 21 }, (_, i) => h.post(incoming(i + 100))));
  await h.stub.clearAlarm();
  assert.equal(responses.filter(r => r.status === 200).length, 20);
  assert.equal(responses.filter(r => r.status === 503).length, 1);
  const state = await h.stub.inspect();
  assert.equal(state.pending.length, 20);
  assert.equal(state.updates, 20);
});

test('status bypasses the queue and reports the current state only to its owner', async t => {
  const h = await harness(t);
  await h.post(incoming(401));
  await h.stub.clearAlarm();
  const status = async id => (await h.post(incoming(id, { text: '/status' }))).json();
  assert.match((await status(402)).text, /В очереди: 1/);
  assert.equal((await h.stub.inspect()).pending.length, 1);
  await h.stub.triggerAlarm();
  assert.match((await status(403)).text, /готово/);
  const state = JSON.parse(JSON.stringify(await h.stub.inspect()));
  state.latest[123].expires = 1;
  await h.stub.replaceState(state);
  await h.stub.triggerAlarm();
  assert.deepEqual((await h.stub.inspect()).latest, {});
  assert.equal(await h.stub.alarmAt(), null);
  assert.match((await status(404)).text, /пока нет/);
});

test('a late arrival in another chat bypasses a delayed send without reordering the first chat', async t => {
  const h = await harness(t, { bindings: { ALLOWED_USER_IDS: '123,456' },
    sendResponse: n => n === 1 ? json({ ok: false, parameters: { retry_after: 600 } }, 429)
      : json({ ok: true, result: {} }) });
  await h.post(incoming(410));
  await h.stub.triggerAlarm();
  await h.post(incoming(411));
  assert.ok(await h.stub.alarmAt() > Date.now() + 590000);
  const other = incoming(412);
  other.message.chat.id = other.message.from.id = 456;
  await h.post(other);
  assert.ok(await h.stub.alarmAt() < Date.now() + 5000);
  await h.stub.triggerAlarm();
  assert.deepEqual(h.calls.sendMessage.map(m => m.chat_id), [123, 456]);
  assert.deepEqual((await h.stub.inspect()).pending.map(j => j.id), ['410', '411']);
  assert.ok(await h.stub.alarmAt() > Date.now() + 590000);
});
