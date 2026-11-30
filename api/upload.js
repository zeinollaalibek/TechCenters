// POST /api/upload — выдаёт подписанные ссылки, по которым браузер загружает файлы заявки прямо в Supabase Storage.
// Так файлы не проходят через функцию Vercel (лимит тела 4,5 МБ). Файлы попадают в pending/<upload_id>/,
// а /api/apply после проверки переносит их в папку заявки.
import { rateLimit, readBody, TooLarge, tooMany } from '../lib/protect.js';
import { hasDb, sb, baseUrl, BUCKET } from '../lib/supabase.js';
import { validateFileMeta, safeName } from '../lib/files.js';

const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=utf-8' } });

export async function POST(request) {
  const rl = await rateLimit('upload', request);
  if (!rl.ok) return tooMany(rl.retryAfter, 'Слишком много загрузок с вашего адреса. Попробуйте через ' + Math.ceil(rl.retryAfter / 60) + ' мин.');

  let body;
  try { body = JSON.parse((await readBody(request, 16 * 1024)).toString('utf8')); }
  catch (e) { return e instanceof TooLarge ? json(413, { error: 'Слишком длинный запрос' }) : json(400, { error: 'Некорректный запрос' }); }
  if (!['medtech', 'gamedev'].includes(body?.direction)) return json(400, { error: 'Направление не принимает заявки' });
  const errors = validateFileMeta(body.direction, body.files);
  if (Object.keys(errors).length) return json(422, { error: 'Проверьте файлы', fields: errors });

  const upload_id = crypto.randomUUID();
  // Без Supabase (локальный черновик) файлы никуда не грузим.
  if (!hasDb()) return json(200, { upload_id, uploads: body.files.map((f, i) => ({ field: f.field, path: `pending/${upload_id}/${i}_${safeName(f.name)}`, url: null })) });

  try {
    const uploads = [];
    for (const [i, f] of body.files.entries()) {
      const path = `pending/${upload_id}/${i}_${safeName(f.name)}`;
      const res = await sb(`/storage/v1/object/upload/sign/${BUCKET}/${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
      const { url } = await res.json();
      uploads.push({ field: f.field, path, url: baseUrl() + '/storage/v1' + url });
    }
    return json(200, { upload_id, uploads });
  } catch (e) {
    console.error(e);
    return json(500, { error: 'Не удалось подготовить загрузку. Попробуйте позже.' });
  }
}
