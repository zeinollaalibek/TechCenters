// Обращения к Supabase с сервера. Ключ SUPABASE_SERVICE_KEY только на сервере.
// Поддерживаются новые секретные ключи (sb_secret_..., только заголовок apikey) и старый service_role JWT.
export const BUCKET = 'residency-files';
export const hasDb = () => !!(process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_KEY);
export const baseUrl = () => process.env.SUPABASE_URL.replace(/\/$/, '');

export function sbHeaders(extra = {}) {
  const key = process.env.SUPABASE_SERVICE_KEY;
  const h = { apikey: key, ...extra };
  if (key.startsWith('eyJ')) h.authorization = `Bearer ${key}`;
  return h;
}

export async function sb(path, init = {}) {
  const res = await fetch(baseUrl() + path, { ...init, headers: sbHeaders(init.headers), signal: init.signal || AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`supabase ${res.status} ${path.split('?')[0]}: ${(await res.text()).slice(0, 300)}`);
  return res;
}
