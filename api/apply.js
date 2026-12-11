// POST /api/apply — приём заявок на резидентство и подписок на запуск направлений. Тело: JSON.
// Файлы браузер заранее загружает в Storage по ссылкам из /api/upload; здесь сервер проверяет их размер и сигнатуру
// и переносит из pending/<upload_id>/ в папку заявки.
// Хранилище: Supabase (таблица residency_applications, бакет residency-files), если заданы SUPABASE_URL и SUPABASE_SERVICE_KEY.
// Без них заявка только пишется в лог функции — для черновика и локальной проверки.
import { scoreMedtech } from '../lib/scoring.js';
import { rateLimit, readBody, TooLarge, tooMany } from '../lib/protect.js';
import { hasDb, sb, BUCKET } from '../lib/supabase.js';
import { FILE_RULES, validateFileMeta, sniff } from '../lib/files.js';
import { notifyOffice } from '../lib/notify.js';
import { makeReview, saveReview, background } from '../lib/review.js';

const OPEN = ['medtech', 'gamedev'];
const SOON = ['hardware', 'ai'];
// Только JSON заявки, файлы идут мимо функции.
export const MAX_BODY = 256 * 1024;
// Поле-ловушка: скрыто от людей, боты его заполняют.
export const HONEYPOT = 'website';
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=utf-8' } });
const emailOk = (v) => typeof v === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v) && v.length <= 200;
const urlOk = (v) => !v || (typeof v === 'string' && /^https?:\/\/\S+\.\S+$/i.test(v) && v.length <= 500);
const str = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

export function validateApplication(d) {
  const e = {};
  if (!OPEN.includes(d.direction)) e.direction = 'Направление не принимает заявки';
  if (!['company', 'individual', 'team'].includes(d.applicant_type)) e.applicant_type = 'Укажите заявителя';
  if (d.applicant_type === 'company') {
    if (!str(d.company_name, 200)) e.company_name = 'Нет названия ТОО';
    if (!/^\d{12}$/.test(d.bin || '')) e.bin = 'БИН из 12 цифр';
  }
  if (!str(d.full_name, 200)) e.full_name = 'Нет ФИО';
  if (!emailOk(d.email)) e.email = 'Некорректный email';
  if (String(d.phone || '').replace(/\D/g, '').length < 10) e.phone = 'Некорректный телефон';
  if (!str(d.country, 80)) e.country = 'Нет страны';
  if (!str(d.project_name, 200)) e.project_name = 'Нет названия проекта';
  if (str(d.description, 800).length < 60) e.description = 'Слишком короткое описание';
  if (!str(d.ict, 500)) e.ict = 'Нет ИКТ-составляющей';
  if (!str(d.request, 600)) e.request = 'Нет запроса к Фонду';
  if (!urlOk(d.project_url)) e.project_url = 'Некорректная ссылка';
  if (!(Number(d.team_size) >= 1)) e.team_size = 'Нет размера команды';
  for (const c of ['consent_program', 'consent_pd', 'consent_true']) if (!Array.isArray(d[c]) || d[c][0] !== 'yes') e.consents = 'Нет обязательных подтверждений';
  if (d.direction === 'gamedev') {
    for (const k of ['role', 'experience', 'genre', 'stage']) if (!str(d[k], 200)) e[k] = 'Обязательное поле';
    if (!Array.isArray(d.platforms) || !d.platforms.length) e.platforms = 'Нет платформы';
    if (!urlOk(d.build_url)) e.build_url = 'Некорректная ссылка';
    if (Array.isArray(d.released) && d.released.some((r) => !urlOk(r?.url))) e.released = 'Некорректная ссылка на проект';
  }
  return e;
}

// Проверяет загруженный файл: он лежит в папке этой загрузки, размер в пределах правил, сигнатура совпадает с типом.
async function checkStored(uploadId, f) {
  const rule = FILE_RULES[f.field];
  if (typeof f.path !== 'string' || !f.path.startsWith(`pending/${uploadId}/`) || f.path.includes('..')) throw new BadFile(f.field, 'Файл не найден, загрузите его заново');
  let res;
  try { res = await sb(`/storage/v1/object/${BUCKET}/${f.path}`, { headers: { range: 'bytes=0-15' } }); }
  catch { throw new BadFile(f.field, 'Файл не загрузился, попробуйте ещё раз'); }
  const total = Number((res.headers.get('content-range') || '').split('/')[1]) || Number(res.headers.get('content-length'));
  const reader = res.body.getReader(); let head = Buffer.alloc(0);
  while (head.length < 16) { const { done, value } = await reader.read(); if (done) break; head = Buffer.concat([head, value]); }
  reader.cancel().catch(() => {});
  const type = sniff(head);
  if (!type || !rule.types.includes(type)) throw new BadFile(f.field, f.field === 'deck' ? 'Файл повреждён или это не PDF' : 'Файл повреждён или это не PNG, JPEG или WEBP');
  if (!(total > 0) || total > rule.size) throw new BadFile(f.field, rule.label);
  return { type, size: total };
}
class BadFile extends Error { constructor(field, msg) { super(msg); this.field = field; } }

async function moveFile(id, i, f) {
  const dest = `${id}/${f.path.split('/').pop()}`;
  await sb('/storage/v1/object/move', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ bucketId: BUCKET, sourceKey: f.path, destinationKey: dest }) });
  return dest;
}

async function afterSubmit(row, origin) {
  const review = await makeReview(row);
  try { await saveReview(row, review); } catch (e) { console.error('review save failed', e.message); }
  try { await notifyOffice(row, origin, review); } catch (e) { console.error('notify failed', e.message); }
}

async function insert(row) {
  if (!hasDb()) { console.log('application (no db configured)', JSON.stringify(row).slice(0, 2000)); return; }
  await sb('/rest/v1/residency_applications', { method: 'POST', headers: { 'content-type': 'application/json', prefer: 'return=minimal' }, body: JSON.stringify(row) });
}

export async function POST(request) {
  const rl = await rateLimit('apply', request);
  if (!rl.ok) return tooMany(rl.retryAfter, 'Слишком много отправок с вашего адреса. Попробуйте через ' + Math.ceil(rl.retryAfter / 60) + ' мин.');

  let body;
  try { body = JSON.parse((await readBody(request, MAX_BODY)).toString('utf8')); }
  catch (e) { return e instanceof TooLarge ? json(413, { error: 'Слишком длинная заявка' }) : json(400, { error: 'Некорректный запрос' }); }
  if (!body || typeof body !== 'object') return json(400, { error: 'Некорректный запрос' });
  const kind = body.kind;
  const id = crypto.randomUUID();
  const fakeOk = () => json(200, kind === 'application' ? { ok: true, id: id.slice(0, 8).toUpperCase() } : { ok: true });

  if (str(body[HONEYPOT], 500)) { console.warn('honeypot', kind); return fakeOk(); }

  if (kind === 'waitlist') {
    const email = str(body.email, 200), direction = body.direction;
    if (!emailOk(email) || !SOON.includes(direction)) return json(400, { error: 'Проверьте email' });
    try { await insert({ id, kind: 'waitlist', direction, email, payload: {}, status: 'Подписка на запуск' }); }
    catch (e) { console.error(e); return json(500, { error: 'Не удалось сохранить' }); }
    return json(200, { ok: true });
  }

  if (kind !== 'application') return json(400, { error: 'Неизвестный тип запроса' });
  const data = body.data;
  if (!data || typeof data !== 'object' || Array.isArray(data)) return json(400, { error: 'Некорректные данные заявки' });
  if (str(data[HONEYPOT], 500)) { console.warn('honeypot', kind); return fakeOk(); }
  delete data._ai; // заключение ИИ пишет только сервер

  const errors = validateApplication(data);
  const files = Array.isArray(body.files) ? body.files : [];
  Object.assign(errors, validateFileMeta(data.direction, files));
  const uploadId = typeof body.upload_id === 'string' && /^[0-9a-f-]{36}$/.test(body.upload_id) ? body.upload_id : null;
  if (files.length && !uploadId) errors.files = 'Файлы не загружены';

  let score = null;
  if (data.direction === 'medtech') {
    score = scoreMedtech(data);
    if (!score.ok) errors[`c_${score.missing}`] = 'Не выбран вариант';
  }
  if (Object.keys(errors).length) return json(422, { error: 'Заявка заполнена не полностью', fields: errors });

  const stored = [];
  if (hasDb()) {
    try { for (const f of files) stored.push({ f, ...(await checkStored(uploadId, f)) }); }
    catch (e) {
      if (e instanceof BadFile) return json(422, { error: 'Проверьте файлы', fields: { [e.field]: e.message } });
      console.error(e); return json(500, { error: 'Не удалось проверить файлы. Попробуйте позже.' });
    }
  }

  try {
    const saved = [];
    for (const [i, s] of stored.entries()) saved.push({ field: s.f.field, path: await moveFile(id, i, s.f), name: str(s.f.name, 200), size: s.size, type: s.type });
    var row = {
      id, public_id: id.slice(0, 8).toUpperCase(), kind: 'application', direction: data.direction, email: data.email,
      project_name: str(data.project_name, 200), applicant_name: str(data.full_name, 200),
      payload: { ...data, _ai: { status: 'pending' } }, files: hasDb() ? saved : files.map((f) => ({ field: f.field, name: str(f.name, 200), size: f.size, type: f.type })),
      score: score ? score.total : null, score_breakdown: score ? score.breakdown : null, segment: score ? score.segment : null,
      status: 'Новая заявка',
    };
    await insert(row);
  } catch (e) {
    console.error(e);
    return json(500, { error: 'Не удалось сохранить заявку. Попробуйте позже.' });
  }
  // Скрининг получает заявку уже с предварительным заключением ИИ: сначала заключение, потом уведомление Офису.
  // Заявитель ответа не ждёт; сбой ИИ или почты на него не влияет.
  background(afterSubmit(row, new URL(request.url).origin));
  // Балл и сегмент заявителю не возвращаем.
  return json(200, { ok: true, id: id.slice(0, 8).toUpperCase() });
}
