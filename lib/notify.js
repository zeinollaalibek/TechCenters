// Уведомление Офису о новой заявке.
// Если заданы RESEND_API_KEY, NOTIFY_TO и NOTIFY_FROM, письмо уходит через Resend. Иначе (прототип) пишется в лог функции.
// В письме нет балла и сегмента: они видны только в Регистратуре, письмо даёт ссылку на карточку.
const DIR = { medtech: 'MedTech', gamedev: 'GameDev' };

import { VERDICTS } from './review.js';

export function buildMessage(row, origin, review) {
  const link = `${origin.replace(/\/$/, '')}/admin?id=${row.id}`;
  const files = Array.isArray(row.files) ? row.files.length : 0;
  const subject = `Новая заявка ${row.public_id}: ${row.project_name || 'без названия'} (${DIR[row.direction] || row.direction})`;
  const text = [
    `Направление: ${DIR[row.direction] || row.direction}`,
    `Проект: ${row.project_name || 'без названия'}`,
    `Заявитель: ${row.applicant_name || ''}, ${row.email}`,
    `Файлов: ${files}`,
    '',
    ...(review?.status === 'ready'
      ? [`Предварительное заключение ИИ: ${VERDICTS[review.result.verdict]}.`, review.result.verdict_reason, '', review.result.summary, '']
      : [`Предварительное заключение ИИ не подготовлено: ${review?.reason || 'нет данных'}.`, '']),
    `Открыть в Регистратуре: ${link}`,
  ].join('\n');
  return { subject, text, link };
}

export async function notifyOffice(row, origin, review) {
  const msg = buildMessage(row, origin, review);
  const { RESEND_API_KEY: key, NOTIFY_TO: to, NOTIFY_FROM: from } = process.env;
  if (!key || !to || !from) { console.log('notify (no mail provider configured)', JSON.stringify({ subject: msg.subject, link: msg.link })); return { sent: false }; }
  const res = await fetch((process.env.RESEND_API_URL || 'https://api.resend.com') + '/emails', {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ from, to: to.split(',').map((s) => s.trim()).filter(Boolean), subject: msg.subject, text: msg.text }),
    signal: AbortSignal.timeout(5000),
  });
  if (!res.ok) throw new Error(`resend ${res.status}: ${(await res.text()).slice(0, 200)}`);
  return { sent: true };
}
