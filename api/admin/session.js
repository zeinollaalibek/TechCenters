// /api/admin/session: GET проверяет вход, POST входит по паролю, DELETE выходит.
import { rateLimit, readBody, tooMany } from '../../lib/protect.js';
import { adminConfigured, passwordOk, sessionCookie, clearCookie, isAdmin, sameOrigin, isSecure, json } from '../../lib/admin.js';

export async function GET(request) {
  return json(200, { admin: isAdmin(request), configured: adminConfigured() });
}

export async function POST(request) {
  if (!sameOrigin(request)) return json(403, { error: 'Запрос с чужого сайта' });
  const rl = await rateLimit('login', request);
  if (!rl.ok) return tooMany(rl.retryAfter, 'Слишком много попыток входа. Попробуйте через ' + Math.ceil(rl.retryAfter / 60) + ' мин.');
  if (!adminConfigured()) return json(503, { error: 'Админка не настроена: задайте ADMIN_PASSWORD длиной от 12 символов' });
  let body;
  try { body = JSON.parse((await readBody(request, 4096)).toString('utf8')); } catch { return json(400, { error: 'Некорректный запрос' }); }
  if (!passwordOk(body?.password)) return json(401, { error: 'Пароль не подошёл' });
  return json(200, { admin: true }, { 'set-cookie': sessionCookie(Date.now(), isSecure(request)) });
}

export async function DELETE(request) {
  if (!sameOrigin(request)) return json(403, { error: 'Запрос с чужого сайта' });
  return json(200, { admin: false }, { 'set-cookie': clearCookie(isSecure(request)) });
}
