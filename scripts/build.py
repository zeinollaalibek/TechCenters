#!/usr/bin/env python3
"""Собирает public/index.html и lib/kb.js из src/index.src.html, lib/kb.md и lib/prompt.md.
Запуск: python3 scripts/build.py
"""
import json, pathlib

ROOT = pathlib.Path(__file__).resolve().parent.parent
kb = (ROOT / "lib/kb.md").read_text(encoding="utf-8")
rules = (ROOT / "lib/prompt.md").read_text(encoding="utf-8")


def ecg_path(width=1200, beat=200, base=120):
    pts = []
    for i in range(width // beat):
        o = i * beat
        seg = [(0, base), (52, base), (62, base - 9), (72, base), (88, base), (94, base + 12),
               (102, base - 86), (110, base + 30), (118, base), (140, base), (156, base - 16),
               (172, base), (200, base)]
        pts += [(o + x, y) for x, y in seg]
    return "M" + " L".join(f"{x} {y}" for x, y in pts)


def pixel_scene():
    r = []
    def blk(x, y, w, h, cls):
        r.append(f'<rect class="{cls}" x="{x}" y="{y}" width="{w}" height="{h}"/>')
    # ground with two gaps
    for x in range(0, 1200, 20):
        if 400 <= x < 460 or 980 <= x < 1020:
            continue
        blk(x, 220, 20, 20, "px-top")
        blk(x, 240, 20, 20, "px-fill")
    # platforms
    for (x0, x1, y) in [(140, 260, 150), (500, 640, 110), (760, 880, 160)]:
        for x in range(x0, x1, 20):
            blk(x, y, 20, 20, "px-top")
    # clouds
    for (x, y) in [(90, 40), (620, 30), (1040, 56)]:
        blk(x, y, 60, 12, "px-cloud"); blk(x + 12, y - 12, 36, 12, "px-cloud")
    # coins
    for i, (x, y) in enumerate([(180, 118), (220, 118), (540, 78), (580, 78), (800, 128), (1080, 188)]):
        r.append(f'<rect class="px-coin" style="--d:{i * 0.18:.2f}s" x="{x}" y="{y}" width="12" height="12"/>')
    # goal flag
    blk(1120, 120, 6, 100, "px-fill")
    r.append('<rect class="px-flag" x="1126" y="120" width="40" height="26"/>')
    # sprite
    sprite = ["..XXXX..", ".XXXXXX.", ".XoXXoX.", ".XXXXXX.", "..XXXX..", ".XXXXXX.", "X.XXXX.X", "..X..X.."]
    px = []
    for j, row in enumerate(sprite):
        for i, c in enumerate(row):
            if c == "X":
                px.append(f'<rect class="px-fill" x="{i * 5}" y="{j * 5}" width="5" height="5"/>')
            elif c == "o":
                px.append(f'<rect class="px-eye" x="{i * 5}" y="{j * 5}" width="5" height="5"/>')
    r.append('<g class="sprite" transform="translate(800 120)"><g class="hop">' + "".join(px) + "</g></g>")
    return "".join(r)


# Одна линия через четыре направления: MedTech (удары сердца), GameDev (пиксельные ступени),
# Hardware (дорожки платы с площадками), ИИ (граф из узлов). Каждый участок 300x220, базовая линия y=150.
SEG_W, BASE = 300, 150
def seg_parts(kind):
    pts, extra = [], []
    if kind == "med":
        pts = [(0, BASE)]
        for o in (40, 170):
            pts += [(o, BASE), (o + 14, BASE - 9), (o + 26, BASE), (o + 40, BASE), (o + 46, BASE + 12), (o + 54, BASE - 96), (o + 62, BASE + 30), (o + 70, BASE), (o + 88, BASE), (o + 102, BASE - 16), (o + 116, BASE)]
        pts.append((SEG_W, BASE))
    elif kind == "game":
        pts = [(0, BASE), (30, BASE), (30, 130), (70, 130), (70, 110), (110, 110), (110, 86), (150, 86), (150, 110), (190, 110), (190, 130), (230, 130), (230, BASE), (SEG_W, BASE)]
        extra = [f'<rect class="px" x="{x}" y="{y}" width="8" height="8"/>' for x, y in ((46, 112), (126, 68), (166, 92), (206, 112))]
        extra.append('<g class="px-hero" transform="translate(252 126)">' + "".join(f'<rect x="{i*4}" y="{j*4}" width="4" height="4"/>' for j, row in enumerate(["..XX..", ".XXXX.", "XXXXXX", ".X..X."]) for i, ch in enumerate(row) if ch == "X") + "</g>")
    elif kind == "hw":
        pts = [(0, BASE), (40, BASE), (60, 130), (120, 130), (140, 110), (190, 110), (210, 130), (250, 130), (270, BASE), (SEG_W, BASE)]
        extra = ['<path class="wire" d="M120 130 L120 180 L150 180"/>', '<path class="wire" d="M190 110 L190 62 L222 62"/>',
                 '<rect class="chip" x="146" y="70" width="34" height="26" rx="2"/>']
        extra += [f'<circle class="pad" cx="{x}" cy="{y}" r="5"/>' for x, y in ((60, 130), (140, 110), (210, 130), (150, 180), (222, 62))]
    else:
        pts = [(0, BASE), (50, BASE), (100, 110), (160, 140), (220, 90), (260, BASE), (SEG_W, BASE)]
        nodes = [(100, 110), (160, 140), (220, 90), (130, 52), (196, 34)]
        extra = [f'<path class="edge" d="M{a[0]} {a[1]} L{b[0]} {b[1]}"/>' for a, b in ((nodes[0], nodes[3]), (nodes[3], nodes[2]), (nodes[1], nodes[4]), (nodes[3], nodes[4]), (nodes[4], nodes[2]))]
        extra += [f'<circle class="node" cx="{x}" cy="{y}" r="{7 if i < 3 else 5}"/>' for i, (x, y) in enumerate(nodes)]
    d = "M" + " L".join(f"{x} {y}" for x, y in pts)
    return d, "".join(extra)

def trace_svg():
    out = []
    for i, kind in enumerate(("med", "game", "hw", "ai")):
        d, extra = seg_parts(kind)
        out.append(f'<g class="seg seg-{kind}" data-seg="{kind}" style="--i:{i}" transform="translate({i*SEG_W} 0)"><path class="line" d="{d}" pathLength="1"/><g class="bits">{extra}</g></g>')
    out += [f'<line class="tick" x1="{x}" x2="{x}" y1="16" y2="204"/>' for x in (300, 600, 900)]
    return "".join(out)

def glyph(kind):
    d, extra = seg_parts(kind)
    return f'<svg class="glyph" viewBox="0 20 300 180" aria-hidden="true"><path class="line" d="{d}"/>{extra}</svg>'

src = (ROOT / "src/index.src.html").read_text(encoding="utf-8")
src = src.replace("{{TRACE}}", trace_svg())
for k in ("med", "game", "hw", "ai"):
    src = src.replace("{{GLYPH:" + k + "}}", glyph(k))

# Ссылка на PDF Соглашения о резидентстве. Пока файла нет в public/docs/, вместо ссылки стоит пометка «добавим перед запуском».
import re as _re
AGREEMENT = ROOT / "public/docs/residency-agreement.pdf"
def agreement(m):
    text = m.group(1)
    if AGREEMENT.exists():
        kb_size = max(1, round(AGREEMENT.stat().st_size / 1024))
        return f'<a class="doc" href="/docs/residency-agreement.pdf" target="_blank" rel="noopener" type="application/pdf">{text}<small>PDF, {kb_size}\u00a0КБ</small></a>'
    return f'<span class="fill">{text} (файл добавим перед запуском)</span>'
src = _re.sub(r"\{\{AGREEMENT:([^}]+)\}\}", agreement, src)
src = _re.sub(r"\{\{AGREEMENT_TEXT:([^}]+)\}\}", lambda m: agreement(m) if AGREEMENT.exists() else m.group(1), src)
html = (src.replace("{{KB}}", kb.replace("</", "<\\/"))
           .replace("{{RULES}}", rules.replace("</", "<\\/"))
           .replace("{{ECG}}", ecg_path())
           .replace("{{PIXELS}}", pixel_scene()))
(ROOT / "public").mkdir(exist_ok=True)
(ROOT / "public/index.html").write_text(html, encoding="utf-8")

# Регистратура Офиса (/admin): тот же ЭКГ-след и пиксельный уровень на экране входа.
admin = (ROOT / "src/admin.src.html").read_text(encoding="utf-8")
(ROOT / "public/admin").mkdir(exist_ok=True)
(ROOT / "public/admin/index.html").write_text(admin.replace("{{TRACE}}", trace_svg()), encoding="utf-8")

js = ("// Сгенерировано scripts/build.py из lib/kb.md и lib/prompt.md. Не редактировать вручную.\n"
      f"export const KB = {json.dumps(kb, ensure_ascii=False)};\n"
      f"export const RULES = {json.dumps(rules, ensure_ascii=False)};\n"
      "export const SYSTEM_PROMPT = RULES + '\\n\\nБАЗА ЗНАНИЙ:\\n' + KB;\n")
(ROOT / "lib/kb.js").write_text(js, encoding="utf-8")

# Тексты 12 критериев MedTech и подписи значений формы: единый источник в src/index.src.html, админка читает их отсюда.
import re
crit = re.search(r"^const CRITERIA = (\[.*?^\]);", src, re.S | re.M)
labels = re.search(r"^const LABELS = (\{.*?\});$", src, re.M)
assert crit and labels, "CRITERIA или LABELS не найдены в src/index.src.html"
(ROOT / "lib/criteria.js").write_text(
    "// Сгенерировано scripts/build.py из src/index.src.html. Не редактировать вручную.\n"
    "// [ключ, название, подпись, варианты от самого зрелого (индекс 0) к начальному]\n"
    f"export const CRITERIA = {crit.group(1)};\n"
    f"export const LABELS = {labels.group(1)};\n", encoding="utf-8")
print("ok", len(html), "bytes")
