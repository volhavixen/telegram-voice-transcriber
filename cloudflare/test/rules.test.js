import test from 'node:test';
import assert from 'node:assert/strict';
import { LIMITS, allowedUsers, accessReady, authorized, parseUpdate, blankState, admit,
  splitText, readBounded, JobError } from '../src/rules.js';

const NOW = Date.parse('2026-12-25T23:59:59Z');
const users = allowedUsers('123,456');
const update = (id, media = { voice: { file_id: 'file_1', duration: 1, file_size: 1 } }) => ({
  update_id: id, message: { message_id: id + 10, chat: { id: 123, type: 'private' },
    from: { id: 123 }, ...media },
});

test('secret and sender gates fail closed', () => {
  assert.deepEqual([...allowedUsers(' 123,456,123 ')], ['123', '456']);
  for (const raw of ['', '123,', '0', '-1', 'abc', '123, abc']) assert.equal(allowedUsers(raw).size, 0);
  const secret = 's'.repeat(32);
  assert.equal(authorized(new Request('https://x', { headers: { 'X-Telegram-Bot-Api-Secret-Token': secret } }), secret), true);
  for (const got of ['', secret.slice(1), 't' + secret.slice(1)]) {
    assert.equal(authorized(new Request('https://x', { headers: { 'X-Telegram-Bot-Api-Secret-Token': got } }), secret), false);
  }
  const bad = [
    { ...update(1), update_id: -1 },
    update(1, { voice: { file_id: 'f', duration: 1 }, from: { id: 456 } }),
    update(1, { voice: { file_id: 'f', duration: 1 }, chat: { id: 123, type: 'group' } }),
    update(1, { voice: { file_id: 'f', duration: 1 }, chat: { id: 456, type: 'private' } }),
    update(1, { voice: { file_id: 'f', duration: 1 }, message_id: 0 }),
    update(1, { voice: { file_id: 'f', duration: 1 }, from: { id: 123.5 } }),
    update(1, { voice: { file_id: '', duration: 1 } }),
  ];
  for (const item of bad) assert.equal(parseUpdate(item, users), null);
});

test('media admission enforces 10 minute and 8 MiB boundaries', () => {
  assert.equal(LIMITS.audioSeconds, 600);
  assert.equal(LIMITS.audioBytes, 8 * 1024 * 1024);
  assert.deepEqual(parseUpdate(update(1, { voice: { file_id: 'f', duration: 600, file_size: LIMITS.audioBytes } }), users),
    { id: '1', chat: 123, message: 11, kind: 'audio', file: 'f', seconds: 600 });
  for (const duration of [0, -1, 600.001, NaN, undefined]) {
    assert.equal(parseUpdate(update(1, { voice: { file_id: 'f', duration } }), users).kind, 'text');
  }
  for (const file_size of [0, -1, LIMITS.audioBytes + 1, 1.5]) {
    assert.equal(parseUpdate(update(1, { audio: { file_id: 'f', duration: 1, file_size } }), users).kind, 'text');
  }
  assert.equal(parseUpdate(update(1, { document: { file_id: 'f', duration: 1 } }), users).kind, 'text');
  assert.equal(parseUpdate(update(1, { text: '/status' }), users).kind, 'status');
  assert.equal(parseUpdate(update(1, { text: '/start' }), users).kind, 'text');
});

test('explicit public access accepts different private senders and shares the daily quota', () => {
  assert.equal(accessReady('public', ''), true);
  assert.equal(accessReady('private', ''), false);
  assert.equal(accessReady('private', '123'), true);
  for (const mode of [undefined, '', 'PUBLIC', 'unknown']) {
    assert.equal(accessReady(mode, '123'), false);
    if (mode !== undefined) assert.equal(parseUpdate(update(1), users, mode), null);
  }
  const second = update(2, { voice: { file_id: 'other', duration: 1 },
    chat: { id: 789, type: 'private' }, from: { id: 789 } });
  const empty = allowedUsers('');
  assert.equal(parseUpdate(second, users, 'private'), null);
  const jobs = [parseUpdate(update(1), empty, 'public'), parseUpdate(second, empty, 'public')];
  assert.ok(jobs.every(job => job?.kind === 'audio'), 'Public mode accepts both valid private senders');
  assert.deepEqual(jobs.map(x => x.chat), [123, 789]);
  const s = blankState(NOW);
  s.seconds = LIMITS.dailyAudioSeconds - 1;
  assert.equal(admit(s, jobs[0], NOW).kind, 'audio');
  assert.equal(admit(s, jobs[1], NOW).kind, 'text');
  assert.equal(s.seconds, LIMITS.dailyAudioSeconds);
  assert.equal(s.jobs, 1);
  for (const media of [
    { chat: { id: 789, type: 'group' }, from: { id: 789 } },
    { chat: { id: 789, type: 'private' }, from: { id: 123 } },
    { chat: { id: -1, type: 'private' }, from: { id: -1 } },
    { chat: { id: 1.5, type: 'private' }, from: { id: 1.5 } },
  ]) assert.equal(parseUpdate(update(3, { ...media, voice: { file_id: 'f', duration: 1 } }), empty, 'public'), null);
});

test('admission deduplicates, reserves quotas, rolls over UTC and caps queue', () => {
  assert.equal(LIMITS.dailyAudioSeconds, 7200);
  assert.equal(LIMITS.dailyAudioJobs, 100);
  assert.equal(LIMITS.dailyUpdates, 250);
  assert.equal(LIMITS.queue, 20);
  const s = blankState(NOW);
  const audio = (id, seconds = 600) => ({ id: String(id), chat: 123, message: id, kind: 'audio', file: `f${id}`, seconds });
  assert.deepEqual(admit(s, audio(1), NOW), { status: 'accepted', kind: 'audio' });
  assert.deepEqual(admit(s, audio(1), NOW + 1), { status: 'duplicate' });
  assert.equal(s.updates, 1);
  assert.equal(s.jobs, 1);
  assert.equal(s.seconds, 600);
  assert.equal(s.pending.length, 1);
  for (let id = 2; id <= LIMITS.queue; id++) assert.equal(admit(s, audio(id), NOW).status, 'accepted');
  assert.equal(admit(s, audio(21), NOW).status, 'busy');
  assert.equal(s.updates, LIMITS.queue);
  s.pending = [];
  s.seconds = LIMITS.dailyAudioSeconds;
  assert.equal(admit(s, audio(21), NOW).status, 'accepted');
  assert.equal(s.pending[0].kind, 'text');
  assert.equal(s.jobs, 12);
  assert.equal(s.seconds, LIMITS.dailyAudioSeconds);
  s.pending = [];
  s.updates = LIMITS.dailyUpdates;
  assert.equal(admit(s, audio(22), NOW).status, 'throttled');
  assert.equal(admit(s, audio(23), NOW + 1000).status, 'accepted');
  assert.equal(s.day, '2026-12-26');
  assert.equal(s.updates, 1);
  assert.equal(s.jobs, 1);
  assert.equal(s.seconds, 600);
  assert.equal(admit(s, audio(1), NOW + 1000).status, 'duplicate');
});

test('status reflects pending queue and audio quota; jobs/day remains bounded', () => {
  const s = blankState(NOW);
  s.jobs = LIMITS.dailyAudioJobs;
  s.latest['123'] = { text: 'готово', expires: NOW + 1000 };
  const result = admit(s, { id: '1', chat: 123, message: 1, kind: 'status' }, NOW);
  assert.equal(result.status, 'accepted');
  assert.match(result.text, /Последнее задание: готово/);
  assert.equal(admit(s, { id: '2', chat: 123, message: 2, kind: 'audio', file: 'f', seconds: 1 }, NOW).status, 'accepted');
  assert.equal(s.pending[0].kind, 'text');
  assert.equal(s.jobs, LIMITS.dailyAudioJobs);
});

test('text splitting stays bounded and preserves UTF-16 surrogate pairs', () => {
  const value = 'a'.repeat(3499) + '😀' + 'b'.repeat(4000);
  const parts = splitText(value);
  assert.equal(parts.join(''), value);
  assert.ok(parts.every(part => part.length <= 3500));
  assert.equal(parts[0].length, 3499);
  assert.equal(parts[1][0], '😀'[0]);
  assert.deepEqual(splitText('  '), []);
});

test('bounded streaming rejects misleading or absent Content-Length', async () => {
  const bytes = new Uint8Array([1, 2, 3]);
  assert.deepEqual(await readBounded(new Response(bytes), 3), bytes);
  await assert.rejects(readBounded(new Response(bytes, { headers: { 'Content-Length': '4' } }), 3),
    e => e instanceof JobError && e.code === 'size');
  await assert.rejects(readBounded(new Response(bytes), 2), e => e instanceof JobError && e.code === 'size');
});
