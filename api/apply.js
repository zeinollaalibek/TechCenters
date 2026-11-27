// POST /api/apply — приём заявок на резидентство и подписок на запуск направлений.
// Хранилище: Supabase (таблица residency_applications, бакет residency-files), если заданы SUPABASE_URL и SUPABASE_SERVICE_KEY.
// Без них заявка только пишется в лог функции — для черновика и локальной проверки.
import { scoreMedtech } from '../lib/scoring.js';
import { rateLimit, readBody, TooLarge, tooMany } from '../lib/protect.js';

const OPEN = ['medtech', 'gamedev'];
const SOON = ['hardware', 'ai'];
const MB = 1024 * 1024;
// Vercel не пропускает тело больше 4,5 МБ. Временный лимит до перехода на прямую загрузку файлов в Storage.
export const MAX_BODY = 4 * MB;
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

async function supabase(path, init) {
  const url = process.env.SUPABASE_URL, key = process.env.SUPABASE_SERVICE_KEY;
  const res = await fetch(url.replace(/\/$/, '') + path, { ...init, headers: { apikey: key, authorization: `Bearer ${key}`, ...(init.headers || {}) } });
  if (!res.ok) throw new Error(`supabase ${res.status}: ${(await res.text()).slice(0, 300)}`);
  return res;
}
const hasDb = () => !!(process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_KEY);
const safeName = (n) => String(n || 'file').replace(/[^\w.\-]+/g, '_').slice(-80);

async function uploadFile(id, file) {
  const path = `${id}/${Date.now()}_${safeName(file.name)}`;
  await supabase(`/storage/v1/object/residency-files/${path}`, { method: 'POST', headers: { 'content-type': file.type || 'application/octet-stream' }, body: Buffer.from(await file.arrayBuffer()) });
  return { path, name: file.name, size: file.size, type: file.type };
}

async function insert(row) {
  if (!hasDb()) { console.log('application (no db configured)', JSON.stringify(row).slice(0, 2000)); return; }
  await supabase('/rest/v1/residency_applications', { method: 'POST', headers: { 'content-type': 'application/json', prefer: 'return=minimal' }, body: JSON.stringify(row) });
}

export async function POST(request) {
  const rl = await rateLimit('apply', request);
  if (!rl.ok) return tooMany(rl.retryAfter, 'Слишком много отправок с вашего адреса. Попробуйте через ' + Math.ceil(rl.retryAfter / 60) + ' мин.');

  let fd;
  try {
    const raw = await readBody(request, MAX_BODY);
    fd = await new Response(raw, { headers: { 'content-type': request.headers.get('content-type') || '' } }).formData();
  } catch (e) {
    if (e instanceof TooLarge) return json(413, { error: 'Файлы слишком большие: вместе не больше 4 МБ' });
    return json(400, { error: 'Некорректный запрос' });
  }
  const kind = fd.get('kind');
  const id = crypto.randomUUID();
  const fakeOk = () => json(200, kind === 'application' ? { ok: true, id: id.slice(0, 8).toUpperCase() } : { ok: true });

  if (str(fd.get(HONEYPOT), 500)) { console.warn('honeypot', kind); return fakeOk(); }

  if (kind === 'waitlist') {
    const email = str(fd.get('email'), 200), direction = fd.get('direction');
    if (!emailOk(email) || !SOON.includes(direction)) return json(400, { error: 'Проверьте email' });
    try { await insert({ id, kind: 'waitlist', direction, email, payload: {}, status: 'Подписка на запуск' }); }
    catch (e) { console.error(e); return json(500, { error: 'Не удалось сохранить' }); }
    return json(200, { ok: true });
  }

  if (kind !== 'application') return json(400, { error: 'Неизвестный тип запроса' });
  let data;
  try { data = JSON.parse(fd.get('data')); } catch { return json(400, { error: 'Некорректные данные заявки' }); }
  if (!data || typeof data !== 'object') return json(400, { error: 'Некорректные данные заявки' });
  if (str(data[HONEYPOT], 500)) { console.warn('honeypot', kind); return fakeOk(); }

  const errors = validateApplication(data);
  const deck = fd.get('deck');
  const shots = fd.getAll('shots').filter((f) => f && typeof f === 'object' && f.size);
  const hasDeck = deck && typeof deck === 'object' && deck.size > 0;
  if (data.direction === 'medtech' && !hasDeck) errors.deck = 'Нужен питч-дек';
  if (hasDeck && (deck.type !== 'application/pdf' || deck.size > 10 * MB)) errors.deck = 'Питч-дек: PDF до 10 МБ';
  if (shots.length > 5 || shots.some((f) => !/^image\/(png|jpeg|webp)$/.test(f.type) || f.size > 5 * MB)) errors.shots = 'Скриншоты: до 5 изображений по 5 МБ';

  let score = null;
  if (data.direction === 'medtech') {
    score = scoreMedtech(data);
    if (!score.ok) errors[`c_${score.missing}`] = 'Не выбран вариант';
  }
  if (Object.keys(errors).length) return json(422, { error: 'Заявка заполнена не полностью', fields: errors });

  try {
    const files = [];
    if (hasDb()) {
      if (hasDeck) files.push(await uploadFile(id, deck));
      for (const f of shots) files.push(await uploadFile(id, f));
    }
    await insert({
      id, public_id: id.slice(0, 8).toUpperCase(), kind: 'application', direction: data.direction, email: data.email,
      project_name: str(data.project_name, 200), applicant_name: str(data.full_name, 200),
      payload: data, files,
      score: score ? score.total : null, score_breakdown: score ? score.breakdown : null, segment: score ? score.segment : null,
      status: 'Новая заявка',
    });
  } catch (e) {
    console.error(e);
    return json(500, { error: 'Не удалось сохранить заявку. Попробуйте позже.' });
  }
  // Балл и сегмент заявителю не возвращаем.
  return json(200, { ok: true, id: id.slice(0, 8).toUpperCase() });
}
