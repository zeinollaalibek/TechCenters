import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { server, realIp } from '../scripts/server.mjs';

let base;
before(async () => { await new Promise((r) => server.listen(0, '127.0.0.1', r)); base = `http://127.0.0.1:${server.address().port}`; });
after(() => server.close());

// Сырой запрос без нормализации пути, как его прислал бы злоумышленник.
const raw = (path, opts = {}) => new Promise((resolve) => {
  const r = http.request(base + '/', { method: opts.method || 'GET', path, headers: opts.headers }, (res) => { const c = []; res.on('data', (d) => c.push(d)); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(c).toString() })); });
  if (opts.body) r.write(opts.body);
  r.end();
});

test('client IP: Cloudflare header wins, a spoofed leading X-Forwarded-For is ignored', () => {
  assert.equal(realIp({ 'cf-connecting-ip': '203.0.113.5', 'x-forwarded-for': '1.1.1.1, 203.0.113.5' }), '203.0.113.5');
  assert.equal(realIp({ 'x-forwarded-for': '6.6.6.6, 198.51.100.7' }), '198.51.100.7');
  assert.equal(realIp({}, '127.0.0.1'), '127.0.0.1');
});

test('landing and admin are served; admin carries noindex, no-frame and no-store', async () => {
  const home = await raw('/');
  assert.equal(home.status, 200); assert.match(home.headers['content-type'], /text\/html/); assert.equal(home.headers['x-content-type-options'], 'nosniff');
  const admin = await raw('/admin');
  assert.equal(admin.status, 200);
  assert.equal(admin.headers['x-robots-tag'], 'noindex, nofollow'); assert.equal(admin.headers['x-frame-options'], 'DENY'); assert.equal(admin.headers['cache-control'], 'no-store');
  assert.equal((await raw('/healthz')).body, 'ok');
});

test('no way out of public/', async () => {
  for (const p of ['/../package.json', '/%2e%2e/package.json', '/..%2fpackage.json', '/admin/../../.env.example', '/%2e%2e%2flib%2fadmin.js']) {
    const r = await raw(p);
    assert.ok([403, 404].includes(r.status), p + ' -> ' + r.status);
    assert.ok(!r.body.includes('ADMIN_PASSWORD'), p);
  }
});

test('api routing: unknown is 404, wrong method is 405, odd paths are refused', async () => {
  assert.equal((await raw('/api/nope')).status, 404);
  assert.equal((await raw('/api/chat')).status, 405);
  assert.equal((await raw('/api/../scripts/server')).status, 404);
  assert.equal((await raw('/api/admin/session')).status, 200);
  assert.equal((await raw('/', { method: 'POST' })).status, 405);
});

test('oversized bodies are cut before any handler runs', async () => {
  const r = await raw('/api/apply', { method: 'POST', headers: { 'content-type': 'application/json' }, body: 'x'.repeat(1024 * 1024 + 10) });
  assert.equal(r.status, 413);
});

test('admin login cookie passes through the server with its attributes', async () => {
  process.env.ADMIN_PASSWORD = 'server test password';
  try {
    const r = await raw('/api/admin/session', { method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-proto': 'https' }, body: JSON.stringify({ password: 'server test password' }) });
    assert.equal(r.status, 200);
    assert.match(r.headers['set-cookie'][0], /HttpOnly.*SameSite=Strict.*Secure/);
    assert.equal(r.headers['cache-control'], 'no-store');
  } finally { delete process.env.ADMIN_PASSWORD; }
});
