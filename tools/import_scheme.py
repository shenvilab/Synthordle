#!/usr/bin/env python3
"""Turn one ChemDraw scheme into a Synthordle problem.

Draw the route left to right (starting material -> ... -> target), with the
conditions as text above or below each arrow. In ChemDraw save it twice:
    File > Save As > ChemDraw XML (.cdxml)
    File > Save As > PDF
then run, from the Synthordle folder:
    python3 tools/import_scheme.py path/to/scheme.cdxml --set Class --reference "..." --credit "..."

It writes <set>/Reactions/<id>/{sm,int0,...,product}.png, adds the problem to
<set>/reactions.json (with the arrow text as each step's paper's conditions),
and adds any reagent that has no picture yet to reagents.json as a typed label.
Use --dry-run to see what it would do without writing anything.

Needs Pillow (pip3 install pillow) and pdftoppm (brew install poppler).
"""

import argparse
import difflib
import json
import math
import re
import shutil
import subprocess
import sys
import tempfile
import xml.etree.ElementTree as ET
from pathlib import Path

try:
    from PIL import Image
except ImportError:
    sys.exit('Pillow is missing. Install it with: pip3 install pillow')

DPI = 300                   # matches the existing structure images
SCALE = DPI / 72            # ChemDraw coordinates are points
SEARCH_PT = 6               # slack around a molecule's box when cropping
PAD_PX = 8                  # transparent margin around each structure
MAX_STEPS = 4
REAGENT_SIZE = (902, 395)   # reagent pictures (see .face in wordle.css)
REAGENT_INNER = (902 / 1.0684, 395 / 1.171)
ROOT = Path(__file__).resolve().parent.parent


# --------------------------------------------------------------- reading --
def box(el):
    x0, y0, x1, y1 = map(float, el.attrib['BoundingBox'].split())
    return (min(x0, x1), min(y0, y1), max(x0, x1), max(y0, y1))


def union(boxes):
    boxes = list(boxes)
    return (min(b[0] for b in boxes), min(b[1] for b in boxes),
            max(b[2] for b in boxes), max(b[3] for b in boxes))


def centre(b):
    return ((b[0] + b[2]) / 2, (b[1] + b[3]) / 2)


def text_label(t):
    """A ChemDraw text box as a Synthordle label. Italic runs become *..*,
    superscript ^{..}, subscript _{..}; formula-style digits are left to the
    game, which subscripts digits after letters by itself."""
    out = []
    for run in t.iter('s'):
        text = run.text or ''
        face = int(run.attrib.get('face', '0'))
        formula = face & 96 == 96
        if face & 2 and text.strip():
            text = f'*{text}*'
        elif not formula and face & 64:
            text = f'^{{{text}}}'
        elif not formula and face & 32:
            text = f'_{{{text}}}'
        out.append(text)
    lines = [re.sub(r'\s+', ' ', line).strip() for line in ''.join(out).split('\n')]
    return '\n'.join(line for line in lines if line)


class Scheme:
    def __init__(self, path):
        root = ET.parse(path).getroot()
        self.bbox = box(root)
        page = root.find('page')
        self.molecules = {}   # id -> fragment boxes (one entry per drawn molecule)
        self.texts = {}       # id -> <t>
        self.arrows = {}      # id -> (tail, head)
        line_arrows = {}      # older files draw arrows as lines instead
        self.frames = []      # rectangles drawn around molecules
        self.owner = {}       # any nested id -> top-level object id
        for el in page:
            oid = el.attrib.get('id')
            if el.tag in ('group', 'fragment'):
                frags = [el] if el.tag == 'fragment' else self._group_fragments(el)
                if frags:
                    self.molecules[oid] = [box(f) for f in frags]
                for sub in el.iter():
                    if 'id' in sub.attrib:
                        self.owner[sub.attrib['id']] = oid
                for g in el.iter('graphic'):
                    if g.attrib.get('GraphicType') == 'Rectangle':
                        self.frames.append(box(g))
            elif el.tag == 't':
                self.texts[oid] = el
            elif el.tag == 'arrow':
                self.arrows[oid] = (self._point(el, 'Tail3D'), self._point(el, 'Head3D'))
            elif el.tag == 'graphic':
                kind = el.attrib.get('GraphicType')
                if kind == 'Rectangle':
                    self.frames.append(box(el))
                elif kind == 'Line' and el.attrib.get('ArrowType'):
                    head_x, head_y, tail_x, tail_y = map(float, el.attrib['BoundingBox'].split())
                    line_arrows[oid] = ((tail_x, tail_y), (head_x, head_y))
            if 'id' in el.attrib:
                self.owner.setdefault(oid, oid)
        if not self.arrows:
            self.arrows = line_arrows
        self.steps = self._steps_from_scheme(page) or self._steps_from_layout()

    @staticmethod
    def _group_fragments(group):
        """Molecules in a group (and groups inside it), but not the hidden
        fragments ChemDraw keeps inside abbreviations such as OAc."""
        found = []
        for child in group:
            if child.tag == 'fragment' and 'BoundingBox' in child.attrib:
                found.append(child)
            elif child.tag == 'group':
                found += Scheme._group_fragments(child)
        return found

    @staticmethod
    def _point(el, name):
        x, y, _ = map(float, el.attrib[name].split())
        return (x, y)

    def _ids(self, value):
        return [self.owner.get(i, i) for i in (value or '').split()]

    def _steps_from_scheme(self, page):
        """ChemDraw's own reaction-step records, when the scheme has them."""
        steps = []
        for st in page.iter('step'):
            reactants = [i for i in self._ids(st.attrib.get('ReactionStepReactants')) if i in self.molecules]
            products = [i for i in self._ids(st.attrib.get('ReactionStepProducts')) if i in self.molecules]
            if len(reactants) != 1 or len(products) != 1:
                raise SystemExit('Each arrow needs exactly one molecule before it and one after it. '
                                 'Move any extra structures onto the arrow as conditions.')
            steps.append({
                'from': reactants[0], 'to': products[0],
                'above': self._ids(st.attrib.get('ReactionStepObjectsAboveArrow')),
                'below': self._ids(st.attrib.get('ReactionStepObjectsBelowArrow')),
            })
        return self._chain(steps) if steps else None

    def _steps_from_layout(self):
        """Fallback: the molecule nearest each arrow's tail goes to the one
        nearest its head; text goes to the nearest arrow."""
        if not self.arrows:
            raise SystemExit('No arrows found in the scheme.')
        def nearest(point, ids):
            return min(ids, key=lambda i: math.dist(point, centre(union(self.molecules[i]))))
        steps = []
        for aid, (tail, head) in self.arrows.items():
            steps.append({'from': nearest(tail, self.molecules), 'to': nearest(head, self.molecules),
                          'arrow': (tail, head), 'above': [], 'below': []})
        for tid, t in self.texts.items():
            c = centre(box(t))
            step = min(steps, key=lambda s: math.dist(c, ((s['arrow'][0][0] + s['arrow'][1][0]) / 2,
                                                          (s['arrow'][0][1] + s['arrow'][1][1]) / 2)))
            (step['above'] if c[1] < step['arrow'][0][1] else step['below']).append(tid)
        return self._chain(steps)

    @staticmethod
    def _chain(steps):
        by_start = {s['from']: s for s in steps}
        targets = {s['to'] for s in steps}
        starts = [s for s in steps if s['from'] not in targets]
        if len(starts) != 1 or len(by_start) != len(steps):
            raise SystemExit('The arrows should make one straight route from starting material to target.')
        ordered, step = [], starts[0]
        while step:
            ordered.append(step)
            step = by_start.get(step['to'])
        if len(ordered) != len(steps):
            raise SystemExit('The arrows should make one straight route from starting material to target.')
        return ordered

    def molecule_order(self):
        return [self.steps[0]['from']] + [s['to'] for s in self.steps]

    def conditions(self, step):
        """The arrow's text, line by line as drawn."""
        parts = [text_label(self.texts[i]) for i in step['above'] + step['below'] if i in self.texts]
        return '\n'.join(p for p in parts if p)

    def drawn_reagents(self, step):
        return [i for i in step['above'] + step['below'] if i in self.molecules]


# ------------------------------------------------------------- rendering --
class Page:
    """The scheme's PDF at 300 dpi, addressed in ChemDraw coordinates."""

    def __init__(self, pdf, scheme):
        if not shutil.which('pdftoppm'):
            sys.exit('pdftoppm is missing. Install it with: brew install poppler')
        with tempfile.TemporaryDirectory() as tmp:
            subprocess.run(['pdftoppm', '-r', str(DPI), '-png', '-singlefile', str(pdf), f'{tmp}/page'], check=True)
            self.image = Image.open(f'{tmp}/page.png').convert('RGB')
        bx0, by0, bx1, by1 = scheme.bbox
        page_w, page_h = self.image.width / SCALE, self.image.height / SCALE
        # ChemDraw centres the drawing on the PDF page.
        self.ox = bx0 - (page_w - (bx1 - bx0)) / 2
        self.oy = by0 - (page_h - (by1 - by0)) / 2
        for f in scheme.frames:
            self._erase_frame(f)
        self._check(scheme)

    def _erase_frame(self, frame):
        """Boxes drawn around molecules are lighter than the structure, and
        can touch it. Along each side, whiten pixels of the box's own grey
        (or lighter) and leave the darker structure alone."""
        x0, y0, x1, y1 = self.px(frame)
        band = 9
        sides = [(x0 - band, y0 - band, x1 + band, y0 + band), (x0 - band, y1 - band, x1 + band, y1 + band),
                 (x0 - band, y0 - band, x0 + band, y1 + band), (x1 - band, y0 - band, x1 + band, y1 + band)]
        grey = self.image.convert('L')
        px = self.image.load()
        for sx0, sy0, sx1, sy1 in sides:
            sx0, sy0 = max(sx0, 0), max(sy0, 0)
            sx1, sy1 = min(sx1, self.image.width), min(sy1, self.image.height)
            if sx1 <= sx0 or sy1 <= sy0:
                continue
            values = sorted(v for v in flat(grey.crop((sx0, sy0, sx1, sy1))) if v < 250)
            if not values:
                continue
            frame_grey = values[len(values) // 2]  # the box line dominates its own band
            for y in range(sy0, sy1):
                for x in range(sx0, sx1):
                    if min(px[x, y]) >= frame_grey - 12:
                        px[x, y] = (255, 255, 255)

    def px(self, b):
        return (round((b[0] - self.ox) * SCALE), round((b[1] - self.oy) * SCALE),
                round((b[2] - self.ox) * SCALE), round((b[3] - self.oy) * SCALE))

    def _check(self, scheme):
        """Make sure the PDF is the same drawing as the .cdxml."""
        for boxes in scheme.molecules.values():
            if self.ink(union(boxes)) is None:
                sys.exit('The PDF does not line up with the .cdxml. Save both from the same ChemDraw file, '
                         'with nothing else on the page.')

    def ink(self, b):
        x0, y0, x1, y1 = self.px((b[0] - SEARCH_PT, b[1] - SEARCH_PT, b[2] + SEARCH_PT, b[3] + SEARCH_PT))
        region = self.image.crop((x0, y0, x1, y1))
        found = region.convert('L').point(lambda v: 255 if v < 250 else 0).getbbox()
        if not found:
            return None
        return region.crop(found)

    def structure(self, boxes):
        crop = self.ink(union(boxes))
        canvas = Image.new('RGB', (crop.width + 2 * PAD_PX, crop.height + 2 * PAD_PX), 'white')
        canvas.paste(crop, (PAD_PX, PAD_PX))
        return transparent(canvas)

    def reagent(self, boxes):
        """A structure drawn over an arrow, sized like the reagent pictures."""
        crop = self.ink(union(boxes))
        fit = min(REAGENT_INNER[0] * 0.9 / crop.width, REAGENT_INNER[1] * 0.9 / crop.height, 1)
        crop = crop.resize((round(crop.width * fit), round(crop.height * fit)), Image.LANCZOS)
        canvas = Image.new('RGB', REAGENT_SIZE, 'white')
        canvas.paste(crop, ((REAGENT_SIZE[0] - crop.width) // 2, (REAGENT_SIZE[1] - crop.height) // 2))
        return transparent(canvas)


def flat(img):
    return img.get_flattened_data() if hasattr(img, 'get_flattened_data') else img.getdata()


def transparent(rgb):
    """White becomes transparent; anti-aliased edges keep their colour."""
    out = Image.new('RGBA', rgb.size)
    pixels = []
    for r, g, b in flat(rgb):
        a = 255 - min(r, g, b)
        if a == 0:
            pixels.append((0, 0, 0, 0))
        else:
            k = 255 / a
            pixels.append((max(0, round(255 - (255 - r) * k)), max(0, round(255 - (255 - g) * k)),
                           max(0, round(255 - (255 - b) * k)), a))
    out.putdata(pixels)
    return out.quantize(colors=64, method=Image.FASTOCTREE)


# ---------------------------------------------------------------- output --
def reagent_key(label):
    return re.sub(r'[^A-Za-z0-9]', '', label.replace('*', ''))


def existing_pictures(root, own_set):
    """Reagent pictures by lower-case name -> file, own set first."""
    found = {}
    for s in [own_set] + [s for s in ('Hard', 'Easy', 'Class') if s != own_set]:
        for p in sorted((root / s / 'Reagents').glob('*.png')):
            found.setdefault(p.stem.lower(), p)
    return found


def similar_pictures(key, pictures, limit=3):
    """Existing picture names that look like the same reagent, so the same
    reagent doesn't end up on the keyboard twice under different names."""
    k = key.lower()
    scored = []
    for name, path in pictures.items():
        ratio = difflib.SequenceMatcher(None, k, name).ratio()
        if name in k or k in name:
            ratio = max(ratio, 0.8)
        if ratio >= 0.6:
            scored.append((ratio, path.stem))
    return [stem for _, stem in sorted(scored, reverse=True)[:limit]]


def array_spans(text, key):
    """Character spans of the elements of the top-level array `key` in a
    JSON file, so an entry can be added or replaced without reformatting."""
    start = text.index('[', text.index(f'"{key}"'))
    spans, depth, in_str, esc, elem = [], 0, False, False, None
    for i in range(start, len(text)):
        ch = text[i]
        if in_str:
            if esc:
                esc = False
            elif ch == '\\':
                esc = True
            elif ch == '"':
                in_str = False
            continue
        if ch == '"':
            in_str = True
            if depth == 1 and elem is None:
                elem = i
        elif ch in '[{':
            if depth == 1 and elem is None:
                elem = i
            depth += 1
        elif ch in ']}':
            depth -= 1
            if depth == 1 and elem is not None and ch == '}':
                spans.append((elem, i + 1))
                elem = None
            if depth == 0:
                return start, i, spans
    raise ValueError(f'"{key}" array not closed')


def format_reaction(entry):
    lines = ['    {', f'      "ID": {json.dumps(entry["ID"])},', '      "sequence": [']
    seq = [f'        {json.dumps(step, ensure_ascii=False)}' for step in entry['sequence']]
    lines.append(',\n'.join(seq))
    lines += ['      ],', f'      "reference": {json.dumps(entry["reference"], ensure_ascii=False)},',
              f'      "credit": {json.dumps(entry["credit"], ensure_ascii=False)}', '    }']
    return '\n'.join(lines)


def write_reaction(path, entry, index):
    text = path.read_text(encoding='utf-8')
    count = len(json.loads(text)['reactions'])
    start, end, spans = array_spans(text, 'reactions')
    block = format_reaction(entry)
    if index < count:
        a, b = spans[index]
        text = text[:a] + block.strip() + text[b:]
    else:
        body = text[start + 1:end].rstrip()
        sep = ',\n' if spans else '\n'
        text = text[:start + 1] + body + sep + block + '\n  ' + text[end:]
    json.loads(text)  # still valid
    path.write_text(text, encoding='utf-8')


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('cdxml', type=Path)
    ap.add_argument('pdf', type=Path, nargs='?', help='defaults to the .cdxml name with .pdf')
    ap.add_argument('--set', default='Class', choices=['Hard', 'Easy', 'Class'])
    ap.add_argument('--id', type=int, help='problem number to write or replace (default: next free)')
    ap.add_argument('--reference', help='HTML allowed, e.g. "<i>Nat. Chem.</i> <b>2015</b>, <i>7</i>, 604"')
    ap.add_argument('--credit', help='who submitted it (re-importing keeps the current reference and credit)')
    ap.add_argument('--keys', help='comma-separated reagent key for each step, to use instead of the arrow text')
    ap.add_argument('--root', type=Path, default=ROOT, help='Synthordle folder (default: this one)')
    ap.add_argument('--dry-run', action='store_true')
    args = ap.parse_args()

    pdf = args.pdf or args.cdxml.with_suffix('.pdf')
    if not pdf.exists():
        sys.exit(f'Missing {pdf.name}: save the same scheme as a PDF next to the .cdxml.')
    scheme = Scheme(args.cdxml)
    steps = scheme.steps
    if len(steps) > MAX_STEPS:
        sys.exit(f'{len(steps)} steps found; Synthordle takes up to {MAX_STEPS}.')
    keys = [k.strip() for k in args.keys.split(',')] if args.keys else None
    if keys and len(keys) != len(steps):
        sys.exit(f'--keys has {len(keys)} entries but the scheme has {len(steps)} steps.')

    set_dir = args.root / args.set
    reactions_path = set_dir / 'reactions.json'
    existing = json.loads(reactions_path.read_text(encoding='utf-8'))['reactions']
    count = len(existing)
    index = count if args.id is None else args.id
    if index > count:
        sys.exit(f'{args.set} has {count} problems; use --id {count} or lower.')
    if index < count and not keys:
        # Re-importing a problem: keep its reagent keys, so its pictures and
        # any review-sheet rows still apply. --keys changes them.
        old = [s if isinstance(s, str) else s['key'] for s in existing[index]['sequence']]
        if len(old) == len(steps):
            keys = old
            print('Keeping the problem\'s current reagent keys (use --keys to change them).')
    page = Page(pdf, scheme)

    pictures = existing_pictures(args.root, args.set)
    dictionary_path = args.root / 'reagents.json'
    dictionary = json.loads(dictionary_path.read_text(encoding='utf-8')) if dictionary_path.exists() else \
        {'sheet': '', 'keysTab': 'Reagent keys', 'stepsTab': 'Steps', 'reagents': {}}
    sequence, new_labels, new_pictures, copies = [], {}, {}, {}
    for n, step in enumerate(steps):
        lines = scheme.conditions(step)
        note = lines.replace('\n', ' ')   # line breaks were only there to fit the arrow
        drawn = scheme.drawn_reagents(step)
        key = keys[n] if keys else reagent_key(note) or f'{args.set[0]}{index}_step{n + 1}'
        if key.lower() in pictures:                          # reuse the existing picture
            picture = pictures[key.lower()]
            key = picture.stem
            if picture.parent != set_dir / 'Reagents':
                copies[key] = picture                        # from another set: copy it over
        elif drawn:
            new_pictures[key] = page.reagent([b for i in drawn for b in scheme.molecules[i]])
        elif key not in dictionary['reagents']:
            new_labels[key] = {'label': key if keys else lines or key}  # shown as typed text
        sequence.append({'key': key, 'note': note} if note else key)

    names = ['sm'] + [f'int{i}' for i in range(len(steps) - 1)] + ['product']
    images = {name: page.structure(scheme.molecules[mid]) for name, mid in zip(names, scheme.molecule_order())}
    previous = existing[index] if index < count else {}
    entry = {'ID': str(index), 'sequence': sequence,
             'reference': args.reference if args.reference is not None else previous.get('reference', ''),
             'credit': args.credit if args.credit is not None else previous.get('credit', '')}

    print(f'{args.set} #{index} ({"replaces existing" if index < count else "new"}), {len(steps)} steps')
    for n, step in enumerate(sequence, 1):
        key = step['key'] if isinstance(step, dict) else step
        how = ('new picture' if key in new_pictures else 'new typed label' if key in new_labels
               else f'picture copied from {copies[key].parent.parent.name}' if key in copies
               else 'existing picture' if key.lower() in pictures else 'label already in reagents.json')
        note = step.get('note', '') if isinstance(step, dict) else ''
        print(f'  step {n}: {key:<28} [{how}]  {note}')
        if key in new_labels:
            close = similar_pictures(key, pictures)
            if close:
                print(f'          similar existing pictures: {", ".join(close)} (reuse one with --keys)')
    for name, img in images.items():
        print(f'  {name}.png  {img.width} x {img.height}')
    if args.dry_run:
        print('Dry run: nothing written.')
        return

    out_dir = set_dir / 'Reactions' / str(index)
    out_dir.mkdir(parents=True, exist_ok=True)
    for name, img in images.items():
        img.save(out_dir / f'{name}.png', optimize=True)
    (set_dir / 'Reagents').mkdir(exist_ok=True)
    for key, img in new_pictures.items():
        img.save(set_dir / 'Reagents' / f'{key}.png', optimize=True)
    for key, picture in copies.items():
        shutil.copyfile(picture, set_dir / 'Reagents' / picture.name)
    if new_labels:
        dictionary['reagents'].update(new_labels)
        dictionary_path.write_text(json.dumps(dictionary, indent=2, ensure_ascii=False) + '\n', encoding='utf-8')
    write_reaction(reactions_path, entry, index)
    print(f'Written. Check it with: python3 -m http.server 8000, then open the {args.set} problem in the game.')


if __name__ == '__main__':
    main()
