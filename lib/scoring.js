// Баллы диагностики MedTech по критериям из таблицы MedVentures (Оценка, критерии v2).
// Индекс варианта = порядок в таблице «Опции»: 0 — самый зрелый уровень.
// Заявителю баллы не показываются, они уходят только в базу Офиса.
export const MEDTECH_POINTS = {
  product: [2, 1, 0],
  team: [2, 1, 0],
  traction: [2, 1, 0],
  goal: [3, 2, 1, 0],
  funnel: [3, 2, 1, 0],
  metrics: [3, 2, 1, 0],
  processes: [3, 2, 1, 0],
  competitors: [3, 2, 1, 0],
  market_local: [3, 2, 1, 0],
  market_target: [3, 2, 1, 0],
  scaling: [2, 1, 0],
  expansion: [2, 1, 0],
};
export const MEDTECH_MAX = 31;
// Пороги из листа «Итоги»: 20 и выше — «Рассматриваем», 12 и выше — «Резерв», ниже — «Нет».
export const THRESHOLDS = { consider: Number(process.env.MEDTECH_CONSIDER ?? 20), reserve: Number(process.env.MEDTECH_RESERVE ?? 12) };

export function scoreMedtech(data) {
  let total = 0;
  const breakdown = {};
  for (const [key, pts] of Object.entries(MEDTECH_POINTS)) {
    const idx = Number.parseInt(data[`c_${key}`], 10);
    if (!Number.isInteger(idx) || idx < 0 || idx >= pts.length) return { ok: false, missing: key };
    breakdown[key] = pts[idx];
    total += pts[idx];
  }
  const segment = total >= THRESHOLDS.consider ? 'Рассматриваем' : total >= THRESHOLDS.reserve ? 'Резерв' : 'Нет';
  return { ok: true, total, max: MEDTECH_MAX, segment, breakdown };
}
