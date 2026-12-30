import { DurableObject } from 'cloudflare:workers';
import { LIMITS, MODEL, ERROR_TEXT, JobError, allowedUsers, accessReady, authorized, parseUpdate,
  blankState, admit, nextJob, pruneStatuses, readBounded, splitText } from './rules.js';

const VERSION = 'cloudflare-v1';
function ready(env) {
  return Boolean(env.BOT_TOKEN && env.WEBHOOK_SECRET?.length >= 32 &&
    accessReady(env.ACCESS_MODE, env.ALLOWED_USER_IDS) && env.BOT_STATE && env.AI);
}

export default {
  async fetch(request, env) {
    const path = new URL(request.url).pathname;
    if (request.method === 'GET' && path === '/health') {
      return Response.json({ ok: ready(env), version: VERSION, limits: LIMITS }, { status: ready(env) ? 200 : 503 });
    }
    if (request.method !== 'POST' || path !== '/telegram') return new Response('Not found', { status: 404 });
    if (!authorized(request, env.WEBHOOK_SECRET)) return new Response('Forbidden', { status: 403 });
    if (!ready(env)) return new Response('Not ready', { status: 503 });
    let update;
    try { update = JSON.parse(new TextDecoder().decode(await readBounded(request, LIMITS.updateBytes))); }
    catch { return new Response('Invalid update', { status: 400 }); }
    const job = parseUpdate(update, allowedUsers(env.ALLOWED_USER_IDS), env.ACCESS_MODE);
    if (!job) return new Response('Ignored');
    try {
      // One durable coordinator for this bot: global quota and serial inference.
      const result = await env.BOT_STATE.getByName('bot-v1').accept(job);
      if (result.kind === 'status') {
        return Response.json({ method: 'sendMessage', chat_id: job.chat, text: result.text });
      }
      if (result.status === 'busy') return new Response('Busy', { status: 503 });
      if (result.status === 'throttled') {
        // Telegram executes this reply; do not retry an exhausted update forever.
        return Response.json({ method: 'sendMessage', chat_id: job.chat,
          text: 'Сегодня получено слишком много запросов. Попробуйте после 00:00 UTC.' });
      }
      if (result.status === 'accepted' && result.kind === 'audio') {
        return Response.json({ method: 'sendMessage', chat_id: job.chat,
          text: 'Запись принята в очередь. Результат придёт сюда; /status покажет состояние.' });
      }
      return new Response('OK');
    } catch { return new Response('Temporarily unavailable', { status: 503 }); }
  },
};

async function schedule(tx, s, now) {
  const expiry = Math.min(...Object.values(s.latest).map(item => item.expires));
  const due = Math.min(nextJob(s, now).at, expiry);
  if (Number.isFinite(due)) await tx.setAlarm(Math.max(now + 1000, due));
  else await tx.deleteAlarm();
}

export class BotState extends DurableObject {
  async edit(fn) {
    return this.ctx.storage.transaction(async tx => {
      const state = await tx.get('state') ?? blankState(Date.now());
      const result = fn(state);
      await tx.put('state', state);
      return result;
    });
  }

  async accept(job) {
    return this.ctx.storage.transaction(async tx => {
      const s = await tx.get('state') ?? blankState(Date.now());
      const now = Date.now();
      const head = s.pending[0];
      const result = admit(s, job, now);
      if (result.status === 'accepted') {
        await tx.put('state', s);
        // Alarm and admission commit atomically, before acknowledging Telegram.
        // Preserve the watchdog while an external call is in progress.
        const alarm = await tx.getAlarm();
        if (alarm === null || ((!head || head.retryAt) && alarm > now + 1000)) {
          await schedule(tx, s, now);
        }
      }
      return result;
    });
  }

  async telegram(method, body) {
    // Tokens stay in secrets. Never log URLs or caught network exception messages.
    let response;
    try {
      response = await fetch(`https://api.telegram.org/bot${this.env.BOT_TOKEN}/${method}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body), signal: AbortSignal.timeout(20000),
      });
      const data = await response.json();
      if (!response.ok || !data.ok) {
        const error = new JobError('telegram');
        // An explicit 429 means Telegram rejected the send, so a delayed retry is safe.
        if (response.status === 429 && Number.isInteger(data.parameters?.retry_after) &&
            data.parameters.retry_after > 0 && data.parameters.retry_after <= 3600) {
          error.retryAfter = data.parameters.retry_after;
        }
        throw error;
      }
      return data.result;
    } catch (error) {
      if (error instanceof JobError) throw error;
      throw new JobError('telegram');
    }
  }

  async transcribe(job) {
    let bytes;
    try {
      const file = await this.telegram('getFile', { file_id: job.file });
      if (!file?.file_path || typeof file.file_path !== 'string' ||
          !/^[a-zA-Z0-9_./-]+$/.test(file.file_path) || file.file_path.includes('..')) throw new JobError('download');
      if (file.file_size > LIMITS.audioBytes) throw new JobError('size');
      const response = await fetch(`https://api.telegram.org/file/bot${this.env.BOT_TOKEN}/${file.file_path}`, {
        signal: AbortSignal.timeout(40000),
      });
      if (!response.ok) throw new JobError('download');
      bytes = await readBounded(response, LIMITS.audioBytes);
      if (!bytes.length) throw new JobError('download');
    } catch (e) { throw new JobError(e.code === 'size' ? 'size' : 'download'); }
    let text;
    try {
      // Bounded 8MB input; chunked conversion avoids a huge JS argument list.
      let binary = '';
      for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
      const result = await this.env.AI.run(MODEL, {
        audio: btoa(binary), task: 'transcribe', language: 'ru', vad_filter: true,
        condition_on_previous_text: false,
      });
      text = result?.text;
    } catch { throw new JobError('ai'); }
    if (typeof text !== 'string' || !text.trim()) throw new JobError('empty');
    if (text.length > LIMITS.transcriptChars) throw new JobError('ai');
    return splitText(text);
  }

  async alarm() {
    let job = await this.ctx.storage.transaction(async tx => {
      const now = Date.now();
      const s = await tx.get('state') ?? blankState(now);
      pruneStatuses(s, now);
      const { index, at } = nextJob(s, now);
      if (at > now) {
        await tx.put('state', s);
        await schedule(tx, s, now);
        return null;
      }
      if (index > 0) s.pending.unshift(...s.pending.splice(index, 1));
      delete s.pending[0].retryAt;
      await tx.put('state', s);
      // A durable watchdog covers runtime replacement during an external call.
      await tx.setAlarm(now + 14 * 60 * 1000);
      return s.pending[0];
    });
    if (!job) return;
    if (job.sending) {
      await this.finish(job, 'доставка не подтверждена; часть текста могла прийти. Отправьте запись повторно');
      return;
    }
    if (job.phase === 'transcribing') {
      // Do not invoke AI twice after an uncertain crash/retry.
      job = await this.prepare(job, [ERROR_TEXT.interrupted], true);
    } else if (job.phase === 'queued') {
      if (job.kind === 'audio') {
        await this.edit(s => { s.pending[0].phase = 'transcribing'; });
        let texts, failed = false;
        try { texts = await this.transcribe(job); }
        catch (e) { texts = [ERROR_TEXT[e.code] ?? ERROR_TEXT.ai]; failed = true; }
        job = await this.prepare(job, texts, failed);
      } else job = await this.prepare(job, [job.text], false);
    }
    for (let i = job.next; i < job.texts.length; i++) {
      await this.edit(s => { s.pending[0].sending = true; });
      try {
        await this.telegram('sendMessage', { chat_id: job.chat, text: job.texts[i],
          reply_parameters: { message_id: job.message, allow_sending_without_reply: true } });
      } catch (e) {
        if (e.retryAfter && (job.deliveryRetries ?? 0) < 3) {
          await this.ctx.storage.transaction(async tx => {
            const s = await tx.get('state');
            const now = Date.now();
            Object.assign(s.pending[0], { sending: false, deliveryRetries: (job.deliveryRetries ?? 0) + 1,
              retryAt: now + e.retryAfter * 1000 });
            await tx.put('state', s);
            await schedule(tx, s, now);
          });
          return;
        }
        // No blind retry on network/5xx: sendMessage may already have succeeded.
        await this.finish(job, 'доставка не подтверждена; отправьте запись повторно');
        return;
      }
      await this.edit(s => { s.pending[0].next = i + 1; s.pending[0].sending = false; });
    }
    await this.finish(job, job.failed ? 'обработка завершилась ошибкой; пояснение отправлено' : 'готово, текст отправлен');
  }

  async prepare(job, texts, failed) {
    return this.edit(s => {
      Object.assign(s.pending[0], { phase: 'delivering', texts, next: 0, failed });
      return s.pending[0];
    });
  }

  async finish(job, status) {
    await this.ctx.storage.transaction(async tx => {
      const s = await tx.get('state');
      if (s.pending[0]?.id !== job.id) throw new Error('Queue order');
      s.pending.shift(); // Remove file ID and transcript after delivery/terminal failure.
      const now = Date.now();
      pruneStatuses(s, now);
      if (job.kind === 'audio') s.latest[job.chat] = { text: status, expires: now + 86400000 };
      await tx.put('state', s);
      await schedule(tx, s, now);
    });
  }
}
