// POST /api/admin/review?id=<uuid>: заново готовит предварительное заключение ИИ по заявке (кнопка в карточке).
import { isAdmin, denied, json, sameOrigin } from '../../lib/admin.js';
import { hasDb, sb } from '../../lib/supabase.js';
import { rateLimit, tooMany } from '../../lib/protect.js';
import { makeReview, saveReview } from '../../lib/review.js';

export async function POST(request) {
  if (!isAdmin(request)) return denied();
  if (!sameOrigin(request)) return json(403, { error: 'Запрос с чужого сайта' });
  if (!hasDb()) return json(503, { error: 'Хранилище заявок не подключено' });
  const rl = await rateLimit('review', request);
  if (!rl.ok) return tooMany(rl.retryAfter, 'Слишком много перезапусков. Попробуйте через ' + Math.ceil(rl.retryAfter / 60) + ' мин.');
  const id = new URL(request.url).searchParams.get('id') || '';
  if (!/^[0-9a-f-]{36}$/.test(id)) return json(400, { error: 'Нет номера заявки' });
  try {
    const rows = await (await sb(`/rest/v1/residency_applications?id=eq.${id}&kind=eq.application&select=*`)).json();
    if (!rows.length) return json(404, { error: 'Заявка не найдена' });
    const review = await makeReview(rows[0]);
    await saveReview(rows[0], review);
    return json(200, { review });
  } catch (e) {
    console.error(e);
    return json(502, { error: 'Не удалось обновить заключение' });
  }
}
