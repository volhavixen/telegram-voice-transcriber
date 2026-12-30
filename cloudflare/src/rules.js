export const LIMITS = Object.freeze({
  audioBytes: 8 * 1024 * 1024,
  audioSeconds: 600,
  dailyAudioSeconds: 7200,
  dailyAudioJobs: 100,
  dailyUpdates: 250,
  queue: 20,
  updateBytes: 64 * 1024,
  transcriptChars: 100000,
});
export const MODEL = '@cf/openai/whisper-large-v3-turbo';
export const HELP = 'Пришлите голосовое или аудио до 10 минут и 8 МБ. ' +
  'Распознавание выполняется в облаке Cloudflare, язык — русский. ' +
  'Лимит бота: 120 минут и 100 записей в сутки (UTC); общая бесплатная квота аккаунта может закончиться раньше. ' +
  '/status — очередь и результат последней обработки. Имена и числа проверяйте по записи.';

export function allowedUsers(raw) {
  const ids = String(raw ?? '').split(',').map(x => x.trim());
  if (!ids.length || ids.some(x => !/^[1-9]\d{0,15}$/.test(x))) return new Set();
  return new Set(ids);
}

export function accessReady(mode, raw) {
  return mode === 'public' || (mode === 'private' && allowedUsers(raw).size > 0);
}

export function authorized(request, secret) {
  const got = request.headers.get('X-Telegram-Bot-Api-Secret-Token') ?? '';
  if (!secret || secret.length < 32 || got.length !== secret.length) return false;
  let different = 0;
  for (let i = 0; i < got.length; i++) different |= got.charCodeAt(i) ^ secret.charCodeAt(i);
  return different === 0;
}

export function parseUpdate(update, users, mode = 'private') {
  if (mode !== 'public' && mode !== 'private') return null;
  if (!Number.isSafeInteger(update?.update_id) || update.update_id < 0) return null;
  const m = update.message;
  // Private chats only, including public mode: transcripts stay with the sender.
  if (m?.chat?.type !== 'private' || !Number.isSafeInteger(m.chat.id) ||
      !Number.isSafeInteger(m.from?.id) || m.from.id <= 0 ||
      (mode === 'private' && !users.has(String(m.from?.id))) || String(m.chat.id) !== String(m.from.id) ||
      !Number.isSafeInteger(m.message_id) || m.message_id <= 0) return null;
  const base = { id: String(update.update_id), chat: m.chat.id, message: m.message_id };
  if (typeof m.text === 'string') {
    const command = m.text.trim().split(/\s/)[0].split('@')[0];
    return { ...base, kind: command === '/status' ? 'status' : 'text', text: HELP };
  }
  const a = m.voice ?? m.audio ?? m.document;
  if (!a || typeof a.file_id !== 'string' || !a.file_id.length || a.file_id.length > 1024) return null;
  if (m.document) return { ...base, kind: 'text', text: 'Отправьте запись как аудио или голосовое, а не документ: для бесплатной версии нужна известная длительность.' };
  if (!Number.isFinite(a.duration) || a.duration <= 0 || a.duration > LIMITS.audioSeconds) {
    return { ...base, kind: 'text', text: 'Нужна запись с известной длительностью от 1 секунды до 10 минут. Разделите длинное аудио на части.' };
  }
  if (a.file_size !== undefined && (!Number.isSafeInteger(a.file_size) || a.file_size <= 0 || a.file_size > LIMITS.audioBytes)) {
    return { ...base, kind: 'text', text: 'Файл превышает лимит бесплатной версии: 8 МБ. Пришлите меньший файл.' };
  }
  return { ...base, kind: 'audio', file: a.file_id, seconds: Math.ceil(a.duration) };
}

export function blankState(now) {
  return { day: new Date(now).toISOString().slice(0, 10), updates: 0, jobs: 0, seconds: 0,
    pending: [], recent: {}, latest: {} };
}

// Drop legacy strings without timestamps as well as expired terminal outcomes.
export function pruneStatuses(s, now) {
  for (const [chat, entry] of Object.entries(s.latest)) {
    if (!(entry?.expires > now)) delete s.latest[chat];
  }
}

// Only the first outstanding job in each chat is eligible, preserving chat order.
export function nextJob(s, now) {
  const seen = new Set();
  let index = -1, at = Infinity;
  for (const [i, job] of s.pending.entries()) {
    if (seen.has(job.chat)) continue;
    seen.add(job.chat);
    const due = job.retryAt ?? 0;
    if (due < at) { index = i; at = due; }
    if (at <= now) break;
  }
  return { index, at };
}

export function admit(s, job, now) {
  pruneStatuses(s, now);
  const day = new Date(now).toISOString().slice(0, 10);
  if (s.day !== day) Object.assign(s, { day, updates: 0, jobs: 0, seconds: 0 });
  if (Object.hasOwn(s.recent, job.id)) return { status: 'duplicate' };
  if (job.kind !== 'status' && s.pending.length >= LIMITS.queue) return { status: 'busy' };
  // Retain three days of update IDs. At most 250 updates/day can be persisted.
  for (const [id, at] of Object.entries(s.recent)) if (now - at > 3 * 86400000) delete s.recent[id];
  if (s.updates >= LIMITS.dailyUpdates) return { status: 'throttled' };
  s.recent[job.id] = now;
  s.updates++;
  job = { ...job, phase: 'queued', created: now, next: 0, sending: false };
  if (job.kind === 'audio') {
    if (s.jobs >= LIMITS.dailyAudioJobs || s.seconds + job.seconds > LIMITS.dailyAudioSeconds) {
      job = { ...job, kind: 'text', text: 'Дневной лимит бесплатного бота исчерпан. Попробуйте после 00:00 UTC. Платная обработка не включается.' };
    } else {
      // Conservative reservation: failed jobs are not refunded.
      s.jobs++;
      s.seconds += job.seconds;
    }
  }
  if (job.kind === 'status') {
    const own = s.pending.filter(j => j.chat === job.chat && j.kind === 'audio');
    const active = own.at(-1);
    const label = active ? ({ queued: 'в очереди', transcribing: 'распознаётся',
      delivering: 'отправляется' })[active.phase] : s.latest[job.chat]?.text;
    return { status: 'accepted', kind: 'status',
      text: `В очереди: ${own.length}. Последнее задание: ${label ?? 'пока нет'}. Использовано ${Math.ceil(s.seconds / 60)} из 120 минут за ${s.day} (UTC).` };
  }
  s.pending.push(job);
  return { status: 'accepted', kind: job.kind };
}

export function splitText(text) {
  const chunks = [];
  let remaining = text.trim();
  while (remaining.length) {
    let end = Math.min(3500, remaining.length);
    // Never cut a UTF-16 surrogate pair (emoji).
    if (end < remaining.length && /[\uD800-\uDBFF]/.test(remaining[end - 1])) end--;
    chunks.push(remaining.slice(0, end));
    remaining = remaining.slice(end);
  }
  return chunks;
}

export class JobError extends Error {
  constructor(code) { super(code); this.code = code; }
}

export async function readBounded(response, max) {
  const length = response.headers.get('Content-Length');
  if (length && Number(length) > max) throw new JobError('size');
  if (!response.body) return new Uint8Array();
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > max) throw new JobError('size');
      chunks.push(value);
    }
  } catch (e) {
    await reader.cancel().catch(() => {});
    throw e;
  } finally { reader.releaseLock(); }
  const data = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) { data.set(c, offset); offset += c.byteLength; }
  return data;
}

export const ERROR_TEXT = {
  size: 'Файл превышает 8 МБ. Пришлите меньшую запись.',
  download: 'Не удалось скачать запись из Telegram. Отправьте её ещё раз чуть позже.',
  ai: 'Облачное распознавание сейчас недоступно или бесплатная квота исчерпана. Попробуйте позже; платная обработка не включается.',
  empty: 'Не удалось распознать речь. Попробуйте запись с более отчётливым голосом.',
  interrupted: 'Обработка прервалась при перезапуске. Отправьте запись повторно. Лимит за эту попытку не возвращается.',
};
