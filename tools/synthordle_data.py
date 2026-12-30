"""Reading and writing Synthordle's data files, shared by the tools here.

    <set>/reactions.json   problems: each step is a reagent key, or
                           {"key": ..., "note": paper's conditions}
    <set>/Reagents/*.png   reagent pictures, named by key
    reagents.json          the reagent dictionary: key -> {label, category,
                           accepts, image, written}
"""

import json
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SETS = ('Hard', 'Easy', 'Class')
EMPTY_DICTIONARY = {'sheet': '', 'keysTab': 'Reagent keys', 'stepsTab': 'Steps', 'reagents': {}}


def normalize(text):
    """Text compared for "same reagent": case, spaces, punctuation and
    formatting marks are ignored, so "m-CPBA" and "mCPBA" match."""
    return re.sub(r'[\W_]+', '', (text or '').lower())


def reagent_key(text):
    return re.sub(r'[^A-Za-z0-9]', '', (text or '').replace('*', ''))


def step_key(step):
    return step if isinstance(step, str) else step['key']


def pinned(step):
    """A step whose tile was chosen by hand: merges and rules leave it alone."""
    return isinstance(step, dict) and bool(step.get('pinned'))


# ------------------------------------------------------------------ rules --
HEAT_TILE = 'heat'
HEAT_WORDS = {'heat', 'reflux', 'δ', 'sealed', 'tube', 'microwave', 'mw', 'neat'}
SOLVENTS = {
    'toluene', 'phme', 'xylene', 'xylenes', 'mesitylene', 'benzene', 'phh', 'dmf', 'dma', 'dmac', 'nmp',
    'dmso', 'thf', 'dioxane', '14dioxane', 'mecn', 'decalin', 'diglyme', 'phcl', 'odcb', 'dce', 'h2o',
    'water', 'meoh', 'etoh', 'iproh', 'ph2o', 'phno2', 'heptane', 'hexanes', 'octane', 'tetralin',
}


def is_heat(text):
    """Arrow text that is only heating: a temperature of 50 °C or more, or a
    word like reflux, optionally with a solvent. "160 °C", "240°C",
    "toluene, reflux" are; "0 °C" and "110 °C, DBU" are not."""
    t = (text or '').replace('℃', '°C').replace('Δ', ' δ ').lower()
    temps = [int(m) for m in re.findall(r'(-?\d+)\s*°\s*c\b', t)]
    t = re.sub(r'-?\d+\s*°\s*c\b', ' ', t)
    words = [normalize(w) for w in re.split(r'[,;/()\s]+|\bthen\b|\bin\b', t)]
    words = [w for w in words if w]
    heated = any(n >= 50 for n in temps) or any(w in HEAT_WORDS - {'neat', 'sealed', 'tube'} for w in words)
    return heated and all(n >= 50 for n in temps) and all(w in HEAT_WORDS or w in SOLVENTS for w in words)


def with_key(step, key):
    return key if isinstance(step, str) else {**step, 'key': key}


# ------------------------------------------------------------- reactions --
def load_set(root, name):
    path = Path(root) / name / 'reactions.json'
    if not path.exists():
        return None
    return json.loads(path.read_text(encoding='utf-8'))


def _sequence(seq):
    if all(isinstance(s, str) for s in seq):
        return '[' + ', '.join(json.dumps(s, ensure_ascii=False) for s in seq) + ']'
    return '[\n' + ',\n'.join('        ' + json.dumps(s, ensure_ascii=False) for s in seq) + '\n      ]'


def _reaction(r):
    items = [f'      {json.dumps(k)}: {_sequence(v) if k == "sequence" else json.dumps(v, ensure_ascii=False)}'
             for k, v in r.items()]
    return '    {\n' + ',\n'.join(items) + '\n    }'


def save_set(root, name, data):
    """Writes reactions.json in the layout it already uses: one block per
    problem, plain steps on one line, decoys six to a line."""
    reactions = ',\n'.join(_reaction(r) for r in data['reactions'])
    names = data.get('reagents', [])
    rows = [names[i:i + 6] for i in range(0, len(names), 6)]
    decoys = ',\n'.join('    ' + ', '.join(json.dumps(n, ensure_ascii=False) for n in row) for row in rows)
    text = ('{\n  "reactions": [\n' + (reactions + '\n' if reactions else '') + '  ],\n'
            '  "reagents": [\n' + (decoys + '\n' if decoys else '') + '  ]\n}\n')
    assert json.loads(text) == data
    (Path(root) / name / 'reactions.json').write_text(text, encoding='utf-8')


def converted(reaction):
    """Imported from ChemDraw: every step carries the paper's conditions."""
    return all(isinstance(s, dict) and s.get('note') for s in reaction['sequence'])


# ------------------------------------------------------------ dictionary --
def load_dictionary(root):
    path = Path(root) / 'reagents.json'
    data = json.loads(path.read_text(encoding='utf-8')) if path.exists() else json.loads(json.dumps(EMPTY_DICTIONARY))
    data.setdefault('reagents', {})
    return data


def save_dictionary(root, data):
    entries = {}
    for key in sorted(data['reagents'], key=str.lower):
        entry = {k: v for k, v in data['reagents'][key].items() if v not in ('', [], None)}
        entries[key] = entry
    data = {**data, 'reagents': entries}
    (Path(root) / 'reagents.json').write_text(json.dumps(data, indent=2, ensure_ascii=False) + '\n', encoding='utf-8')


def find_key(text, dictionary):
    """The dictionary key whose name, label or recorded arrow text matches."""
    target = normalize(text)
    if not target:
        return None
    for key, entry in dictionary['reagents'].items():
        forms = [key, entry.get('label', '')] + list(entry.get('written', []))
        if any(normalize(f) == target for f in forms if f):
            return key
    return None


def pictures(root):
    """Reagent picture files by lower-case key, across all sets."""
    found = {}
    for name in SETS:
        for p in sorted((Path(root) / name / 'Reagents').glob('*.png')):
            found.setdefault(p.stem.lower(), p)
    return found


def tile_kind(key, dictionary, picture_files):
    entry = dictionary['reagents'].get(key, {})
    if entry.get('label') and not entry.get('image'):
        return 'text'
    if entry.get('image') or key.lower() in picture_files:
        return 'picture'
    return 'missing'
