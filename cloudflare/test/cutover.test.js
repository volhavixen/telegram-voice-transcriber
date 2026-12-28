import test from 'node:test';
import assert from 'node:assert/strict';
import { workerUrl, ensureStopped } from '../tools/cutover.mjs';

test('cutover accepts only an HTTPS workers.dev endpoint without embedded credentials', () => {
  assert.equal(workerUrl('https://bot.example.workers.dev'), 'https://bot.example.workers.dev/telegram');
  assert.equal(workerUrl('https://bot.example.workers.dev/telegram'), 'https://bot.example.workers.dev/telegram');
  for (const raw of ['http://bot.example.workers.dev', 'https://workers.dev.evil.test',
    'https://bot.example.workers.dev/path', 'https://user:pass@bot.example.workers.dev',
    'https://bot.example.workers.dev?secret=hidden']) {
    assert.throws(() => workerUrl(raw));
  }
});

test('cutover requires a confirmed stopped polling process', () => {
  assert.throws(() => ensureStopped(123, () => {}), /POLLING_STILL_RUNNING/);
  for (const pid of [undefined, NaN, 0, -1, 1.5]) assert.throws(() => ensureStopped(pid), /POLLING_PID_REQUIRED/);
  assert.throws(() => ensureStopped(123, () => { throw Object.assign(new Error(), { code: 'EPERM' }); }), /POLLING_STOP_UNCONFIRMED/);
  assert.doesNotThrow(() => ensureStopped(123, () => { throw Object.assign(new Error(), { code: 'ESRCH' }); }));
});
