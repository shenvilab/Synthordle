#!/usr/bin/env python3
"""Tidy the reagent tiles: merge duplicates and give each one a category.

    python3 tools/reagent_tiles.py export    writes local/reagent-tiles.xlsx
    python3 tools/reagent_tiles.py apply     reads it back into the game files
    python3 tools/reagent_tiles.py picture oxidation "[O]" --category oxidation
                                             makes a tile picture in the keyboard's style
    python3 tools/reagent_tiles.py step H12 2 DMP
                                             one step uses a different tile (an exception);
                                             merges and rules leave it alone. --unpin undoes it.

The workbook lists every tile used by any problem. Edit the yellow columns
(in Excel, Numbers or Google Sheets, saved back as .xlsx), then apply:

    Label        text shown on the tile (blank on a picture tile keeps the picture)
    Category     the kind of transformation, e.g. oxidation. Decoys on the
                 keyboard are picked from the same categories as the answers.
    Merge into   another tile's key: this tile is replaced by that one in every
                 problem, and its arrow texts are remembered there, so future
                 imports of the same text land on the merged tile.
    Also accept  other keys that also count as correct for this tile.

Needs openpyxl (pip3 install openpyxl).
"""

import argparse
import difflib
import re
import sys
from pathlib import Path

try:
    from openpyxl import Workbook, load_workbook
    from openpyxl.styles import Alignment, Font, PatternFill
except ImportError:
    sys.exit('openpyxl is missing. Install it with: pip3 install openpyxl')

from synthordle_data import (ROOT, SETS, load_dictionary, load_set, normalize, pictures, pinned, save_dictionary,
                             save_set, step_key, tile_kind, with_key)

COLUMNS = ['Key', 'Kind', 'Label', 'Category', 'Merge into', 'Also accept', 'Used in', 'Times used',
           'Maps from (arrow text, old tiles)', 'Looks like']
EDITABLE = {'Label', 'Category', 'Merge into', 'Also accept'}
WIDTHS = [26, 9, 30, 18, 22, 22, 30, 11, 40, 30]


def usage(root):
    """key -> problem codes that use it (decoy-only keys get an empty list)."""
    used = {}
    for name in SETS:
        data = load_set(root, name)
        if not data:
            continue
        for i, r in enumerate(data['reactions']):
            for s in r['sequence']:
                used.setdefault(step_key(s), []).append(f'{name[0]}{i}')
        for k in data.get('reagents', []):
            used.setdefault(k, [])
    return used


def similar(key, label, others):
    me = normalize(label or key)
    found = []
    for other, other_label in others:
        o = normalize(other_label or other)
        if other == key or not o or not me:
            continue
        ratio = difflib.SequenceMatcher(None, me, o).ratio()
        if len(o) >= 4 and len(me) >= 4 and (o in me or me in o):
            ratio = max(ratio, 0.8)
        if ratio >= 0.62:
            found.append((ratio, other))
    return ', '.join(k for _, k in sorted(found, reverse=True)[:3])


def export(root, path):
    dictionary = load_dictionary(root)
    picture_files = pictures(root)
    used = usage(root)
    keys = set(used) | set(dictionary['reagents'])
    entries = dictionary['reagents']
    labels = {k: entries.get(k, {}).get('label', '') for k in keys}
    others = list(labels.items())
    rows = []
    for key in keys:
        entry = entries.get(key, {})
        problems = sorted(set(used.get(key, [])), key=lambda c: (c[0], int(c[1:])))
        rows.append([
            key, tile_kind(key, dictionary, picture_files), entry.get('label', ''), entry.get('category', ''), '',
            ', '.join(entry.get('accepts', [])),
            ', '.join(problems) if problems else ('decoy only' if key in used else 'not used'),
            len(used.get(key, [])), '\n'.join(entry.get('written', [])), similar(key, labels[key], others),
        ])
    rows.sort(key=lambda r: (r[3].lower() or '~', normalize(r[2] or r[0])))

    wb = Workbook()
    ws = wb.active
    ws.title = 'Tiles'
    ws.append(COLUMNS)
    for row in rows:
        ws.append(row)
    head = PatternFill('solid', fgColor='1F2937')
    edit = PatternFill('solid', fgColor='FFF7CC')
    for c, (name, width) in enumerate(zip(COLUMNS, WIDTHS), 1):
        cell = ws.cell(row=1, column=c)
        cell.font = Font(name='Arial', bold=True, color='FFFFFF')
        cell.fill = head
        ws.column_dimensions[cell.column_letter].width = width
        for r in range(2, len(rows) + 2):
            body = ws.cell(row=r, column=c)
            body.font = Font(name='Arial', color='111111' if name in EDITABLE or name == 'Key' else '6B7280')
            body.alignment = Alignment(vertical='top', wrap_text=True)
            if name in EDITABLE:
                body.fill = edit
    ws.freeze_panes = 'B2'
    ws.auto_filter.ref = f'A1:{ws.cell(row=1, column=len(COLUMNS)).column_letter}{len(rows) + 1}'
    path.parent.mkdir(exist_ok=True)
    wb.save(path)
    kinds = [r[1] for r in rows]
    print(f'{path}: {len(rows)} tiles ({kinds.count("text")} typed, {kinds.count("picture")} pictures'
          + (f', {kinds.count("missing")} with no picture or label' if 'missing' in kinds else '') + ').')


def read_rows(path):
    ws = load_workbook(path).active
    header = [str(c.value or '').strip() for c in ws[1]]
    col = {name: header.index(name) for name in ('Key', 'Label', 'Category', 'Merge into', 'Also accept')
           if name in header}
    if 'Key' not in col:
        sys.exit(f'{path.name}: the first row needs a Key column.')
    rows = {}
    for values in ws.iter_rows(min_row=2, values_only=True):
        get = lambda name: str(values[col[name]] or '').strip() if name in col else None
        key = get('Key')
        if key:
            rows[key] = {name: get(name) for name in col if name != 'Key'}
    return rows


def apply(root, path, dry_run):
    dictionary = load_dictionary(root)
    entries = dictionary['reagents']
    picture_files = pictures(root)
    rows = read_rows(path)
    known = set(rows) | set(entries) | set(usage(root))

    # Merges, followed through chains (A -> B -> C).
    merges = {k: r['Merge into'] for k, r in rows.items() if r.get('Merge into')}
    def target(key, seen=()):
        nxt = merges.get(key)
        if not nxt:
            return key
        if nxt in seen or nxt == key:
            sys.exit(f'Merge loop involving {key}.')
        if nxt not in known and nxt.lower() not in picture_files:
            sys.exit(f'{key} is set to merge into {nxt}, which is not a tile. Add a row for {nxt} first.')
        return target(nxt, seen + (key,))
    final = {k: target(k) for k in merges}

    changes = []
    # Labels, categories and accepted alternatives.
    for key, row in rows.items():
        if key in final:
            continue
        entry = entries.get(key, {})
        updated = dict(entry)
        if row.get('Label') is not None:
            label = row['Label'].replace('\\n', '\n')
            if label:
                updated['label'] = label
            elif key.lower() in picture_files or entry.get('image'):
                updated.pop('label', None)            # back to the picture
            elif entry.get('label'):
                print(f'  {key}: kept its label (it has no picture to fall back on)')
        if row.get('Category') is not None:
            updated['category'] = row['Category']
        if row.get('Also accept') is not None:
            updated['accepts'] = [a.strip() for a in row['Also accept'].replace(';', ',').split(',') if a.strip()]
        if {k: v for k, v in updated.items() if v not in ('', [], None)} != \
                {k: v for k, v in entry.items() if v not in ('', [], None)}:
            entries[key] = updated
            changes.append(f'updated {key}')

    # Merges: move what we know about the old tile onto the new one.
    for old, new in final.items():
        gone = entries.pop(old, {})
        keep = entries.setdefault(new, {})
        written = keep.setdefault('written', [])
        for text in gone.get('written', []) + ([gone['label'].replace('\n', ' ')] if gone.get('label') else []) + [old]:
            if text and text not in written and normalize(text) != normalize(new):
                written.append(text)
        changes.append(f'merged {old} into {new}')
    for entry in entries.values():
        if entry.get('accepts'):
            accepts = []
            for a in (final.get(a, a) for a in entry['accepts']):
                if a not in accepts:
                    accepts.append(a)
            entry['accepts'] = accepts

    touched = []
    for name in SETS:
        data = load_set(root, name)
        if not data or not final:
            continue
        before = repr(data)
        for r in data['reactions']:
            r['sequence'] = [s if pinned(s) else with_key(s, final.get(step_key(s), step_key(s)))
                             for s in r['sequence']]
        decoys = []
        for k in data.get('reagents', []):
            k = final.get(k, k)
            if k not in decoys:
                decoys.append(k)
        data['reagents'] = decoys
        if repr(data) != before:
            touched.append(name)
            if not dry_run:
                save_set(root, name, data)

    for line in changes:
        print(f'  {line}')
    if not changes:
        print('Nothing to change.')
        return
    if dry_run:
        print('Dry run: nothing written.')
        return
    save_dictionary(root, dictionary)
    print('Saved reagents.json' + ''.join(f', {name}/reactions.json' for name in touched) + '.')
    print('Run export again to get a fresh workbook before the next round of edits.')


# --------------------------------------------------------------- pictures --
FONTS = {
    False: ['/System/Library/Fonts/Supplemental/Arial.ttf', '/Library/Fonts/Arial.ttf',
            '/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf',
            '/usr/share/fonts/truetype/liberation2/LiberationSans-Regular.ttf'],
    True: ['/System/Library/Fonts/Supplemental/Arial Italic.ttf', '/Library/Fonts/Arial Italic.ttf',
           '/usr/share/fonts/truetype/liberation/LiberationSans-Italic.ttf',
           '/usr/share/fonts/truetype/liberation2/LiberationSans-Italic.ttf'],
}
SIZE = (902, 394)      # like the existing reagent pictures, frame included
FRAME = (14, 12)       # inset and width of the frame the game crops off
TEXT_PX = 91           # gives the same letter height as the existing pictures


def font(italic, size):
    from PIL import ImageFont
    for path in FONTS[italic]:
        if Path(path).exists():
            return ImageFont.truetype(path, size)
    sys.exit('No Arial or Liberation Sans font found.')


def runs(line):
    """(text, italic, subscript) pieces, with the game's rules: *italic*,
    digits after a letter or bracket are subscripts."""
    out = []
    for i, part in enumerate(re.split(r'\*([^*]+)\*', line)):
        for piece in re.split(r'(?<=[A-Za-z)\]])(\d+)', part):
            if piece:
                out.append((piece, i % 2 == 1, piece.isdigit() and bool(out) and not out[-1][0][-1:].isspace()))
    return out


def render_picture(label):
    from PIL import Image, ImageDraw
    img = Image.new('RGBA', SIZE, (0, 0, 0, 0))
    draw = ImageDraw.Draw(img)
    inset, width = FRAME
    draw.rectangle((inset, inset, SIZE[0] - inset - 1, SIZE[1] - inset - 1), outline=(0, 0, 0, 254), width=width)
    lines = [runs(l) for l in label.split('\n')]
    size = TEXT_PX
    while True:                                   # shrink long labels to fit inside the frame
        widths = [sum(font(it, int(size * (0.7 if sub else 1))).getlength(tx) for tx, it, sub in l) for l in lines]
        if max(widths) <= SIZE[0] - 2 * (inset + width) - 40 and len(lines) * size * 1.15 <= SIZE[1] - 120:
            break
        size -= 4
    baseline = (SIZE[1] - len(lines) * size * 1.15) / 2 + size * 0.9
    for l, w in zip(lines, widths):
        x = (SIZE[0] - w) / 2
        for tx, it, sub in l:
            f = font(it, int(size * (0.7 if sub else 1)))
            draw.text((x, baseline + (size * 0.2 if sub else 0)), tx, font=f, fill=(0, 0, 0, 254), anchor='ls')
            x += f.getlength(tx)
        baseline += size * 1.15
    return img.quantize(colors=64, method=Image.FASTOCTREE)


def make_picture(root, key, label, category):
    dictionary = load_dictionary(root)
    img = render_picture(label)
    for name in SETS:
        if (Path(root) / name / 'reactions.json').exists():
            folder = Path(root) / name / 'Reagents'
            folder.mkdir(exist_ok=True)
            img.save(folder / f'{key}.png', optimize=True)
    entry = dictionary['reagents'].setdefault(key, {})
    entry.update({'label': label, 'image': key})
    if category is not None:
        entry['category'] = category
    save_dictionary(root, dictionary)
    print(f'{key}: picture of "{label}" saved in each set\'s Reagents folder.')


def set_step(root, code, number, key, unpin):
    m = re.fullmatch(r'([HEC])(\d+)', code.upper())
    if not m:
        sys.exit('Name the problem like H12, E3 or C0.')
    name = {'H': 'Hard', 'E': 'Easy', 'C': 'Class'}[m.group(1)]
    data = load_set(root, name)
    r = data['reactions'][int(m.group(2))] if data and int(m.group(2)) < len(data['reactions']) else None
    if r is None or not 1 <= number <= len(r['sequence']):
        sys.exit(f'{code} step {number} not found.')
    step = r['sequence'][number - 1]
    step = dict(step) if isinstance(step, dict) else {'key': step}
    if unpin:
        step.pop('pinned', None)
    else:
        if key:
            step['key'] = key
        step['pinned'] = True
    r['sequence'][number - 1] = step if len(step) > 1 else step['key']
    save_set(root, name, data)
    print(f'{code} step {number}: {step["key"]}' + (' (chosen by hand)' if step.get('pinned') else ''))


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('action', choices=['export', 'apply', 'picture', 'step'])
    ap.add_argument('args', nargs='*', help='picture: KEY LABEL; step: PROBLEM STEP [KEY]; apply: [WORKBOOK]')
    ap.add_argument('--category')
    ap.add_argument('--unpin', action='store_true')
    ap.add_argument('--root', type=Path, default=ROOT, help='Synthordle folder (default: this one)')
    ap.add_argument('--dry-run', action='store_true')
    args = ap.parse_args()
    if args.action == 'picture':
        if len(args.args) != 2:
            sys.exit('Usage: reagent_tiles.py picture KEY "LABEL" [--category CATEGORY]')
        return make_picture(args.root, args.args[0], args.args[1].replace('\\n', '\n'), args.category)
    if args.action == 'step':
        if len(args.args) not in (2, 3):
            sys.exit('Usage: reagent_tiles.py step PROBLEM STEP [KEY] [--unpin]')
        return set_step(args.root, args.args[0], int(args.args[1]), args.args[2] if len(args.args) == 3 else None,
                        args.unpin)
    path = Path(args.args[0]) if args.args else args.root / 'local' / 'reagent-tiles.xlsx'
    if args.action == 'export':
        export(args.root, path)
    else:
        if not path.exists():
            sys.exit(f'{path} not found. Run export first.')
        apply(args.root, path, args.dry_run)


if __name__ == '__main__':
    main()
