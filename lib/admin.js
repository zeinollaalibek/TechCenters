// Вход в админку Офиса. Пароль только в переменной окружения ADMIN_PASSWORD.
// Сессия: cookie «адм» с временем истечения и HMAC-подписью. Ключ подписи выводится из пароля,
// поэтому смена пароля сразу закрывает все открытые сессии.
import { createHmac, timingSafeEqual, createHash } from 'node:crypto';

export const COOKIE = 'th_admin';
export const SESSION_HOURS = 8;
export const STATUSES = ['Новая заявка', 'На доработке', 'На диагностике', 'Защита', 'Одобрена', 'Резерв', 'Отказ'];

const secret = () => createHash('sha256').update('th-admin-session:' + (process.env.ADMIN_PASSWORD || '')).digest();
const sign = (exp) => createHmac('sha256', secret()).update(String(exp)).digest('base64url');

export const adminConfigured = () => typeof process.env.ADMIN_PASSWORD === 'string' && process.env.ADMIN_PASSWORD.length >= 12;

export function passwordOk(given) {
  if (!adminConfigured() || typeof given !== 'string') return false;
  // Сравниваем хеши одинаковой длины, чтобы время ответа не выдавало пароль.
  const a = createHash('sha256').update(given).digest(), b = createHash('sha256').update(process.env.ADMIN_PASSWORD).digest();
  return timingSafeEqual(a, b);
}

export function sessionCookie(now = Date.now(), secure = true) {
  const exp = now + SESSION_HOURS * 3600_000;
  return `${COOKIE}=${exp}.${sign(exp)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${SESSION_HOURS * 3600}${secure ? '; Secure' : ''}`;
}
export const clearCookie = (secure = true) => `${COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${secure ? '; Secure' : ''}`;

export function isAdmin(request, now = Date.now()) {
  if (!adminConfigured()) return false;
  const raw = (request.headers.get('cookie') || '').split(/;\s*/).find((c) => c.startsWith(COOKIE + '='));
  if (!raw) return false;
  const [exp, sig] = raw.slice(COOKIE.length + 1).split('.');
  if (!exp || !sig || !(Number(exp) > now)) return false;
  const want = Buffer.from(sign(exp)), got = Buffer.from(sig);
  return want.length === got.length && timingSafeEqual(want, got);
}

// Запросы, меняющие данные, принимаем только со своего сайта (вдобавок к SameSite=Strict).
export function sameOrigin(request) {
  const origin = request.headers.get('origin');
  if (!origin) return true;
  try { return new URL(origin).host === new URL(request.url).host; } catch { return false; }
}

export const isSecure = (request) => new URL(request.url).protocol === 'https:' || request.headers.get('x-forwarded-proto') === 'https';

export const json = (status, body, headers = {}) => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers },
});
export const denied = () => json(401, { error: 'Нужно войти' });
