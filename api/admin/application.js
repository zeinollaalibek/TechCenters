// /api/admin/application?id=<uuid>: GET карточка заявки с баллом и ссылками на файлы, PATCH смена статуса.
import { isAdmin, denied, json, sameOrigin, STATUSES } from '../../lib/admin.js';
import { hasDb, sb, baseUrl, BUCKET } from '../../lib/supabase.js';
import { readBody } from '../../lib/protect.js';
import { CRITERIA, LABELS } from '../../lib/criteria.js';
import { MEDTECH_POINTS, MEDTECH_MAX, THRESHOLDS } from '../../lib/scoring.js';

const LINK_TTL = 600;
const idOf = (request) => { const id = new URL(request.url).searchParams.get('id') || ''; return /^[0-9a-f-]{36}$/.test(id) ? id : null; };

async function signedLink(path, name) {
  const res = await sb(`/storage/v1/object/sign/${BUCKET}/${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ expiresIn: LINK_TTL }) });
  const { signedURL } = await res.json();
  const view = baseUrl() + '/storage/v1' + signedURL;
  return { view, download: view + '&download=' + encodeURIComponent(name || 'file') };
}

// Ответы MedTech в виде, понятном эксперту: критерий, выбранный уровень, баллы из максимума.
function diagnostics(payload) {
  return CRITERIA.map(([key, title, hint, options]) => {
    const idx = Number.parseInt(payload[`c_${key}`], 10);
    const pts = MEDTECH_POINTS[key];
    return { key, title, hint, answer: options[idx] ?? null, points: pts[idx] ?? null, max: pts[0] };
  });
}

export async function GET(request) {
  if (!isAdmin(request)) return denied();
  if (!hasDb()) return json(503, { error: 'Хранилище заявок не подключено' });
  const id = idOf(request); if (!id) return json(400, { error: 'Нет номера заявки' });
  try {
    const rows = await (await sb(`/rest/v1/residency_applications?id=eq.${id}&select=*`)).json();
    if (!rows.length) return json(404, { error: 'Заявка не найдена' });
    const r = rows[0];
    const files = [];
    for (const f of Array.isArray(r.files) ? r.files : []) {
      try { files.push({ ...f, ...(await signedLink(f.path, f.name)) }); } catch (e) { console.error(e); files.push({ ...f, error: 'Ссылку получить не удалось' }); }
    }
    return json(200, {
      ...r, files, labels: LABELS, statuses: STATUSES, link_ttl: LINK_TTL,
      diagnostics: r.direction === 'medtech' && r.kind === 'application' ? { criteria: diagnostics(r.payload || {}), max: MEDTECH_MAX, thresholds: THRESHOLDS } : null,
    });
  } catch (e) {
    console.error(e);
    return json(502, { error: 'Хранилище не ответило' });
  }
}

export async function PATCH(request) {
  if (!isAdmin(request)) return denied();
  if (!sameOrigin(request)) return json(403, { error: 'Запрос с чужого сайта' });
  if (!hasDb()) return json(503, { error: 'Хранилище заявок не подключено' });
  const id = idOf(request); if (!id) return json(400, { error: 'Нет номера заявки' });
  let body;
  try { body = JSON.parse((await readBody(request, 4096)).toString('utf8')); } catch { return json(400, { error: 'Некорректный запрос' }); }
  if (!STATUSES.includes(body?.status)) return json(400, { error: 'Такого статуса нет' });
  try {
    const res = await sb(`/rest/v1/residency_applications?id=eq.${id}&kind=eq.application`, { method: 'PATCH', headers: { 'content-type': 'application/json', prefer: 'return=representation' }, body: JSON.stringify({ status: body.status }) });
    const rows = await res.json();
    if (!rows.length) return json(404, { error: 'Заявка не найдена' });
    return json(200, { id, status: rows[0].status });
  } catch (e) {
    console.error(e);
    return json(502, { error: 'Хранилище не ответило' });
  }
}
