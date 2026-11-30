// POST /api/chat — ассистент по Программе резидентства на Qwen 3.8 через Alem Plus (OpenAI-совместимый API, vLLM).
// Ключ хранится только на сервере: переменная окружения LLM_API_KEY.
import { SYSTEM_PROMPT } from '../lib/kb.js';
import { rateLimit, readBody, TooLarge, tooMany } from '../lib/protect.js';

export const MAX_BODY = 64 * 1024;

const BASE_URL = () => (process.env.LLM_BASE_URL || process.env.QWEN_BASE_URL || 'https://llm.alem.ai/v1').replace(/\/$/, '');
const MODEL = () => process.env.LLM_MODEL || process.env.QWEN_MODEL || 'qwen3-8';
const REVIEW_RULES =
  'Сейчас ты проводишь предварительную проверку полноты заявки. Не ставь баллы, не оценивай шансы на одобрение и не пересказывай заявку. ' +
  'Дай до 5 конкретных замечаний списком: чего не хватает или что сформулировано размыто, и как это исправить. Проверь, что ИКТ-составляющая описана понятно. ' +
  'Если всё заполнено хорошо, так и скажи одной фразой.';

const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=utf-8' } });

export function cleanMessages(raw) {
  if (!Array.isArray(raw)) return null;
  const msgs = raw
    .filter((m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string' && m.content.trim())
    .slice(-12)
    .map((m) => ({ role: m.role, content: m.content.slice(0, 4000) }));
  if (!msgs.length || msgs[msgs.length - 1].role !== 'user') return null;
  return msgs;
}

export async function POST(request) {
  const rl = await rateLimit('chat', request);
  if (!rl.ok) return tooMany(rl.retryAfter, 'Слишком много вопросов подряд. Попробуйте через ' + Math.ceil(rl.retryAfter / 60) + ' мин.');

  const key = process.env.LLM_API_KEY || process.env.DASHSCOPE_API_KEY;
  if (!key) return json(503, { error: 'Ассистент не настроен: нет LLM_API_KEY' });

  let body;
  try { body = JSON.parse((await readBody(request, MAX_BODY)).toString('utf8')); }
  catch (e) { return e instanceof TooLarge ? json(413, { error: 'Слишком длинный запрос' }) : json(400, { error: 'Некорректный запрос' }); }
  const messages = cleanMessages(body?.messages);
  if (!messages) return json(400, { error: 'Нет вопроса' });
  const system = SYSTEM_PROMPT + (body?.mode === 'review' ? '\n\n' + REVIEW_RULES : '');

  const payload = { model: MODEL(), stream: true, temperature: 0.2, max_tokens: 900, messages: [{ role: 'system', content: system }, ...messages] };
  // Qwen 3 по умолчанию рассуждает: это медленнее и съедает лимит токенов. Отключаем (vLLM: chat_template_kwargs).
  if (process.env.LLM_THINKING !== 'true') payload.chat_template_kwargs = { enable_thinking: false };

  let upstream;
  try {
    upstream = await fetch(`${BASE_URL()}/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(60_000),
    });
  } catch (e) {
    return json(502, { error: 'Модель недоступна' });
  }
  if (!upstream.ok || !upstream.body) {
    const detail = await upstream.text().catch(() => '');
    console.error('qwen error', upstream.status, detail.slice(0, 500));
    return json(502, { error: 'Модель вернула ошибку ' + upstream.status });
  }

  // SSE от Qwen -> простой текстовый поток для браузера. reasoning_content (размышления) не передаём.
  const reader = upstream.body.getReader();
  const dec = new TextDecoder();
  const enc = new TextEncoder();
  let buf = '', started = false, pending = '';
  const stream = new ReadableStream({
    async pull(ctrl) {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) { if (pending.trim()) ctrl.enqueue(enc.encode(pending)); ctrl.close(); return; }
        buf += dec.decode(value, { stream: true });
        const lines = buf.split('\n');
        buf = lines.pop();
        let out = '';
        for (const line of lines) {
          const t = line.trim();
          if (!t.startsWith('data:')) continue;
          const data = t.slice(5).trim();
          if (data === '[DONE]') continue;
          try { const delta = JSON.parse(data).choices?.[0]?.delta?.content; if (delta) out += delta; } catch { /* пропускаем битый чанк */ }
        }
        if (!started) { out = out.replace(/^\s+/, ''); started = !!out; }
        // Длинное тире на странице запрещено: меняем на двоеточие. Хвостовой пробел держим до следующего куска, чтобы не получить «SAFE : это».
        out = (pending + out).replace(/\s*—\s*/g, ': '); pending = '';
        if (/\s$/.test(out)) { pending = out.match(/\s+$/)[0]; out = out.replace(/\s+$/, ''); }
        if (out) { ctrl.enqueue(enc.encode(out)); return; }
      }
    },
    cancel() { reader.cancel().catch(() => {}); },
  });
  return new Response(stream, { headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' } });
}

