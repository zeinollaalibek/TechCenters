import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { sniff, validateFileMeta } from '../lib/files.js';
import { MEDTECH_POINTS } from '../lib/scoring.js';
import { _resetMemory } from '../lib/protect.js';
import { POST as upload } from '../api/upload.js';
import { POST as apply } from '../api/apply.js';
import { whenIdle } from '../lib/review.js';

const PDF = Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.alloc(100)]);
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(50)]);

// Имитация Supabase: Storage (sign, range get, move), REST insert и счётчик частоты.
const objects = new Map(); const patches = []; const rows = []; const moves = [];
let mock;
before(async () => {
  mock = http.createServer(async (rq, rs) => {
    const chunks = []; for await (const c of rq) chunks.push(c);
    const url = new URL(rq.url, 'http://m');
    const p = decodeURIComponent(url.pathname);
    const send = (code, body, h = {}) => rs.writeHead(code, { 'content-type': 'application/json', ...h }).end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
    if (rq.headers.apikey !== 'sb_secret_test') return send(401, { message: 'bad key' });
    if (p === '/rest/v1/rpc/rate_limit_hit') return send(200, [{ allowed: true, retry_after: 1 }]);
    if (p === '/rest/v1/residency_applications' && rq.method === 'PATCH') { patches.push({ q: url.search, body: JSON.parse(Buffer.concat(chunks)) }); return send(204, ''); }
    if (p === '/rest/v1/residency_applications') { rows.push(JSON.parse(Buffer.concat(chunks))); return send(201, ''); }
    if (p.startsWith('/storage/v1/object/upload/sign/residency-files/')) return send(200, { url: '/object/upload/sign/residency-files/' + p.split('/residency-files/')[1] + '?token=t' });
    if (p === '/storage/v1/object/move') { const b = JSON.parse(Buffer.concat(chunks)); moves.push(b); objects.set(b.destinationKey, objects.get(b.sourceKey)); objects.delete(b.sourceKey); return send(200, { message: 'ok' }); }
    if (p.startsWith('/storage/v1/object/residency-files/') && rq.method === 'GET') {
      const key = p.split('/residency-files/')[1]; const obj = objects.get(key);
      if (!obj) return send(400, { error: 'not_found' });
      const [, a, b] = /bytes=(\d+)-(\d+)/.exec(rq.headers.range || '') || [];
      if (a === undefined) return send(200, obj, { 'content-type': 'application/octet-stream' });
      return send(206, obj.subarray(+a, +b + 1), { 'content-type': 'application/octet-stream', 'content-range': `bytes ${a}-${Math.min(+b, obj.length - 1)}/${obj.length}` });
    }
    send(404, { error: 'unexpected ' + p });
  });
  await new Promise((r) => mock.listen(0, r));
  process.env.SUPABASE_URL = `http://127.0.0.1:${mock.address().port}/`;
  process.env.SUPABASE_SERVICE_KEY = 'sb_secret_test';
});
after(() => { mock.close(); delete process.env.SUPABASE_URL; delete process.env.SUPABASE_SERVICE_KEY; });
beforeEach(async () => { await whenIdle(); _resetMemory(); objects.clear(); rows.length = 0; moves.length = 0; patches.length = 0; });

const postJson = (fn, url, body) => fn(new Request('http://x' + url, { method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': '1.2.3.4' }, body: JSON.stringify(body) }));
const allBest = Object.fromEntries(Object.keys(MEDTECH_POINTS).map((k) => [`c_${k}`, '0']));
const med = {
  direction: 'medtech', applicant_type: 'team', full_name: 'Тест Тестов', email: 'a@b.kz', phone: '+7 700 000 00 00', country: 'Казахстан',
  project_name: 'Диагност', description: 'x'.repeat(80), ict: 'ML-модель и облачный сервис', request: 'Пилот в клинике', team_size: '4',
  consent_program: ['yes'], consent_pd: ['yes'], consent_true: ['yes'], ...allBest,
};
const deckMeta = { field: 'deck', name: 'Питч дек.pdf', size: PDF.length, type: 'application/pdf' };

// Полный путь: получить ссылку, «загрузить» файл, отправить заявку.
async function submitWith(bytes, meta = deckMeta, data = med) {
  const up = await postJson(upload, '/api/upload', { direction: data.direction, files: [meta] });
  assert.equal(up.status, 200);
  const { upload_id, uploads } = await up.json();
  objects.set(uploads[0].path, bytes);
  return { upload_id, uploads, res: await postJson(apply, '/api/apply', { kind: 'application', data, upload_id, files: [{ ...meta, path: uploads[0].path }] }) };
}

test('sniff recognises PDF, PNG, JPEG, WEBP and rejects the rest', () => {
  assert.equal(sniff(PDF), 'application/pdf');
  assert.equal(sniff(PNG), 'image/png');
  assert.equal(sniff(Buffer.from([0xff, 0xd8, 0xff, 0xe0])), 'image/jpeg');
  assert.equal(sniff(Buffer.from('RIFF\0\0\0\0WEBPVP8 ')), 'image/webp');
  assert.equal(sniff(Buffer.from('MZ\x90\0')), null);
});

test('file metadata rules: deck required for MedTech, sizes, types, screenshots only for GameDev', () => {
  assert.deepEqual(validateFileMeta('medtech', [deckMeta]), {});
  assert.ok(validateFileMeta('medtech', []).deck);
  assert.ok(validateFileMeta('medtech', [{ ...deckMeta, size: 10 * 1024 * 1024 + 1 }]).deck);
  assert.ok(validateFileMeta('medtech', [{ ...deckMeta, type: 'application/x-msdownload' }]).deck);
  assert.ok(validateFileMeta('medtech', [deckMeta, { field: 'shots', name: 'a.png', size: 10, type: 'image/png' }]).shots);
  const six = Array.from({ length: 6 }, (_, i) => ({ field: 'shots', name: i + '.png', size: 10, type: 'image/png' }));
  assert.ok(validateFileMeta('gamedev', six).shots);
  assert.ok(validateFileMeta('gamedev', [{ field: 'virus', name: 'x', size: 1, type: 'x' }]).files);
});

test('/api/upload returns signed Storage URLs under pending/<upload_id>/', async () => {
  const res = await postJson(upload, '/api/upload', { direction: 'medtech', files: [deckMeta] });
  const body = await res.json();
  assert.match(body.upload_id, /^[0-9a-f-]{36}$/);
  assert.match(body.uploads[0].path, new RegExp(`^pending/${body.upload_id}/0_\\w+\\.pdf$`));
  assert.ok(body.uploads[0].url.startsWith(process.env.SUPABASE_URL.replace(/\/$/, '') + '/storage/v1/object/upload/sign/residency-files/pending/'));
  assert.ok(!JSON.stringify(body).includes('sb_secret'), 'key never leaves the server');
  assert.equal((await postJson(upload, '/api/upload', { direction: 'medtech', files: [] })).status, 422);
  assert.equal((await postJson(upload, '/api/upload', { direction: 'hardware', files: [deckMeta] })).status, 400);
});

test('application with a real PDF is stored, file moved into the application folder, score stays server-side', async () => {
  const { res } = await submitWith(PDF);
  const body = await res.json();
  assert.equal(res.status, 200, JSON.stringify(body));
  assert.deepEqual(Object.keys(body).sort(), ['id', 'ok']);
  assert.equal(rows.length, 1);
  const row = rows[0];
  assert.equal(row.score, 31); assert.equal(row.segment, 'Рассматриваем');
  assert.equal(row.files.length, 1);
  assert.equal(row.files[0].path, `${row.id}/0_${'Питч дек.pdf'.replace(/[^\w.\-]+/g, '_')}`);
  assert.equal(row.files[0].size, PDF.length); assert.equal(row.files[0].type, 'application/pdf');
  assert.ok(objects.has(row.files[0].path)); assert.equal(moves.length, 1);
  assert.deepEqual(row.payload._ai, { status: 'pending' }, 'stored as pending, review comes next');
  await whenIdle();
  assert.equal(patches.length, 1, 'review written back to the same application');
  assert.match(patches[0].q, new RegExp('id=eq.' + row.id));
  assert.equal(patches[0].body.payload._ai.status, 'skipped');
});

test('an applicant cannot plant their own AI conclusion', async () => {
  const { res } = await submitWith(PDF, deckMeta, { ...med, _ai: { status: 'ready', result: { verdict: 'admit' } } });
  assert.equal(res.status, 200);
  assert.deepEqual(rows[0].payload._ai, { status: 'pending' });
  await whenIdle();
});

test('file declared as PDF but with other content is rejected', async () => {
  const { res } = await submitWith(Buffer.from('MZ fake exe pretending to be a pdf'));
  assert.equal(res.status, 422);
  assert.ok((await res.json()).fields.deck);
  assert.equal(rows.length, 0);
});

test('file larger than allowed in Storage is rejected even if the browser lied about size', async () => {
  const { res } = await submitWith(Buffer.concat([PDF, Buffer.alloc(10 * 1024 * 1024)]));
  assert.equal(res.status, 422);
  assert.equal(rows.length, 0);
});

test('file that was never uploaded, or from another upload, is rejected', async () => {
  const up = await (await postJson(upload, '/api/upload', { direction: 'medtech', files: [deckMeta] })).json();
  const missing = await postJson(apply, '/api/apply', { kind: 'application', data: med, upload_id: up.upload_id, files: [{ ...deckMeta, path: up.uploads[0].path }] });
  assert.equal(missing.status, 422);
  objects.set('pending/11111111-1111-1111-1111-111111111111/0_x.pdf', PDF);
  const foreign = await postJson(apply, '/api/apply', { kind: 'application', data: med, upload_id: up.upload_id, files: [{ ...deckMeta, path: 'pending/11111111-1111-1111-1111-111111111111/0_x.pdf' }] });
  assert.equal(foreign.status, 422);
  const traversal = await postJson(apply, '/api/apply', { kind: 'application', data: med, upload_id: up.upload_id, files: [{ ...deckMeta, path: `pending/${up.upload_id}/../../other.pdf` }] });
  assert.equal(traversal.status, 422);
  assert.equal(rows.length, 0);
});

test('GameDev screenshots: PNG accepted', async () => {
  const gd = { ...med, direction: 'gamedev', role: 'code', experience: '1-3', genre: 'RPG', stage: 'prototype', platforms: ['pc'], released: [] };
  const { res } = await submitWith(PNG, { field: 'shots', name: 'shot.png', size: PNG.length, type: 'image/png' }, gd);
  assert.equal(res.status, 200);
  assert.equal(rows[0].files[0].type, 'image/png'); assert.equal(rows[0].score, null);
});

test('Office is notified about a new application: link to the card, no score, mail failure does not fail the applicant', async () => {
  const mails = [];
  const resend = http.createServer(async (rq, rs) => {
    const chunks = []; for await (const c of rq) chunks.push(c);
    mails.push({ auth: rq.headers.authorization, body: JSON.parse(Buffer.concat(chunks)) });
    rs.writeHead(mails.length === 1 ? 200 : 500, { 'content-type': 'application/json' }).end('{}');
  });
  await new Promise((r) => resend.listen(0, r));
  Object.assign(process.env, { RESEND_API_URL: `http://127.0.0.1:${resend.address().port}`, RESEND_API_KEY: 're_test', NOTIFY_TO: 'office@example.com', NOTIFY_FROM: 'Регистратура <noreply@example.com>' });
  const orig = console.error; console.error = () => {};
  try {
    const { res } = await submitWith(PDF);
    assert.equal(res.status, 200);
    await whenIdle();
    const m = mails[0];
    assert.equal(m.auth, 'Bearer re_test');
    assert.deepEqual(m.body.to, ['office@example.com']);
    assert.match(m.body.subject, /^Новая заявка [0-9A-F]{8}: Диагност \(MedTech\)$/);
    assert.match(m.body.text, new RegExp(`/admin\\?id=${rows[0].id}`));
    assert.ok(!/\/31|Рассматриваем|Резерв|балл/i.test(m.body.subject + m.body.text), 'no score in the email');
    assert.ok(!m.body.text.includes('—'), 'no long dashes');
    const second = await submitWith(PDF);
    await whenIdle();
    assert.equal(second.res.status, 200, 'mail provider down, application still accepted');
  } finally {
    console.error = orig; resend.close();
    for (const k of ['RESEND_API_URL', 'RESEND_API_KEY', 'NOTIFY_TO', 'NOTIFY_FROM']) delete process.env[k];
  }
});
