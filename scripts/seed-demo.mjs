// Демо-заявки для презентации Регистратуры. Все помечены payload.demo = true и адресами @example.com.
//   node scripts/seed-demo.mjs           создать (старые демо-записи сначала удаляются)
//   node scripts/seed-demo.mjs --remove  удалить демо-записи и их файлы
// Нужны SUPABASE_URL и SUPABASE_SERVICE_KEY.
import { deflateSync } from 'node:zlib';
import { hasDb, sb, BUCKET } from '../lib/supabase.js';
import { scoreMedtech, MEDTECH_POINTS } from '../lib/scoring.js';
import { makeReview, saveReview } from '../lib/review.js';

if (!hasDb()) { console.error('Нужны SUPABASE_URL и SUPABASE_SERVICE_KEY'); process.exit(1); }
const KEYS = Object.keys(MEDTECH_POINTS);

// ---------- файлы ----------
function pdf(title, lines) {
  const esc = (s) => s.replace(/[\\()]/g, (c) => '\\' + c);
  const text = ['BT /F1 28 Tf 60 720 Td (' + esc(title) + ') Tj ET', ...lines.map((l, i) => 'BT /F1 14 Tf 60 ' + (670 - i * 24) + ' Td (' + esc(l) + ') Tj ET')].join('\n');
  const objs = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 842 595] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>',
    `<< /Length ${Buffer.byteLength(text)} >>\nstream\n${text}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let out = '%PDF-1.4\n'; const offs = [];
  objs.forEach((o, i) => { offs.push(Buffer.byteLength(out)); out += `${i + 1} 0 obj\n${o}\nendobj\n`; });
  const xref = Buffer.byteLength(out);
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n` + offs.map((o) => String(o).padStart(10, '0') + ' 00000 n \n').join('');
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

// Пиксельный «скриншот» игры 320x180: небо, облака, платформы, монеты и герой, всё плитками по 10px.
function png(seed, sky, ground, accent) {
  const W = 320, H = 180, T = 10; let s = seed;
  const rnd = () => (s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  const grid = Array.from({ length: H / T }, () => Array(W / T).fill(sky));
  for (let c = 0; c < W / T; c++) { if (rnd() < 0.12) continue; grid[16][c] = ground; grid[17][c] = ground; }
  for (let k = 0; k < 3; k++) { const r = 6 + Math.floor(rnd() * 7), c0 = Math.floor(rnd() * 26); for (let c = c0; c < c0 + 5; c++) grid[r][c] = ground; if (rnd() < 0.8) grid[r - 2][c0 + 2] = accent; }
  for (let k = 0; k < 2; k++) { const r = 1 + Math.floor(rnd() * 3), c0 = Math.floor(rnd() * 28); for (let c = c0; c < c0 + 4; c++) grid[r][c] = [250, 245, 220]; }
  const hc = 3 + Math.floor(rnd() * 20); grid[15][hc] = [20, 20, 30]; grid[14][hc] = accent;
  const raw = Buffer.alloc((W * 3 + 1) * H);
  for (let y = 0; y < H; y++) { raw[y * (W * 3 + 1)] = 0; for (let x = 0; x < W; x++) { const [r, g, b] = grid[Math.floor(y / T)][Math.floor(x / T)]; raw.set([r, g, b], y * (W * 3 + 1) + 1 + x * 3); } }
  const crc = (buf) => { let c, crcv = 0xffffffff; for (const byte of buf) { c = (crcv ^ byte) & 0xff; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; crcv = (crcv >>> 8) ^ c; } return (crcv ^ 0xffffffff) >>> 0; };
  const chunk = (t, d) => { const len = Buffer.alloc(4); len.writeUInt32BE(d.length); const td = Buffer.concat([Buffer.from(t), d]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([len, td, c]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(W, 0); ihdr.writeUInt32BE(H, 4); ihdr.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

// ---------- данные ----------
const day = (n, h = 11) => new Date(Date.now() - n * 86400_000 - (24 - h) * 3600_000).toISOString();
const base = { phone: '+7 700 000 00 00', country: 'Казахстан', consent_program: ['yes'], consent_pd: ['yes'], consent_true: ['yes'], demo: true };
const answers = (arr) => Object.fromEntries(KEYS.map((k, i) => ['c_' + k, String(arr[i])]));
const MED = [
  { project_name: 'Холтер в облаке', applicant_name: 'Демо-команда Кардиосервис', email: 'demo.cardio@example.com', status: 'На диагностике', ago: 2,
    a: [0, 1, 0, 1, 0, 1, 1, 0, 1, 2, 0, 0], extra: { applicant_type: 'company', company_name: 'ТОО «Демо Кардио»', bin: '000000000000', city: 'Астана', team_size: '6',
      description: 'Носимый монитор ЭКГ на 72 часа и облачная разметка аритмий. Врач поликлиники получает готовый отчёт вместо ручного просмотра записи.',
      ict: 'Мобильное приложение для пациента, облачный сервис, модель разметки ЭКГ', request: 'Пилот в двух поликлиниках и экспертиза по регистрации медизделия', project_url: 'https://example.com/holter' } },
  { project_name: 'Скрининг родинок по фото', applicant_name: 'Демо-команда Дерма', email: 'demo.derma@example.com', status: 'Новая заявка', ago: 1,
    a: [1, 1, 2, 2, 2, 1, 2, 1, 2, 2, 1, 1], extra: { applicant_type: 'team', city: 'Алматы', team_size: '3',
      description: 'Приложение оценивает риск меланомы по фото со смартфона и направляет к дерматологу. Сейчас работает прототип на открытом датасете.',
      ict: 'Компьютерное зрение на устройстве, приложение iOS и Android', request: 'Доступ к клиникам для сбора и разметки данных' } },
  { project_name: 'ЛИС для частных лабораторий', applicant_name: 'Демо-команда Лаб', email: 'demo.lab@example.com', status: 'Защита', ago: 9,
    a: [0, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0], extra: { applicant_type: 'company', company_name: 'ТОО «Демо Лаб»', bin: '000000000000', city: 'Шымкент', team_size: '11',
      description: 'Лабораторная информационная система по подписке: приём биоматериала, анализаторы, выдача результатов пациенту.', ict: 'SaaS, интеграции с анализаторами по HL7', request: 'Выход на рынок Узбекистана и отраслевые партнёры' } },
  { project_name: 'Реабилитация после инсульта в VR', applicant_name: 'Демо-команда Нейро', email: 'demo.neuro@example.com', status: 'На доработке', ago: 6,
    a: [2, 1, 2, 2, 3, 2, 2, 2, 2, 3, 1, 1], extra: { applicant_type: 'individual', city: 'Караганда', team_size: '2',
      description: 'Упражнения для восстановления моторики рук в шлеме виртуальной реальности с отчётом для реабилитолога.', ict: 'VR-приложение, облачный журнал упражнений', request: 'Клиническая база для испытаний' } },
  { project_name: 'Телемедицина для сельских ФАПов', applicant_name: 'Демо-команда Дала', email: 'demo.dala@example.com', status: 'Новая заявка', ago: 0,
    a: [1, 0, 1, 1, 1, 1, 1, 1, 1, 1, 0, 0], extra: { applicant_type: 'team', city: 'Кокшетау', team_size: '5',
      description: 'Фельдшер в сельском пункте подключает врача района по видеосвязи и передаёт показатели с приборов.', ict: 'Веб-платформа, мобильное приложение, интеграция с медприборами', request: 'Пилот в одной области' } },
];
const GAME = [
  { project_name: 'Степной курьер', applicant_name: 'Демо-студия Жел', email: 'demo.zhel@example.com', status: 'Новая заявка', ago: 1, shots: 3, colors: [[247, 193, 25], [23, 21, 34], [177, 12, 117]],
    extra: { applicant_type: 'team', city: 'Астана', team_size: '4', description: 'Пиксельный платформер о курьере, который развозит письма по степи на велосипеде.', ict: 'Unity, облачные сохранения', request: 'Издатель и маркетинг в регионе',
      role: 'Программист', experience: '3-5', team_roles: ['code', 'art', 'audio'], genre: 'Платформер', engine: 'Unity', platforms: ['pc', 'mobile'], stage: 'vertical_slice', monetization: 'Премиум, разовая покупка', build_url: 'https://example.com/build', released: [{ title: 'Демо: прошлая игра студии', url: 'https://example.com/game' }] } },
  { project_name: 'Әліппе: игра для первоклассников', applicant_name: 'Демо-команда Әліппе', email: 'demo.alippe@example.com', status: 'На доработке', ago: 4, shots: 2, colors: [[150, 210, 240], [60, 120, 60], [240, 120, 40]],
    extra: { applicant_type: 'individual', city: 'Павлодар', team_size: '2', description: 'Обучающая игра по казахскому алфавиту для детей 6 и 7 лет, задания озвучены.', ict: 'Godot, веб-версия', request: 'Партнёры среди школ',
      role: 'Геймдизайнер', experience: '1-3', team_roles: ['design', 'art'], genre: 'Образовательная', engine: 'Godot', platforms: ['web', 'mobile'], stage: 'prototype', monetization: 'Подписка', released: [] } },
  { project_name: 'Кочевники: стратегия', applicant_name: 'Демо-студия Көш', email: 'demo.kosh@example.com', status: 'Одобрена', ago: 13, shots: 2, deck: true, colors: [[230, 200, 150], [110, 70, 40], [40, 90, 160]],
    extra: { applicant_type: 'company', company_name: 'ТОО «Демо Көш»', bin: '000000000000', city: 'Алматы', team_size: '9', description: 'Пошаговая стратегия о кочевых родах: сезонные перекочёвки, торговля, союзы.', ict: 'Unreal Engine, сетевой режим', request: 'Выход в Steam и партнёры по локализации',
      role: 'Продюсер или менеджер', experience: '5+', team_roles: ['code', 'art', 'design', 'production'], genre: 'Стратегия', engine: 'Unreal Engine', platforms: ['pc'], stage: 'alpha_beta', monetization: 'Премиум, разовая покупка', build_url: 'https://example.com/trailer', released: [] } },
];
const WAIT = [['hardware', 'demo.robot@example.com', 3], ['hardware', 'demo.drone@example.com', 7], ['ai', 'demo.ml@example.com', 5]];

// ---------- удаление ----------
async function remove() {
  const rows = await (await sb('/rest/v1/residency_applications?select=id,files&payload->>demo=eq.true')).json();
  const paths = rows.flatMap((r) => (r.files || []).map((f) => f.path));
  if (paths.length) await sb(`/storage/v1/object/${BUCKET}`, { method: 'DELETE', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ prefixes: paths }) });
  if (rows.length) await sb('/rest/v1/residency_applications?payload->>demo=eq.true', { method: 'DELETE' });
  console.log(`удалено демо-записей: ${rows.length}, файлов: ${paths.length}`);
}

async function upload(id, i, name, type, body) {
  const path = `${id}/${i}_${name}`;
  await sb(`/storage/v1/object/${BUCKET}/${path}`, { method: 'POST', headers: { 'content-type': type, 'x-upsert': 'true' }, body });
  return { path, name, size: body.length, type };
}

async function seed() {
  await remove();
  const out = [];
  for (const m of MED) {
    const id = crypto.randomUUID(), payload = { ...base, ...m.extra, ...answers(m.a), direction: 'medtech', full_name: m.applicant_name, email: m.email, project_name: m.project_name };
    const score = scoreMedtech(payload);
    const deck = await upload(id, 0, 'pitch-deck.pdf', 'application/pdf', pdf('Demo pitch deck', [`Application ${id.slice(0, 8).toUpperCase()}`, 'MedTech, Astana Hub residency demo', 'Sample file for the Office registry presentation']));
    out.push({ id, public_id: id.slice(0, 8).toUpperCase(), created_at: day(m.ago, 10 + out.length), kind: 'application', direction: 'medtech', email: m.email, applicant_name: m.applicant_name, project_name: m.project_name,
      payload: { ...payload, _ai: { status: 'pending' } }, files: [{ field: 'deck', ...deck }], score: score.total, score_breakdown: score.breakdown, segment: score.segment, status: m.status });
  }
  for (const [gi, g] of GAME.entries()) {
    const id = crypto.randomUUID(), payload = { ...base, ...g.extra, direction: 'gamedev', full_name: g.applicant_name, email: g.email, project_name: g.project_name };
    const files = [];
    if (g.deck) files.push({ field: 'deck', ...(await upload(id, 0, 'pitch-deck.pdf', 'application/pdf', pdf('Demo pitch deck', [`Application ${id.slice(0, 8).toUpperCase()}`, 'GameDev, Astana Hub residency demo']))) });
    for (let k = 0; k < g.shots; k++) files.push({ field: 'shots', ...(await upload(id, files.length, `screenshot-${k + 1}.png`, 'image/png', png(gi * 97 + k * 13 + 7, ...g.colors))) });
    out.push({ id, public_id: id.slice(0, 8).toUpperCase(), created_at: day(g.ago, 12 + gi), kind: 'application', direction: 'gamedev', email: g.email, applicant_name: g.applicant_name, project_name: g.project_name,
      payload: { ...payload, _ai: { status: 'pending' } }, files, score: null, score_breakdown: null, segment: null, status: g.status });
  }
  for (const [direction, email, ago] of WAIT) out.push({ id: crypto.randomUUID(), created_at: day(ago), kind: 'waitlist', direction, email, payload: { demo: true }, files: [], status: 'Подписка на запуск' });
  await sb('/rest/v1/residency_applications', { method: 'POST', headers: { 'content-type': 'application/json', prefer: 'return=minimal' }, body: JSON.stringify(out.map((r) => ({ public_id: null, applicant_name: null, project_name: null, score: null, score_breakdown: null, segment: null, ...r }))) });
  console.log(`создано демо-записей: ${out.length}`);
  // Предварительное заключение ИИ для каждой демо-заявки, как в настоящем потоке.
  for (const r of out.filter((x) => x.kind === 'application')) {
    const review = await makeReview(r);
    await saveReview(r, review);
    r.ai = review.status === 'ready' ? review.result.verdict : review.status;
  }
  for (const r of out.filter((x) => x.kind === 'application')) console.log(`  ${r.public_id}  ${r.direction.padEnd(7)}  ${String(r.score ?? '').padStart(2)}  ${(r.segment || '').padEnd(13)}  ${r.status.padEnd(15)}  ИИ: ${String(r.ai).padEnd(7)}  ${r.project_name}`);
}

await (process.argv.includes('--remove') ? remove() : seed());
