#!/usr/bin/env python3
"""Turn ChemDraw schemes into Synthordle problems.

House style: the route left to right (starting material -> intermediates ->
target), a gray box around every structure, the conditions as text over each
arrow, nothing else on the page. Save each scheme twice from ChemDraw, with
the problem in the file name:
    File > Save As > ChemDraw XML   Hard_12.cdxml
    File > Save As > PDF            Hard_12.pdf
then, from the Synthordle folder:
    python3 tools/import_scheme.py local/schemes            (every file in a folder)
    python3 tools/import_scheme.py local/schemes/Hard_12.cdxml --reference "..." --credit "..."

For each problem it writes <set>/Reactions/<id>/{sm,int0,...,product}.png and
the problem in <set>/reactions.json, with each arrow's text as that step's
paper's conditions. Each step's tile is the arrow text as typed text; arrow
text that matches an existing tile (ignoring case, spaces and punctuation)
reuses that tile, so the same reagent isn't added twice. Merge and categorise
tiles with tools/reagent_tiles.py. Use --dry-run to look before writing.

Needs Pillow (pip3 install pillow) and pdftoppm (brew install poppler).
"""

import argparse
import difflib
import html
import itertools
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

from synthordle_data import (HEAT_TILE, ROOT, SETS, converted, find_key, is_heat, load_dictionary, load_set,
                             normalize, pictures, pinned, save_dictionary, save_set, step_key)

DPI = 300                   # matches the existing structure images
SCALE = DPI / 72            # ChemDraw coordinates are points
SEARCH_PT = 6               # slack around a molecule's box when cropping
PAD_PX = 8                  # transparent margin around each structure (no box drawn)
BOX_PT = (232.85, 230.06)   # the template's gray box (its line is erased), so every
                            # structure image is the same size and scale
MAX_STEPS = 4
REAGENT_SIZE = (902, 395)   # reagent pictures (see .face in wordle.css)
REAGENT_INNER = (902 / 1.0684, 395 / 1.171)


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
            lead, core, trail = re.match(r'(\s*)(.*?)(\s*)$', text, re.S).groups()
            text = f'{lead}*{core}*{trail}'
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
        self.labels = {}      # id -> (text, box) for reagents typed as chemical labels
        self.texts = {}       # id -> <t>
        self.arrows = {}      # id -> (tail, head)
        line_arrows = {}      # older files draw arrows as lines instead
        self.owner = {}       # any nested id -> the molecule (or object) it belongs to
        self.framed = {}      # molecule id -> its gray box
        # Gray boxes, wherever they are (on the page or inside groups).
        self.frames = [box(g) for g in page.iter('graphic') if g.attrib.get('GraphicType') == 'Rectangle']
        for el in page:
            if el.tag in ('group', 'fragment'):
                self._add_molecules(el)
        # Text and arrows, on the page or inside groups (but not atom labels,
        # which live inside fragments).
        containers = [page] + [g for g in page.iter('group')]
        for container in containers:
            for el in container:
                oid = el.attrib.get('id')
                if el.tag == 't':
                    self.texts[oid] = el
                elif el.tag == 'arrow':
                    self.arrows[oid] = (self._point(el, 'Tail3D'), self._point(el, 'Head3D'))
                elif el.tag == 'graphic' and el.attrib.get('GraphicType') == 'Line' and el.attrib.get('ArrowType'):
                    head_x, head_y, tail_x, tail_y = map(float, el.attrib['BoundingBox'].split())
                    line_arrows[oid] = ((tail_x, tail_y), (head_x, head_y))
                if oid:
                    self.owner.setdefault(oid, oid)
        if not self.arrows:
            self.arrows = line_arrows
        self.steps = self._steps_from_scheme(page) or self._steps_from_layout()

    def _add_molecules(self, el):
        """One molecule per gray box; a structure without a box is its own
        molecule; a fragment that is only a label (MeLi, NaBH4) is text. A
        group holding several boxes (everything grouped to line it up) is
        split up the same way."""
        frags = [el] if el.tag == 'fragment' else self._group_fragments(el)
        found = set()
        cluster = {}
        for f in frags:
            fid = f.attrib['id']
            text = self._label_text(f)
            if text:
                self.labels[fid] = (text, box(f))
                self.molecules[fid] = [box(f)]
                mid = fid
            else:
                frame = self._frame_around(centre(box(f)))
                key = frame or fid
                mid = cluster.setdefault(key, fid)
                self.molecules.setdefault(mid, []).append(box(f))
                if frame:
                    self.framed[mid] = frame
            found.add(mid)
            for sub in f.iter():
                if 'id' in sub.attrib:
                    self.owner[sub.attrib['id']] = mid
        if len(found) == 1:
            self.owner[el.attrib['id']] = found.pop()   # the group is just this molecule

    def _frame_around(self, point):
        around = [f for f in self.frames if f[0] <= point[0] <= f[2] and f[1] <= point[1] <= f[3]]
        return min(around, key=lambda f: (f[2] - f[0]) * (f[3] - f[1])) if around else None

    @staticmethod
    def _label_text(el):
        """The text of a fragment that is only labels, with no bonds drawn."""
        if el.tag != 'fragment' or el.find('b') is not None or 'BoundingBox' not in el.attrib:
            return ''
        nodes = el.findall('n')
        if not nodes or any(n.find('t') is None for n in nodes):
            return ''
        nodes.sort(key=lambda n: tuple(float(v) for v in n.attrib.get('p', '0 0').split()[::-1]))
        return ' '.join(text_label(n.find('t')) for n in nodes)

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
                return None   # e.g. everything grouped together: work it out from the layout
            steps.append({
                'from': reactants[0], 'to': products[0],
                'above': self._ids(st.attrib.get('ReactionStepObjectsAboveArrow')),
                'below': self._ids(st.attrib.get('ReactionStepObjectsBelowArrow')),
            })
        return self._chain(steps) if steps else None

    def _steps_from_layout(self):
        """From positions: the boxed molecule nearest each arrow's tail goes to
        the one nearest its head; text, labels and unboxed structures go to the
        nearest arrow, above or below it."""
        if not self.arrows:
            raise SystemExit('No arrows found in the scheme.')
        structures = [i for i in self.molecules if i not in self.labels]
        ends = [i for i in structures if i in self.framed] or structures
        def nearest(point):
            return min(ends, key=lambda i: math.dist(point, centre(union(self.molecules[i]))))
        steps = []
        for aid, (tail, head) in self.arrows.items():
            steps.append({'from': nearest(tail), 'to': nearest(head), 'arrow': (tail, head), 'above': [], 'below': []})
        on_arrows = ([(tid, box(t)) for tid, t in self.texts.items()]
                     + [(i, b) for i, (_, b) in self.labels.items()]
                     + [(i, union(self.molecules[i])) for i in structures if i not in ends])
        for oid, b in on_arrows:
            c = centre(b)
            step = min(steps, key=lambda s: math.dist(c, ((s['arrow'][0][0] + s['arrow'][1][0]) / 2,
                                                          (s['arrow'][0][1] + s['arrow'][1][1]) / 2)))
            (step['above'] if c[1] < step['arrow'][0][1] else step['below']).append(oid)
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

    def frame_of(self, mid):
        """The gray box drawn around a molecule, if there is one."""
        return self.framed.get(mid) or self._frame_around(centre(union(self.molecules[mid])))

    def molecule_order(self):
        return [self.steps[0]['from']] + [s['to'] for s in self.steps]

    def conditions(self, step):
        """The arrow's text, line by line as drawn, top to bottom."""
        parts = []
        for i in step['above'] + step['below']:
            if i in self.texts:
                parts.append((box(self.texts[i]), text_label(self.texts[i])))
            elif i in self.labels:
                parts.append((self.labels[i][1], self.labels[i][0]))
        parts.sort(key=lambda p: (round(p[0][1]), p[0][0]))
        return '\n'.join(text for _, text in parts if text)

    def drawn_reagents(self, step):
        """Structures drawn on the arrow (not typed labels)."""
        return [i for i in step['above'] + step['below'] if i in self.molecules and i not in self.labels]

    def condition_boxes(self, step):
        """Everything on the arrow, for a picture of it."""
        found = []
        for i in step['above'] + step['below']:
            if i in self.texts:
                found.append(box(self.texts[i]))
            elif i in self.molecules:
                found += self.molecules[i]
        return found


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
        self.original = self.image.copy()        # the whole scheme, boxes and all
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

    def ink(self, b, slack=SEARCH_PT):
        x0, y0, x1, y1 = self.px((b[0] - slack, b[1] - slack, b[2] + slack, b[3] + slack))
        region = self.image.crop((x0, y0, x1, y1))
        found = region.convert('L').point(lambda v: 255 if v < 250 else 0).getbbox()
        if not found:
            return None
        return region.crop(found)

    def structure(self, boxes, frame=None):
        """With a gray box: the inside of the box, always the same size, so
        structures keep the scale they were drawn at. Without one: cropped
        tight around the structure."""
        if frame:
            cx, cy = centre(frame)
            w, h = round(BOX_PT[0] * SCALE), round(BOX_PT[1] * SCALE)
            x0 = round((cx - BOX_PT[0] / 2 - self.ox) * SCALE)
            y0 = round((cy - BOX_PT[1] / 2 - self.oy) * SCALE)
            return transparent(self.image.crop((x0, y0, x0 + w, y0 + h)))
        crop = self.ink(union(boxes))
        canvas = Image.new('RGB', (crop.width + 2 * PAD_PX, crop.height + 2 * PAD_PX), 'white')
        canvas.paste(crop, (PAD_PX, PAD_PX))
        return transparent(canvas)

    def full_scheme(self):
        """The whole scheme as drawn, for the end of the game."""
        img = self.original
        found = img.convert('L').point(lambda v: 255 if v < 250 else 0).getbbox()
        if found:
            pad = round(4 * SCALE)
            img = img.crop((max(found[0] - pad, 0), max(found[1] - pad, 0),
                            min(found[2] + pad, img.width), min(found[3] + pad, img.height)))
        img = img.resize((img.width // 2, img.height // 2), Image.LANCZOS)   # 150 dpi
        return img.quantize(colors=64, method=Image.MEDIANCUT)              # on white, gray boxes kept

    def reagent(self, boxes):
        """A structure drawn over an arrow, sized like the reagent pictures."""
        crop = self.ink(union(boxes), slack=2)   # tight, so the arrow below stays out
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
def similar_keys(key, candidates, limit=3):
    """Other tiles that look like the same reagent."""
    k = normalize(key)
    scored = []
    for other in candidates:
        o = normalize(other)
        if not o or other == key:
            continue
        ratio = difflib.SequenceMatcher(None, k, o).ratio()
        if len(o) >= 4 and len(k) >= 4 and (o in k or k in o):
            ratio = max(ratio, 0.8)
        if ratio >= 0.62:
            scored.append((ratio, other))
    return [name for _, name in sorted(scored, reverse=True)[:limit]]


def match_picture(text, picture_files):
    """An existing reagent picture named after this arrow text: the same
    reagents run together in any order ("DMAP, Et3N, Ms2O" -> Ms2ODMAPEt3N,
    "LDA; CBr4" -> LDACBr4). Returns its key, or None."""
    by_name = {normalize(p.stem): p.stem for p in picture_files.values()}
    whole = normalize(text)
    if not whole:
        return None
    if whole in by_name:
        return by_name[whole]
    tokens = [t for t in (normalize(t) for t in re.split(r'[,;/\n]|\s+', text)) if t]
    if len(tokens) > 6:
        return None
    for variant in {tuple(tokens), tuple(t for t in tokens if t not in ('then', 'aq'))}:
        for order in itertools.permutations(variant):
            if ''.join(order) in by_name:
                return by_name[''.join(order)]
    return None


def problem_files(paths, set_name):
    """(cdxml, set, id or None) for each file, or each Hard_12.cdxml-style
    file in a folder. The set and number come from the file name when they
    can, otherwise from --set and the next free number."""
    jobs = []
    for path in paths:
        files = sorted(path.glob('*.cdxml'), key=lambda p: [int(t) if t.isdigit() else t.lower()
                                                            for t in re.split(r'(\d+)', p.stem)]) \
            if path.is_dir() else [path]
        for f in files:
            m = re.fullmatch(r'(hard|easy|class)[ _-]*(\d+)', f.stem, re.I)
            if m:
                jobs.append((f, m.group(1).capitalize(), int(m.group(2))))
            elif path.is_dir():
                print(f'Skipping {f.name}: name it like Hard_12.cdxml or Class_3.cdxml.')
            else:
                jobs.append((f, set_name, None))
    return jobs


def import_problem(cdxml, set_name, index, args, dictionary, picture_files, keys=None):
    """Imports one scheme. Returns a summary for the review page."""
    pdf = cdxml.with_suffix('.pdf')
    if not pdf.exists():
        raise SystemExit(f'missing {pdf.name}: save the same scheme as a PDF next to the .cdxml')
    scheme = Scheme(cdxml)
    steps = scheme.steps
    if len(steps) > MAX_STEPS:
        raise SystemExit(f'{len(steps)} steps found; Synthordle takes up to {MAX_STEPS}')
    if keys and len(keys) != len(steps):
        raise SystemExit(f'--keys has {len(keys)} entries but the scheme has {len(steps)} steps')

    data = load_set(args.root, set_name)
    if data is None:
        raise SystemExit(f'{set_name}/reactions.json not found')
    count = len(data['reactions'])
    index = count if index is None else index
    if index > count:
        raise SystemExit(f'{set_name} has {count} problems, so the next one is {set_name}_{count}')
    previous = data['reactions'][index] if index < count else {}
    old_steps = previous.get('sequence', []) if len(previous.get('sequence', [])) == len(steps) else []
    pins = {n: step_key(s) for n, s in enumerate(old_steps) if pinned(s)}   # tiles chosen by hand
    if previous and not keys and not args.retype:
        # Re-importing a problem keeps its current tiles, so the keyboard
        # stays as it is; only the images and conditions change.
        old = [step_key(s) for s in previous['sequence']]
        if len(old) == len(steps):
            keys = old
        else:
            print(f'  {set_name} #{index} had {len(old)} steps and the scheme has {len(steps)}: '
                  'matching tiles from the arrow text instead')
    page = Page(pdf, scheme)
    set_dir = args.root / set_name

    sequence, rows, copies, new_pictures = [], [], {}, {}
    for n, step in enumerate(steps):
        lines = scheme.conditions(step)
        note = lines.replace('\n', ' ').strip(' ,;')   # line breaks were only there to fit the arrow
        drawn = scheme.drawn_reagents(step)
        how = ''
        if n in pins and not args.keys:
            key, how = pins[n], 'chosen by hand'
        elif keys:
            key = keys[n]
        elif HEAT_TILE in dictionary['reagents'] and is_heat(note):
            key, how = HEAT_TILE, 'heating only'
        else:
            key = find_key(note, dictionary) or match_picture(note, picture_files) or ''
            how = 'matches an existing tile' if key else ''
            if not key and drawn:
                key = f'{set_name[0]}{index}_step{n + 1}'   # a picture of what's drawn on the arrow
        if not key:
            # A reagent the game hasn't seen as typed text. Typed tiles get
            # lower-case keys, so an old picture with a similar name (mCPBA)
            # keeps showing in problems that haven't been redrawn yet.
            key = normalize(note) or f'{set_name[0].lower()}{index}step{n + 1}'
            taken = set(dictionary['reagents']) | {p.stem for p in picture_files.values()}
            base, k = key, 2
            while key in taken:
                key, k = f'{base}{k}', k + 1
        entry = dictionary['reagents'].get(key)
        typed = bool(entry and entry.get('label'))
        picture = picture_files.get(key.lower())
        if picture and not typed:                      # keep the picture the keyboard already has
            key, how = picture.stem, how or 'existing picture'
            if picture.parent != set_dir / 'Reagents':
                copies[key] = picture
                how = f'picture copied from {picture.parent.parent.name}'
        elif drawn and not typed:
            new_pictures[key] = page.reagent(scheme.condition_boxes(step))
            how = 'new picture (structure drawn on the arrow)'
        elif entry is None:
            dictionary['reagents'][key] = {'label': lines or key, 'category': '', 'written': [note] if note else []}
            how = 'new typed tile'
        else:
            if note and note not in entry.setdefault('written', []):
                entry['written'].append(note)          # remember how this paper wrote it
            how = how or 'existing tile'
            image = entry.get('image')
            if image and not (set_dir / 'Reagents' / f'{image}.png').exists() and image.lower() in picture_files:
                copies[image] = picture_files[image.lower()]   # its picture, from another set
        step_entry = {'key': key, 'note': note} if note else {'key': key}
        if n in pins and key == pins[n]:
            step_entry['pinned'] = True
        sequence.append(step_entry if len(step_entry) > 1 else key)
        rows.append({'step': n + 1, 'key': key, 'note': note, 'how': how})

    names = ['sm'] + [f'int{i}' for i in range(len(steps) - 1)] + ['product']
    images, warnings = {}, []
    for name, mid in zip(names, scheme.molecule_order()):
        frame = scheme.frame_of(mid)
        images[name] = page.structure(scheme.molecules[mid], frame)
        if frame is None:
            warnings.append(f'{name}: no gray box, so it was cropped tight and may look a different size')
        else:
            cx, cy = centre(frame)
            x0, y0, x1, y1 = union(scheme.molecules[mid])
            if x0 < cx - BOX_PT[0] / 2 or x1 > cx + BOX_PT[0] / 2 or y0 < cy - BOX_PT[1] / 2 or y1 > cy + BOX_PT[1] / 2:
                warnings.append(f'{name}: sticks out of its gray box, so its edge was cut off; shrink it to fit')
    images['scheme'] = page.full_scheme()
    entry = {'ID': str(index), 'sequence': sequence,
             'reference': args.reference if args.reference is not None else previous.get('reference', ''),
             'credit': args.credit if args.credit is not None else previous.get('credit', ''),
             'scheme': True}

    print(f'{set_name} #{index} ({"replaces existing" if previous else "new"}), {len(steps)} steps')
    others = list(dictionary['reagents']) + [p.stem for p in picture_files.values()]
    for row in rows:
        print(f'  step {row["step"]}: {row["key"]:<28} [{row["how"]}]  {row["note"]}')
        if row['how'] == 'new typed tile':
            close = similar_keys(row['key'], others)
            if close:
                row['similar'] = close
                print(f'          looks like: {", ".join(close)} (merge them in the tiles workbook)')
    for w in warnings:
        print(f'  ! {w}')
    if not args.dry_run:
        out_dir = set_dir / 'Reactions' / str(index)
        out_dir.mkdir(parents=True, exist_ok=True)
        for name, img in images.items():
            img.save(out_dir / f'{name}.png', optimize=True)
        (set_dir / 'Reagents').mkdir(exist_ok=True)
        for key, img in new_pictures.items():
            img.save(set_dir / 'Reagents' / f'{key}.png', optimize=True)
        for key, picture in copies.items():
            shutil.copyfile(picture, set_dir / 'Reagents' / picture.name)
        if index < count:
            data['reactions'][index] = entry
        else:
            data['reactions'].append(entry)
        save_set(args.root, set_name, data)
        save_dictionary(args.root, dictionary)
    return {'set': set_name, 'id': index, 'reference': entry['reference'], 'rows': rows, 'names': names,
            'warnings': warnings}


def italics(text):
    return re.sub(r'\*([^*]+)\*', r'<i>\1</i>', text)


def write_review(root, done, failed):
    """local/import-review.html: every imported problem, to check by eye."""
    out = root / 'local' / 'import-review.html'
    out.parent.mkdir(exist_ok=True)
    esc = html.escape
    parts = ['<!doctype html><meta charset="utf-8"><title>Import review</title><style>'
             'body{font:14px -apple-system,Arial,sans-serif;margin:24px;color:#1f2937}'
             'section{border-top:1px solid #e5e7eb;padding:16px 0}h2{font-size:16px;margin:0 0 8px}'
             '.row{display:flex;gap:12px;align-items:center;flex-wrap:wrap}.row img{height:120px}'
             'table{border-collapse:collapse;margin-top:8px}td{padding:3px 12px 3px 0;vertical-align:top}'
             '.how{color:#6b7280;font-weight:400}.warn{color:#b42318}</style>',
             f'<h1>Import review</h1><p>{len(done)} imported, {len(failed)} not imported.</p>']
    for name, reason in failed:
        parts.append(f'<p class="warn">{esc(name)}: {esc(reason)}</p>')
    for p in done:
        imgs = ''.join(f'<img src="../{p["set"]}/Reactions/{p["id"]}/{n}.png" alt="{n}">' for n in p['names'])
        rows = ''.join(
            f'<tr><td>Step {r["step"]}</td><td><b>{esc(r["key"])}</b></td><td>{italics(esc(r["note"]))}</td>'
            f'<td class="how">{esc(r["how"])}</td>'
            f'<td class="warn">{esc("looks like " + ", ".join(r["similar"])) if r.get("similar") else ""}</td></tr>'
            for r in p['rows'])
        notes = ''.join(f'<p class="warn">{esc(w)}</p>' for w in p.get('warnings', []))
        parts.append(f'<section><h2>{p["set"]} #{p["id"]} <span class="how">{p["reference"]}</span></h2>'
                     f'<div class="row">{imgs}</div>{notes}<table>{rows}</table></section>')
    out.write_text('\n'.join(parts), encoding='utf-8')
    return out


def progress(root):
    lines = []
    for name in SETS:
        data = load_set(root, name)
        if data and data['reactions']:
            todo = [f'{name[0]}{i}' for i, r in enumerate(data['reactions']) if not converted(r)]
            done = len(data['reactions']) - len(todo)
            lines.append(f'  {name}: {done} of {len(data["reactions"])} from ChemDraw'
                         + (f'; still to draw: {", ".join(todo)}' if todo else ''))
    return '\n'.join(lines)


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('paths', type=Path, nargs='+', help='.cdxml files, or folders of Hard_12.cdxml-style files')
    ap.add_argument('--set', default='Class', choices=SETS, help='for a file not named like Hard_12.cdxml')
    ap.add_argument('--id', type=int, help='problem number for a single file (default: from its name, or next free)')
    ap.add_argument('--reference', help='HTML allowed, e.g. "<i>Nat. Chem.</i> <b>2015</b>, <i>7</i>, 604"')
    ap.add_argument('--credit', help='who submitted it (re-importing keeps the current reference and credit)')
    ap.add_argument('--keys', help='comma-separated tile key for each step, instead of matching the arrow text')
    ap.add_argument('--retype', action='store_true',
                    help="re-importing: replace the problem's current tiles with ones matched from the arrow text")
    ap.add_argument('--root', type=Path, default=ROOT, help='Synthordle folder (default: this one)')
    ap.add_argument('--dry-run', action='store_true', help='show what would happen without writing anything')
    args = ap.parse_args()

    jobs = problem_files(args.paths, args.set)
    if not jobs:
        sys.exit('No .cdxml files found.')
    if len(jobs) > 1 and (args.id is not None or args.keys or args.reference or args.credit):
        sys.exit('--id, --keys, --reference and --credit are for one file at a time.')
    keys = [k.strip() for k in args.keys.split(',')] if args.keys else None
    dictionary = load_dictionary(args.root)
    picture_files = pictures(args.root)
    done, failed = [], []
    for cdxml, set_name, index in jobs:
        try:
            done.append(import_problem(cdxml, set_name, args.id if args.id is not None else index,
                                       args, dictionary, picture_files, keys))
        except SystemExit as err:
            failed.append((cdxml.name, str(err)))
            print(f'{cdxml.name}: not imported: {err}')
    if args.dry_run:
        print('Dry run: nothing written.')
        return
    if done:
        print(f'\nCheck the crops: {write_review(args.root, done, failed)}')
        print('Then look at it in the game: python3 -m http.server 8000')
    print(progress(args.root))
    if failed:
        sys.exit(1)


if __name__ == '__main__':
    main()
