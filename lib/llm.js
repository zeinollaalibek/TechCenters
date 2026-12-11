// Вызов языковой модели Alem (OpenAI-совместимый API). Ключ только на сервере: LLM_API_KEY.
export const llmBase = () => (process.env.LLM_BASE_URL || process.env.QWEN_BASE_URL || 'https://llm.alem.ai/v1').replace(/\/$/, '');
export const llmModel = () => process.env.LLM_MODEL || process.env.QWEN_MODEL || 'qwen3-8';
export const llmKey = () => process.env.LLM_API_KEY || process.env.DASHSCOPE_API_KEY || '';

// Один ответ целиком в формате JSON. Размышления модели выключены.
export async function completeJSON(messages, { maxTokens = 1800, timeoutMs = 90_000 } = {}) {
  const payload = { model: llmModel(), temperature: 0.2, max_tokens: maxTokens, response_format: { type: 'json_object' }, messages };
  if (process.env.LLM_THINKING !== 'true') payload.chat_template_kwargs = { enable_thinking: false };
  const res = await fetch(`${llmBase()}/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${llmKey()}`, 'content-type': 'application/json' },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`llm ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const data = await res.json();
  const text = data?.choices?.[0]?.message?.content || '';
  const m = text.match(/\{[\s\S]*\}/);
  if (!m) throw new Error('llm: no JSON in answer');
  return JSON.parse(m[0]);
}
