#!/usr/bin/env python3
"""A PDF of problems as they are now, laid out in the house style, to redraw
them from in ChemDraw:

    python3 tools/redraw_sheet.py Hard 1 10     writes local/redraw/Hard_1-10.pdf

Needs Pillow and reportlab (pip3 install pillow reportlab).
"""
import argparse
import json
import re
import sys
from pathlib import Path

try:
    from PIL import Image
    from reportlab.lib.pagesizes import letter, landscape
    from reportlab.lib.utils import ImageReader
    from reportlab.pdfgen import canvas
    from reportlab.platypus import Paragraph
    from reportlab.lib.styles import ParagraphStyle
    from reportlab.lib.colors import HexColor
except ImportError:
    sys.exit('Missing a library. Install with: pip3 install pillow reportlab')

from synthordle_data import ROOT, SETS

ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
ap.add_argument('set', choices=SETS)
ap.add_argument('first', type=int)
ap.add_argument('last', type=int)
ap.add_argument('--out', type=Path)
args = ap.parse_args()
SET = args.set
data = json.loads((ROOT / SET / 'reactions.json').read_text(encoding='utf-8'))
FIRST, LAST = max(args.first, 0), min(args.last, len(data['reactions']) - 1)
if FIRST > LAST:
    sys.exit(f'{SET} has problems 0 to {len(data["reactions"]) - 1}.')
OUT = args.out or ROOT / 'local' / 'redraw' / f'{SET}_{FIRST}-{LAST}.pdf'
OUT.parent.mkdir(parents=True, exist_ok=True)

W, H = landscape(letter)
M = 28
BOX, BAND_W, BAND_H = 116, 150, 58
INK, MUTED, FRAME = HexColor('#111827'), HexColor('#6B7280'), HexColor('#C8CCD2')
ref_style = ParagraphStyle('ref', fontName='Helvetica', fontSize=9.5, textColor=MUTED, leading=12)

def rgba(path):
    return Image.open(path).convert('RGBA')

def reagent_image(key):
    p = ROOT / SET / 'Reagents' / f'{key}.png'
    if not p.exists():
        return None
    im = rgba(p)
    w, h = im.size  # pictures carry a thin frame that the game crops off (see .face in wordle.css)
    im = im.crop((round(w * 3.42 / 106.84), round(h * 8.55 / 117.1), round(w * 103.42 / 106.84), round(h * 108.55 / 117.1)))
    return im   # untrimmed, so every reagent is drawn at the same scale

def draw_fit(c, im, x, y, w, h):
    s = min(w / im.width, h / im.height)
    dw, dh = im.width * s, im.height * s
    c.drawImage(ImageReader(im), x + (w - dw) / 2, y + (h - dh) / 2, dw, dh, mask='auto')

def arrow(c, x0, x1, y):
    c.setStrokeColor(INK); c.setFillColor(INK); c.setLineWidth(1.1)
    c.line(x0, y, x1 - 5, y)
    p = c.beginPath(); p.moveTo(x1, y); p.lineTo(x1 - 7, y + 3.2); p.lineTo(x1 - 7, y - 3.2); p.close()
    c.drawPath(p, fill=1, stroke=0)

def block(c, idx, top):
    r = data['reactions'][idx]
    keys = [s if isinstance(s, str) else s['key'] for s in r['sequence']]
    n = len(keys)
    names = ['sm'] + [f'int{i}' for i in range(n - 1)] + ['product']
    labels = ['Starting material'] + [f'Intermediate {i + 1}' for i in range(n - 1)] + ['Target']
    code = f'{SET}_{idx}'
    # header
    c.setFillColor(INK); c.setFont('Helvetica-Bold', 14)
    c.drawString(M, top - 14, f'{SET} {idx}')
    c.setFont('Helvetica', 9.5); c.setFillColor(MUTED)
    c.drawString(M + 70, top - 13, f'save as {code}.cdxml and {code}.pdf')
    ref = ' · '.join(x for x in [(r.get('reference') or '').strip(), (r.get('credit') or '').strip()] if x)
    if ref and not re.fullmatch(r'no reference', ref, re.I):
        para = Paragraph(ref, ref_style); pw, ph = para.wrap(W - 2 * M - 300, 30)
        para.drawOn(c, W - M - pw, top - 14)
    # scheme row
    gap = (W - 2 * M - (n + 1) * BOX) / n
    row_w = (n + 1) * BOX + n * gap
    x0 = (W - row_w) / 2
    box_top = top - 30 - BAND_H - 6
    box_bottom = box_top - BOX
    mid = box_bottom + BOX / 2
    for i, name in enumerate(names):
        x = x0 + i * (BOX + gap)
        c.setStrokeColor(FRAME); c.setLineWidth(0.8); c.rect(x, box_bottom, BOX, BOX)
        p = ROOT / SET / 'Reactions' / str(idx) / f'{name}.png'
        if p.exists():
            draw_fit(c, rgba(p), x + 5, box_bottom + 5, BOX - 10, BOX - 10)
        c.setFont('Helvetica', 8); c.setFillColor(MUTED)
        c.drawCentredString(x + BOX / 2, box_bottom - 11, labels[i])
        if i < n:
            ax0, ax1 = x + BOX + 5, x + BOX + gap - 5
            arrow(c, ax0, ax1, mid)
            im = reagent_image(keys[i])
            cx = (ax0 + ax1) / 2
            if im is not None:
                draw_fit(c, im, cx - BAND_W / 2, box_top + 4, BAND_W, BAND_H)
            else:
                c.setFont('Helvetica', 8); c.setFillColor(INK); c.drawCentredString(cx, box_top + 20, keys[i])
            c.setFont('Helvetica', 7); c.setFillColor(MUTED)
            c.drawCentredString(cx, mid - 12, f'step {i + 1}')
    return box_bottom - 24

c = canvas.Canvas(str(OUT), pagesize=(W, H))
c.setTitle(f'Synthordle {SET} {FIRST}-{LAST}: current images for redrawing')
ids = list(range(FIRST, LAST + 1))
for p in range(0, len(ids), 2):
    top = H - M
    c.setFont('Helvetica', 8); c.setFillColor(MUTED)
    c.drawRightString(W - M, M - 12, f'Synthordle {SET} {FIRST}–{LAST} · current images, for redrawing · page {p // 2 + 1}')
    for k, idx in enumerate(ids[p:p + 2]):
        if k:
            c.setStrokeColor(HexColor('#E5E7EB')); c.setLineWidth(0.6); c.line(M, top + 8, W - M, top + 8)
        top = block(c, idx, top) - 4
    c.showPage()
c.save()
print('wrote', OUT)
