// GET /api/admin/applications: список заявок для Офиса. Фильтры: kind, direction, segment, status, q, page.
import { isAdmin, denied, json } from '../../lib/admin.js';
import { hasDb, sb } from '../../lib/supabase.js';

const PAGE = 50;
const COLS = 'id,public_id,created_at,kind,direction,email,applicant_name,project_name,score,segment,status,files,demo:payload->>demo,ai_status:payload->_ai->>status,ai_verdict:payload->_ai->result->>verdict';
const ONE_OF = { kind: ['application', 'waitlist'], direction: ['medtech', 'gamedev', 'hardware', 'ai'], segment: ['Рассматриваем', 'Резерв', 'Нет'] };

export async function GET(request) {
  if (!isAdmin(request)) return denied();
  if (!hasDb()) return json(503, { error: 'Хранилище заявок не подключено: нет SUPABASE_URL или SUPABASE_SERVICE_KEY' });
  const u = new URL(request.url).searchParams;
  const q = new URLSearchParams({ select: COLS, order: 'created_at.desc' });
  for (const [k, allowed] of Object.entries(ONE_OF)) { const v = u.get(k); if (v && allowed.includes(v)) q.set(k, 'eq.' + v); }
  const status = u.get('status'); if (status && status.length <= 40) q.set('status', 'eq.' + status);
  // Поиск по номеру, проекту, имени и email. Символы синтаксиса PostgREST вырезаем.
  const term = (u.get('q') || '').replace(/[^\p{L}\p{N}@.\-_ ]/gu, '').trim().slice(0, 60);
  if (term) q.set('or', `(public_id.ilike.*${term}*,project_name.ilike.*${term}*,applicant_name.ilike.*${term}*,email.ilike.*${term}*)`);
  const page = Math.max(0, Math.min(1000, Number.parseInt(u.get('page') || '0', 10) || 0));
  try {
    const res = await sb('/rest/v1/residency_applications?' + q, { headers: { prefer: 'count=exact', range: `${page * PAGE}-${page * PAGE + PAGE - 1}`, 'range-unit': 'items' } });
    const rows = await res.json();
    const total = Number((res.headers.get('content-range') || '').split('/')[1]) || rows.length;
    return json(200, { rows: rows.map((r) => ({ ...r, files: Array.isArray(r.files) ? r.files.length : 0 })), total, page, pageSize: PAGE });
  } catch (e) {
    console.error(e);
    return json(502, { error: 'Хранилище не ответило' });
  }
}
