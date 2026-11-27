import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { rateLimit, readBody, clientIp, TooLarge, _resetMemory, LIMITS } from '../lib/protect.js';
import { POST as apply, MAX_BODY as APPLY_MAX } from '../api/apply.js';
import { POST as chat, MAX_BODY as CHAT_MAX } from '../api/chat.js';

delete process.env.SUPABASE_URL; delete process.env.SUPABASE_SERVICE_KEY; delete process.env.DASHSCOPE_API_KEY;
beforeEach(() => _resetMemory());

const req = (url, ip, init = {}) => new Request(url, { method: 'POST', ...init, headers: { 'x-forwarded-for': ip, ...(init.headers || {}) } });
const chatReq = (ip, body = '{}') => req('http://x/api/chat', ip, { headers: { 'content-type': 'application/json' }, body });
const waitlist = (ip, extra = {}) => {
  const fd = new FormData(); fd.append('kind', 'waitlist'); fd.append('direction', 'ai'); fd.append('email', 'a@b.kz');
  for (const [k, v] of Object.entries(extra)) fd.append(k, v);
  return req('http://x/api/apply', ip, { body: fd });
};

test('limits match the spec: chat 20 per 10 min, apply 5 per hour', () => {
  assert.deepEqual(LIMITS.chat, { limit: 20, window: 600 });
  assert.deepEqual(LIMITS.apply, { limit: 5, window: 3600 });
});

test('client IP is the first x-forwarded-for entry', () => {
  assert.equal(clientIp(new Request('http://x', { headers: { 'x-forwarded-for': '1.2.3.4, 10.0.0.1' } })), '1.2.3.4');
  assert.equal(clientIp(new Request('http://x', { headers: { 'x-real-ip': '5.6.7.8' } })), '5.6.7.8');
  assert.equal(clientIp(new Request('http://x')), 'unknown');
});

test('memory limiter: blocks after the limit, per IP, resets in the next window', async () => {
  const now = Date.UTC(2026, 0, 1, 12, 0, 30);
  const r = new Request('http://x', { headers: { 'x-forwarded-for': '1.1.1.1' } });
  for (let i = 0; i < 5; i++) assert.equal((await rateLimit('apply', r, { now })).ok, true);
  const blocked = await rateLimit('apply', r, { now });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.retryAfter, 3600 - 30);
  assert.equal((await rateLimit('apply', new Request('http://x', { headers: { 'x-forwarded-for': '2.2.2.2' } }), { now })).ok, true);
  assert.equal((await rateLimit('chat', r, { now })).ok, true, 'separate bucket per endpoint');
  assert.equal((await rateLimit('apply', r, { now: now + 3600_000 })).ok, true);
});

test('/api/chat answers 429 with Retry-After on the 21st request from one IP', async () => {
  for (let i = 0; i < 20; i++) assert.notEqual((await chat(chatReq('3.3.3.3'))).status, 429);
  const res = await chat(chatReq('3.3.3.3'));
  assert.equal(res.status, 429);
  assert.ok(Number(res.headers.get('retry-after')) > 0);
  assert.match((await res.json()).error, /Попробуйте через \d+ мин/);
  assert.notEqual((await chat(chatReq('4.4.4.4'))).status, 429);
});

test('/api/apply answers 429 on the 6th request from one IP', async () => {
  for (let i = 0; i < 5; i++) assert.equal((await apply(waitlist('5.5.5.5'))).status, 200);
  assert.equal((await apply(waitlist('5.5.5.5'))).status, 429);
});

test('readBody enforces the limit by content-length and by actual size', async () => {
  await assert.rejects(readBody(new Request('http://x', { method: 'POST', headers: { 'content-length': '11' }, body: 'x'.repeat(11) }), 10), TooLarge);
  const chunked = new Request('http://x', { method: 'POST', body: new ReadableStream({ start(c) { c.enqueue(new Uint8Array(6)); c.enqueue(new Uint8Array(6)); c.close(); } }), duplex: 'half' });
  assert.equal(chunked.headers.get('content-length'), null);
  await assert.rejects(readBody(chunked, 10), TooLarge);
  assert.equal((await readBody(new Request('http://x', { method: 'POST', body: 'ok' }), 10)).toString(), 'ok');
});

test('/api/chat rejects bodies over the limit with 413', async () => {
  process.env.DASHSCOPE_API_KEY = 'sk-test';
  try {
    const big = JSON.stringify({ messages: [{ role: 'user', content: 'я'.repeat(CHAT_MAX) }] });
    assert.equal((await chat(chatReq('6.6.6.6', big))).status, 413);
  } finally { delete process.env.DASHSCOPE_API_KEY; }
});

test('/api/apply rejects bodies over the limit with 413', async () => {
  const fd = new FormData(); fd.append('kind', 'application'); fd.append('data', '{}');
  fd.append('deck', new File([new Uint8Array(APPLY_MAX + 1)], 'deck.pdf', { type: 'application/pdf' }));
  const res = await apply(req('http://x/api/apply', '7.7.7.7', { body: fd }));
  assert.equal(res.status, 413);
  assert.match((await res.json()).error, /4 МБ/);
});

test('honeypot: bot gets a normal-looking answer, nothing is stored', async () => {
  const logs = []; const orig = console.log; console.log = (...a) => logs.push(a.join(' '));
  try {
    const w = await apply(waitlist('8.8.8.8', { website: 'http://spam.example' }));
    assert.equal(w.status, 200); assert.deepEqual(await w.json(), { ok: true });
    const fd = new FormData(); fd.append('kind', 'application'); fd.append('data', JSON.stringify({ website: 'http://spam.example' }));
    const a = await apply(req('http://x/api/apply', '8.8.8.8', { body: fd }));
    assert.equal(a.status, 200);
    const body = await a.json();
    assert.equal(body.ok, true); assert.match(body.id, /^[0-9A-F]{8}$/);
  } finally { console.log = orig; }
  assert.equal(logs.filter((l) => l.includes('no db configured')).length, 0, 'nothing written');
});

test('limiter uses Supabase RPC when configured, stores only a hash of the IP', async () => {
  let seen = [];
  const mock = http.createServer(async (rq, rs) => {
    const chunks = []; for await (const c of rq) chunks.push(c);
    seen.push({ path: rq.url, auth: rq.headers.authorization, body: JSON.parse(Buffer.concat(chunks)) });
    rs.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify([{ allowed: seen.length < 2, retry_after: 120 }]));
  });
  await new Promise((r) => mock.listen(0, r));
  process.env.SUPABASE_URL = `http://127.0.0.1:${mock.address().port}`; process.env.SUPABASE_SERVICE_KEY = 'service';
  try {
    assert.equal((await chat(chatReq('9.9.9.9'))).status, 503, 'allowed, then no Qwen key');
    const res = await chat(chatReq('9.9.9.9'));
    assert.equal(res.status, 429); assert.equal(res.headers.get('retry-after'), '120');
    assert.equal(seen[0].path, '/rest/v1/rpc/rate_limit_hit');
    assert.equal(seen[0].auth, 'Bearer service');
    assert.deepEqual({ ...seen[0].body, p_key: undefined }, { p_key: undefined, p_limit: 20, p_window_seconds: 600 });
    assert.match(seen[0].body.p_key, /^chat:[0-9a-f]{32}$/);
    assert.ok(!seen[0].body.p_key.includes('9.9.9.9'));
  } finally { delete process.env.SUPABASE_URL; delete process.env.SUPABASE_SERVICE_KEY; mock.close(); }
});

test('limiter falls back to memory when Supabase is unreachable', async () => {
  process.env.SUPABASE_URL = 'http://127.0.0.1:1'; process.env.SUPABASE_SERVICE_KEY = 'service';
  const orig = console.error; console.error = () => {};
  try {
    const r = new Request('http://x', { headers: { 'x-forwarded-for': '10.0.0.9' } });
    for (let i = 0; i < 5; i++) assert.equal((await rateLimit('apply', r)).ok, true);
    assert.equal((await rateLimit('apply', r)).ok, false);
  } finally { console.error = orig; delete process.env.SUPABASE_URL; delete process.env.SUPABASE_SERVICE_KEY; }
});
