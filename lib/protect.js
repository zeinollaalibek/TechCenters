// Защита API: ограничение частоты по IP и лимит размера тела запроса.
// Счётчики хранятся в Supabase (функция rate_limit_hit), если заданы SUPABASE_URL и SUPABASE_SERVICE_KEY.
// Без них, а также если Supabase недоступен, считаем в памяти процесса: годится для локального запуска и тестов,
// но на Vercel каждый экземпляр функции считает отдельно.
import { createHash } from 'node:crypto';

export const LIMITS = {
  chat: { limit: 20, window: 10 * 60 },
  apply: { limit: 5, window: 60 * 60 },
};

export function clientIp(request) {
  const h = request.headers;
  const fwd = h.get('x-forwarded-for');
  if (fwd) return fwd.split(',')[0].trim();
  return h.get('x-real-ip') || 'unknown';
}

// IP в базе не храним: только хеш вместе с названием счётчика.
const keyFor = (bucket, ip) => bucket + ':' + createHash('sha256').update(ip).digest('hex').slice(0, 32);

const memory = new Map();
export function _resetMemory() { memory.clear(); }

function memoryHit(key, limit, windowSec, now) {
  const start = Math.floor(now / 1000 / windowSec) * windowSec;
  const slot = key + '@' + start;
  const hits = (memory.get(slot) || 0) + 1;
  memory.set(slot, hits);
  if (memory.size > 10_000) for (const k of memory.keys()) { if (Number(k.split('@').pop()) < start) memory.delete(k); }
  return { ok: hits <= limit, retryAfter: Math.max(1, Math.ceil(start + windowSec - now / 1000)) };
}

async function supabaseHit(key, limit, windowSec) {
  const url = process.env.SUPABASE_URL.replace(/\/$/, '') + '/rest/v1/rpc/rate_limit_hit';
  const sk = process.env.SUPABASE_SERVICE_KEY;
  const res = await fetch(url, {
    method: 'POST',
    headers: { apikey: sk, authorization: `Bearer ${sk}`, 'content-type': 'application/json' },
    body: JSON.stringify({ p_key: key, p_limit: limit, p_window_seconds: windowSec }),
    signal: AbortSignal.timeout(3000),
  });
  if (!res.ok) throw new Error('rate_limit_hit ' + res.status);
  const row = [].concat(await res.json())[0];
  return { ok: !!row.allowed, retryAfter: Math.max(1, Number(row.retry_after) || 1) };
}

export async function rateLimit(bucket, request, { now = Date.now() } = {}) {
  const { limit, window } = LIMITS[bucket];
  const key = keyFor(bucket, clientIp(request));
  if (process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_KEY) {
    try { return await supabaseHit(key, limit, window); }
    catch (e) { console.error('rate limit store unavailable, using memory', e.message); }
  }
  return memoryHit(key, limit, window, now);
}

export class TooLarge extends Error {}

// Читает тело не больше max байт. Проверяет и content-length, и фактический объём (на случай chunked).
export async function readBody(request, max) {
  const declared = Number(request.headers.get('content-length'));
  if (declared > max) throw new TooLarge();
  if (!request.body) return Buffer.alloc(0);
  const reader = request.body.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) { reader.cancel().catch(() => {}); throw new TooLarge(); }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

export const tooMany = (retryAfter, message) => new Response(JSON.stringify({ error: message, retry_after: retryAfter }), {
  status: 429,
  headers: { 'content-type': 'application/json; charset=utf-8', 'retry-after': String(retryAfter) },
});
