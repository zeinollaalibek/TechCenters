// Правила для файлов заявки и проверка содержимого по сигнатуре (первым байтам), а не по заявленному типу.
const MB = 1024 * 1024;
export const FILE_RULES = {
  deck: { max: 1, size: 10 * MB, types: ['application/pdf'], label: 'Питч-дек: PDF до 10 МБ' },
  shots: { max: 5, size: 5 * MB, types: ['image/png', 'image/jpeg', 'image/webp'], label: 'Скриншоты: до 5 изображений по 5 МБ' },
};

export const safeName = (n) => String(n || 'file').replace(/[^\w.\-]+/g, '_').slice(-80);

// Проверяет список файлов, о которых сообщил браузер: [{ field, name, size, type }]. Возвращает ошибки по полям.
export function validateFileMeta(direction, files) {
  const e = {};
  if (!Array.isArray(files)) return { files: 'Некорректный список файлов' };
  for (const [field, r] of Object.entries(FILE_RULES)) {
    const list = files.filter((f) => f && f.field === field);
    if (list.length > r.max || list.some((f) => !r.types.includes(f.type) || !(Number(f.size) > 0) || Number(f.size) > r.size || typeof f.name !== 'string')) e[field] = r.label;
  }
  if (files.some((f) => !f || !FILE_RULES[f.field])) e.files = 'Неизвестный тип файла';
  if (direction === 'medtech' && !files.some((f) => f && f.field === 'deck')) e.deck = 'Нужен питч-дек';
  if (direction !== 'gamedev' && files.some((f) => f && f.field === 'shots')) e.shots = 'Скриншоты принимаются только для GameDev';
  return e;
}

// Определяет тип по первым байтам файла.
export function sniff(bytes) {
  const b = Buffer.from(bytes);
  if (b.subarray(0, 5).toString('latin1') === '%PDF-') return 'application/pdf';
  if (b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  return null;
}
