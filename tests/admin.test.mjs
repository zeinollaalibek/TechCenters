import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { isAdmin, sessionCookie, COOKIE, STATUSES } from '../lib/admin.js';
import { _resetMemory } from '../lib/protect.js';
import { CRITERIA } from '../lib/criteria.js';
import { MEDTECH_POINTS } from '../lib/scoring.js';
import * as session from '../api/admin/session.js';
import * as list from '../api/admin/applications.js';
import * as card from '../api/admin/application.js';

const PASS = 'correct horse battery';
const ID = '7ee1a97f-c4c4-4c99-9751-b03b09306fef';
const row = {
  id: ID, public_id: '7EE1A97F', created_at: '2026-11-30T07:40:00Z', kind: 'application', direction: 'medtech', email: 'a@example.com',
  applicant_name: 'Пример Заявителя', project_name: 'Пример', status: 'Новая заявка', score: 19, segment: 'Резерв', score_breakdown: {},
  payload: Object.fromEntries(Object.keys(MEDTECH_POINTS).map((k) => [`c_${k}`, '1'])),
  files: [{ field: 'deck', path: `${ID}/0_deck.pdf`, name: 'deck.pdf', size: 100, type: 'application/pdf' }],
};
const calls = []; const hits = new Map();
let mock;
before(async () => {
  mock = http.createServer(async (rq, rs) => {
    const chunks = []; for await (const c of rq) chunks.push(c);
    const u = new URL(rq.url, 'http://m');
    calls.push({ method: rq.method, path: u.pathname, search: u.search, headers: rq.headers, body: Buffer.concat(chunks).toString() });
    const send = (code, body, h = {}) => rs.writeHead(code, { 'content-type': 'application/json', ...h }).end(JSON.stringify(body));
    if (u.pathname === '/rest/v1/rpc/rate_limit_hit') { const b = JSON.parse(Buffer.concat(chunks)); const n = (hits.get(b.p_key) || 0) + 1; hits.set(b.p_key, n); return send(200, [{ allowed: n <= b.p_limit, retry_after: 60 }]); }
    if (u.pathname === '/rest/v1/residency_applications' && rq.method === 'GET') {
      if (u.searchParams.get('id')) return send(200, u.searchParams.get('id') === 'eq.' + ID ? [row] : []);
      return send(200, [{ ...row, payload: undefined }], { 'content-range': '0-0/1' });
    }
    if (u.pathname === '/rest/v1/residency_applications' && rq.method === 'PATCH') return send(200, [{ ...row, status: JSON.parse(Buffer.concat(chunks)).status }]);
    if (u.pathname.startsWith('/storage/v1/object/sign/residency-files/')) return send(200, { signedURL: '/object/sign/residency-files/' + u.pathname.split('/residency-files/')[1] + '?token=tok' });
    send(404, {});
  });
  await new Promise((r) => mock.listen(0, r));
  process.env.SUPABASE_URL = `http://127.0.0.1:${mock.address().port}`;
  process.env.SUPABASE_SERVICE_KEY = 'sb_secret_test';
  process.env.ADMIN_PASSWORD = PASS;
});
after(() => { mock.close(); for (const k of ['SUPABASE_URL', 'SUPABASE_SERVICE_KEY', 'ADMIN_PASSWORD']) delete process.env[k]; });
beforeEach(() => { _resetMemory(); calls.length = 0; hits.clear(); });

const req = (url, init = {}) => new Request('https://admin.test' + url, { ...init, headers: { 'x-forwarded-for': '192.0.2.1', ...(init.headers || {}) } });
const cookieOf = (res) => res.headers.get('set-cookie').split(';')[0];
async function login() {
  const res = await session.POST(req('/api/admin/session', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: PASS }) }));
  assert.equal(res.status, 200);
  return cookieOf(res);
}

test('everything is closed without a session', async () => {
  assert.equal((await list.GET(req('/api/admin/applications'))).status, 401);
  assert.equal((await card.GET(req('/api/admin/application?id=' + ID))).status, 401);
  assert.equal((await card.PATCH(req('/api/admin/application?id=' + ID, { method: 'PATCH', body: JSON.stringify({ status: 'Отказ' }) }))).status, 401);
  assert.equal(calls.filter((c) => c.path.includes('residency_applications')).length, 0, 'no data was read');
});

test('wrong password is refused; right one sets an HttpOnly, SameSite=Strict, Secure cookie', async () => {
  const bad = await session.POST(req('/api/admin/session', { method: 'POST', body: JSON.stringify({ password: 'nope' }) }));
  assert.equal(bad.status, 401); assert.equal(bad.headers.get('set-cookie'), null);
  const ok = await session.POST(req('/api/admin/session', { method: 'POST', body: JSON.stringify({ password: PASS }) }));
  const c = ok.headers.get('set-cookie');
  assert.match(c, /HttpOnly/); assert.match(c, /SameSite=Strict/); assert.match(c, /Secure/); assert.match(c, /Max-Age=28800/);
});

test('tampered, expired and foreign cookies do not pass', async () => {
  const good = await login();
  assert.equal(isAdmin(req('/', { headers: { cookie: good } })), true);
  const [name, val] = good.split('=');
  const [exp, sig] = val.split('.');
  assert.equal(isAdmin(req('/', { headers: { cookie: `${name}=${Number(exp) + 999999}.${sig}` } })), false, 'extended expiry');
  assert.equal(isAdmin(req('/', { headers: { cookie: `${name}=${exp}.x${sig.slice(1)}` } })), false, 'forged signature');
  const old = sessionCookie(Date.now() - 9 * 3600_000).split(';')[0];
  assert.equal(isAdmin(req('/', { headers: { cookie: old } })), false, 'expired');
  process.env.ADMIN_PASSWORD = 'another password 123';
  assert.equal(isAdmin(req('/', { headers: { cookie: good } })), false, 'password change ends sessions');
  process.env.ADMIN_PASSWORD = PASS;
  assert.equal(isAdmin(req('/', { headers: { cookie: COOKIE + '=garbage' } })), false);
});

test('login is rate limited and refuses other sites', async () => {
  for (let i = 0; i < 10; i++) await session.POST(req('/api/admin/session', { method: 'POST', body: '{"password":"x"}' }));
  assert.equal((await session.POST(req('/api/admin/session', { method: 'POST', body: JSON.stringify({ password: PASS }) }))).status, 429);
  assert.equal((await session.POST(req('/api/admin/session', { method: 'POST', headers: { origin: 'https://evil.example' }, body: '{}' }))).status, 403);
});

test('short or missing ADMIN_PASSWORD keeps the admin closed', async () => {
  process.env.ADMIN_PASSWORD = 'short';
  const res = await session.POST(req('/api/admin/session', { method: 'POST', body: JSON.stringify({ password: 'short' }) }));
  assert.equal(res.status, 503);
  process.env.ADMIN_PASSWORD = PASS;
});

test('list: filters reach PostgREST only from the allowed set, search is sanitised', async () => {
  const c = await login();
  const res = await list.GET(req('/api/admin/applications?direction=medtech&segment=Резерв&status=Защита&kind=application&q=7ee1*),or(&direction_evil=1', { headers: { cookie: c } }));
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.total, 1); assert.equal(body.rows[0].files, 1, 'only a count of files in the list');
  const q = new URLSearchParams(calls.find((x) => x.path === '/rest/v1/residency_applications').search);
  assert.equal(q.get('direction'), 'eq.medtech'); assert.equal(q.get('segment'), 'eq.Резерв'); assert.equal(q.get('status'), 'eq.Защита');
  assert.equal(q.get('or'), '(public_id.ilike.*7ee1or*,project_name.ilike.*7ee1or*,applicant_name.ilike.*7ee1or*,email.ilike.*7ee1or*)');
  const bad = await list.GET(req('/api/admin/applications?direction=evil', { headers: { cookie: c } }));
  assert.equal(new URLSearchParams(calls.at(-1).search).get('direction'), null);
  assert.equal(bad.status, 200);
});

test('card: score, diagnostics by criterion and 10-minute signed file links, only for the Office', async () => {
  const c = await login();
  const res = await card.GET(req('/api/admin/application?id=' + ID, { headers: { cookie: c } }));
  const b = await res.json();
  assert.equal(res.status, 200);
  assert.equal(b.score, 19); assert.equal(b.segment, 'Резерв');
  assert.equal(b.diagnostics.criteria.length, 12); assert.equal(b.diagnostics.max, 31);
  assert.equal(b.diagnostics.criteria.reduce((a, x) => a + x.points, 0), 19);
  assert.equal(b.diagnostics.criteria[0].answer, CRITERIA[0][3][1]);
  assert.match(b.files[0].view, /\/storage\/v1\/object\/sign\/residency-files\/.+token=tok$/);
  assert.match(b.files[0].download, /&download=deck\.pdf$/);
  assert.equal(JSON.parse(calls.find((x) => x.path.includes('/object/sign/')).body).expiresIn, 600);
  assert.equal((await card.GET(req('/api/admin/application?id=00000000-0000-0000-0000-000000000000', { headers: { cookie: c } }))).status, 404);
  assert.equal((await card.GET(req('/api/admin/application?id=1;drop', { headers: { cookie: c } }))).status, 400);
});

test('status: only the seven Office statuses, only for applications, only from this site', async () => {
  const c = await login();
  const patch = (status, h = {}) => card.PATCH(req('/api/admin/application?id=' + ID, { method: 'PATCH', headers: { cookie: c, ...h }, body: JSON.stringify({ status }) }));
  assert.deepEqual(STATUSES, ['Новая заявка', 'На доработке', 'На диагностике', 'Защита', 'Одобрена', 'Резерв', 'Отказ']);
  assert.equal((await patch('Взлом')).status, 400);
  assert.equal((await patch('Одобрена', { origin: 'https://evil.example' })).status, 403);
  const ok = await patch('На диагностике');
  assert.equal(ok.status, 200); assert.deepEqual(await ok.json(), { id: ID, status: 'На диагностике' });
  const call = calls.find((x) => x.method === 'PATCH');
  assert.match(call.search, /kind=eq\.application/);
  assert.deepEqual(JSON.parse(call.body), { status: 'На диагностике' });
});

test('generated criteria match the landing form and the scoring table', () => {
  for (const [key, , , options] of CRITERIA) assert.equal(options.length, MEDTECH_POINTS[key].length, key);
  const src = readFileSync(new URL('../src/index.src.html', import.meta.url), 'utf8');
  for (const [, title] of CRITERIA) assert.ok(src.includes(`'${title}'`), title);
});

test('admin page ships no data and no scores; landing never mentions score internals', () => {
  const admin = readFileSync(new URL('../public/admin/index.html', import.meta.url), 'utf8');
  assert.ok(!/sb_secret|SUPABASE_SERVICE_KEY|eyJhbGci/.test(admin), "no keys in the admin page");
  const landing = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  assert.ok(!/score_breakdown|MEDTECH_CONSIDER|Рассматриваем/.test(landing));
});
