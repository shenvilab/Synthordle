'use strict';

/* =========================================================================
 * Synthordle
 * Pick the reagents, in order, that take the starting material (SM) to the
 * target (TGT). Puzzle data lives in {Hard,Easy,Class}/reactions.json and
 * images in <set>/Reactions/<id>/ and <set>/Reagents/.
 *
 * Three modes:
 *   daily     the page opens on it; progress and stats are saved in the
 *             browser (localStorage), so refreshing doesn't reset it
 *   practice  any game started from the settings modal; not counted
 *   class     problems assigned in the course's Google Sheet (see class.json
 *             and README.md); students keep guessing until solved (up to a
 *             cap) and send their attempt counts through a pre-filled form
 * ========================================================================= */

// ---------------------------------------------------------------- config --
const NUM_CHOICES = 14;          // reagent keys on the on-screen keyboard
const FLIP_STAGGER_MS = 1000;    // delay between tile flips
const FLIP_REVEAL_MS = 250;      // when a tile's colour appears mid-flip
const GAME_OVER_DELAY_MS = 600;  // pause before the results modal
const LONG_PRESS_MS = 450;       // press-and-hold on a key to enlarge it
const CLASS_START_ROWS = 4;      // class boards start this tall and grow
const STATUS_RANK = { absent: 1, present: 2, correct: 3 };
const SHARE_EMOJI = { correct: '🟩', present: '🟨', absent: '⬜' };
const SITE_URL = 'https://shenvilab.github.io/Synthordle/';
const STORAGE_KEY = 'synthordle';
const DAILY_SETTINGS = { numGuesses: 4, isForward: false, set: 'Hard' };
const SET_BY_LETTER = { H: 'Hard', E: 'Easy', C: 'Class' };
// Placeholders the TA types into the pre-filled form link (see README.md).
const FORM_TOKENS = { name: 'NAME_HERE', assignment: 'ASSIGNMENT_HERE', results: 'RESULTS_HERE' };
const MODAL_IDS = ['zoomModal', 'statsModal', 'classModal', 'aboutModal', 'settingsModal']; // topmost first

const BACKSPACE_ICON = `
  <svg viewBox="0 0 24 24" aria-hidden="true">
    <path d="M9 5h11a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H9l-6-7z" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/>
    <path d="M12 9.5l5 5M17 9.5l-5 5" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>
  </svg>`;

// ----------------------------------------------------------------- state --
// Which puzzle is on the board. `set` is 'Hard', 'Easy' or 'Class'.
const settings = {
  reactionID: 0,
  ...DAILY_SETTINGS,
};

// Per-game state, reset by startGame().
const game = {
  token: 0,            // bumped on every new game so stale timers can bail out
  mode: 'practice',    // 'daily' | 'practice' | 'class'
  dailyDate: null,     // 'YYYY-MM-DD' of the daily puzzle being played
  assignment: null,    // class mode: the assignment being worked through
  problemIndex: 0,     // class mode: which of its problems is on the board
  saveSlot: null,      // where progress is saved (daily / class), or null
  answer: [],          // reagent ids in on-screen order (reversed in retro mode)
  width: 0,            // number of steps
  maxGuesses: 0,
  row: 0,
  col: 0,
  tiles: [],           // tiles[row][col] -> element
  columns: [],         // columns[col] -> column element (rows are added to it)
  intermediates: [],   // intermediates[col] -> intermediate shown after that column
  keys: new Map(),     // reagent id -> keyboard key element
  reagentDirs: new Map(), // reagent id -> set folder holding its image (class games)
  guesses: [],         // submitted guesses (arrays of reagent ids)
  results: [],         // their scores (arrays of 'correct' / 'present' / 'absent')
  takingInput: false,
  over: false,
  won: false,
  scheme: null,        // full scheme image, for problems imported from ChemDraw
};

const dataCache = {};
const IS_LOCAL = ['localhost', '127.0.0.1'].includes(window.location.hostname);
let dictionaryPromise = null;
// Shared reagent dictionary (reagents.json, optionally from a Google Sheet):
//   reagents: key -> { label, category, accepts: [keys], image }
//   steps:    'H12:2' -> { key, accepts, note } overrides for single steps
let dictionary = { reagents: {}, steps: {} };
let dailyReactionID = 0;
let classConfig = null;      // class.json, once the class feature is set up
let assignmentsPromise = null;
let countdownTimer = null;
let zoomArmed = false;       // the enlarged image closes on a click that started inside it

// --------------------------------------------------------------- helpers --
const $ = (id) => document.getElementById(id);
const clamp = (n, min, max) => Math.min(Math.max(n, min), max);
const reagentSrc = (id) => `${game.reagentDirs.get(id) || settings.set}/Reagents/${encodeURIComponent(id)}.png`;
const reactionSrc = (name) => `${settings.set}/Reactions/${settings.reactionID}/${name}.png`;
const radioValue = (name) => document.querySelector(`input[name="${name}"]:checked`).value;
const setRadio = (name, value) => {
  document.querySelector(`input[name="${name}"][value="${value}"]`).checked = true;
};

function makeEl(tag, className, text) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text) el.textContent = text;
  return el;
}

function makeImg(src, alt) {
  const img = document.createElement('img');
  img.src = src;
  img.alt = alt;
  return img;
}

// A reagent tile's contents. Reagents with a text label in the dictionary
// (and no image) are typeset; everything else is an image with its built-in
// frame cropped off (see .face in CSS). A missing image falls back to text.
function makeFace(id) {
  const entry = dictionary.reagents[id];
  if (entry && entry.label && !entry.image) return makeTextFace(entry.label);
  const face = makeEl('span', 'face');
  const img = makeImg(reagentSrc(entry && entry.image ? entry.image : id), (entry && entry.label) || id);
  img.addEventListener('error', () => face.replaceWith(makeTextFace((entry && entry.label) || id)), { once: true });
  face.append(img);
  return face;
}

function makeTextFace(label) {
  const face = makeEl('span', 'face face-text');
  const text = makeEl('span', 'face-label');
  text.append(formatReagent(label));
  face.append(text);
  return face;
}

// Light chemistry formatting for typed reagent labels:
//   digits after a letter or bracket become subscripts   NaBH4, (COCl)2
//   n-, s-, t-, i-, sec-, tert- prefixes and OtBu are italic
//   "then" and "hv" (shown as hν) are italic
//   ^x or ^{..} superscript, _x or _{..} subscript, *..* italic
//   a new line in the label starts a new line on the tile
// A label containing "<" is read as HTML instead (sub, sup, i, b, br only).
function formatReagent(label) {
  const frag = document.createDocumentFragment();
  if (label.includes('<')) {
    appendSafeHtml(frag, label);
    return frag;
  }
  label.split('\n').forEach((line, n) => {
    if (n) frag.append(document.createElement('br'));
    appendFormattedLine(frag, line);
  });
  return frag;
}

const REAGENT_MARKUP = /\^\{([^}]*)\}|\^(\S)|_\{([^}]*)\}|_(\S)|\*([^*]+)\*|\b(then|hv)\b|(^|[^A-Za-z]|O)(n|s|t|i|sec|tert)-(?=[A-Z])|O([tin])(Bu|Pr)|([A-Za-z)\]])(\d+)/g;

function appendFormattedLine(parent, line) {
  let last = 0;
  for (const m of line.matchAll(REAGENT_MARKUP)) {
    if (m.index > last) parent.append(line.slice(last, m.index));
    const [, supB, sup, subB, sub, italic, word, pre, prefix, oAlkyl, alkyl, before, digits] = m;
    if (supB !== undefined || sup !== undefined) parent.append(makeEl('sup', '', supB ?? sup));
    else if (subB !== undefined || sub !== undefined) parent.append(makeEl('sub', '', subB ?? sub));
    else if (italic !== undefined) parent.append(makeEl('i', '', italic));
    else if (word) parent.append(makeEl('i', '', word.toLowerCase() === 'hv' ? 'hν' : word));
    else if (prefix) parent.append(pre, makeEl('i', '', prefix), '-');
    else if (oAlkyl) parent.append('O', makeEl('i', '', oAlkyl), alkyl);
    else if (digits) parent.append(before, makeEl('sub', '', digits));
    last = m.index + m[0].length;
  }
  if (last < line.length) parent.append(line.slice(last));
}

function appendSafeHtml(parent, html) {
  const allowed = new Set(['SUB', 'SUP', 'I', 'EM', 'B', 'STRONG', 'BR']);
  const template = document.createElement('template');
  template.innerHTML = html;
  const copy = (from, to) => {
    for (const node of from.childNodes) {
      if (node.nodeType === Node.TEXT_NODE) {
        to.append(node.textContent);
      } else if (node.nodeType === Node.ELEMENT_NODE) {
        if (allowed.has(node.tagName)) {
          const el = document.createElement(node.tagName.toLowerCase());
          copy(node, el);
          to.append(el);
        } else if (!['SCRIPT', 'STYLE'].includes(node.tagName)) {
          copy(node, to);
        }
      }
    }
  };
  copy(template.content, parent);
}

function makeZoomable(el, src, label) {
  el.classList.add('zoomable');
  el.dataset.zoomSrc = src;
  el.dataset.zoomLabel = label;
}

function shuffle(array) {
  for (let i = array.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [array[i], array[j]] = [array[j], array[i]];
  }
  return array;
}

// ----------------------------------------------------------------- dates --
// Dates are the player's local calendar day, as 'YYYY-MM-DD'.
function dateKey(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function parseDateKey(key) {
  const [y, m, d] = key.split('-').map(Number);
  return new Date(y, m - 1, d);
}

function shiftDateKey(key, days) {
  const date = parseDateKey(key);
  date.setDate(date.getDate() + days);
  return dateKey(date);
}

function formatDateKey(key, options = { month: 'short', day: 'numeric', year: 'numeric' }) {
  return parseDateKey(key).toLocaleDateString('en-US', options);
}

// --------------------------------------------------------------- storage --
// Everything saved lives under one localStorage key:
//   { daily: { date, reactionID, keyboard, guesses },
//     stats: { ... },
//     class: { name, saved: { H12: { keyboard, guesses } },
//              results: { H12: { attempts, solved } }, submitted: { ... } } }
// Storage can be unavailable (private browsing, blocked cookies); the game
// still works, it just won't remember anything.
const store = (() => {
  try {
    return JSON.parse(localStorage.getItem(STORAGE_KEY)) || {};
  } catch {
    return {};
  }
})();

function saveStore() {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(store));
  } catch {
    // ignore: storage full or unavailable
  }
}

function classStore() {
  store.class = { name: '', saved: {}, results: {}, submitted: {}, ...store.class };
  return store.class;
}

function getStats() {
  return {
    played: 0,
    wins: 0,
    currentStreak: 0,
    maxStreak: 0,
    distribution: {},     // guesses used -> number of wins
    lastWinDate: null,
    lastPlayedDate: null,
    ...store.stats,
  };
}

// A streak survives until a day is missed or a daily puzzle is lost.
function liveStreak(stats) {
  const today = dateKey();
  const alive = stats.lastWinDate === today || stats.lastWinDate === shiftDateKey(today, -1);
  return alive ? stats.currentStreak : 0;
}

function recordDailyResult() {
  const stats = getStats();
  if (stats.lastPlayedDate === game.dailyDate) return; // already counted
  stats.played++;
  stats.lastPlayedDate = game.dailyDate;
  if (game.won) {
    stats.wins++;
    stats.distribution[game.row] = (stats.distribution[game.row] || 0) + 1;
    const continues = stats.lastWinDate === shiftDateKey(game.dailyDate, -1);
    stats.currentStreak = continues ? stats.currentStreak + 1 : 1;
    stats.maxStreak = Math.max(stats.maxStreak, stats.currentStreak);
    stats.lastWinDate = game.dailyDate;
  } else {
    stats.currentStreak = 0;
  }
  store.stats = stats;
  saveStore();
}

// Keeps the attempt count and the emoji grid of every guess, for the
// results form.
function recordClassResult() {
  const problem = game.assignment.problems[game.problemIndex];
  classStore().results[problem.key] = {
    attempts: game.row,
    solved: game.won,
    grid: game.results.map((row) => row.map((s) => SHARE_EMOJI[s]).join('')),
  };
  saveStore();
}

function dailyFinishedToday() {
  return getStats().lastPlayedDate === dateKey();
}

// ------------------------------------------------------------------ data --
// Returns the first of these JSON files that exists and passes `accept`.
async function fetchFirstJson(sources, accept = () => true) {
  for (const src of sources) {
    try {
      const res = await fetch(src, { cache: 'no-cache' });
      if (!res.ok) continue;
      const json = await res.json();
      if (accept(json)) return json;
    } catch {
      // missing or malformed: try the next one
    }
  }
  return null;
}

async function fetchText(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return res.text();
}

const splitList = (text) => (text || '').split(/[,;]/).map((s) => s.trim()).filter(Boolean);

// reagents.json holds the shared reagent dictionary, or points to a Google
// Sheet that does (see README). On localhost, local/reagents.json wins.
function loadDictionary() {
  if (!dictionaryPromise) {
    dictionaryPromise = (async () => {
      const sources = IS_LOCAL ? ['local/reagents.json', 'reagents.json'] : ['reagents.json'];
      const cfg = (await fetchFirstJson(sources)) || {};
      const result = { reagents: {}, steps: {} };
      for (const [key, entry] of Object.entries(cfg.reagents || {})) {
        result.reagents[key] = { label: '', category: '', image: '', ...entry, accepts: entry.accepts || [] };
      }
      if (cfg.sheet) {
        try {
          const [keysCsv, stepsCsv] = await Promise.all([
            fetchText(sheetCsvUrl(cfg.sheet, cfg.keysTab || 'Reagent keys')),
            fetchText(sheetCsvUrl(cfg.sheet, cfg.stepsTab || 'Steps')),
          ]);
          Object.assign(result.reagents, parseKeysSheet(parseCsv(keysCsv)));
          result.steps = parseStepsSheet(parseCsv(stepsCsv));
        } catch (err) {
          console.error('Reagent sheet:', err); // fall back to reactions.json as written
        }
      }
      dictionary = result;
      return result;
    })();
  }
  return dictionaryPromise;
}

// Finds a column by its header text; returns -1 if absent.
function findColumn(header, test) {
  return header.findIndex((h) => test(h.trim().toLowerCase()));
}

// "Reagent keys" tab: Key | Label | Category | Also accept | Image
function parseKeysSheet(rows) {
  const header = rows[0] || [];
  const col = {
    key: findColumn(header, (h) => h === 'key' || h.startsWith('standard key')),
    label: findColumn(header, (h) => h.startsWith('label')),
    category: findColumn(header, (h) => h.startsWith('category')),
    accepts: findColumn(header, (h) => h.includes('accept')),
    image: findColumn(header, (h) => h.startsWith('image')),
  };
  const cell = (row, name) => (col[name] >= 0 ? (row[col[name]] || '').trim() : '');
  const reagents = {};
  for (const row of rows.slice(1)) {
    const key = cell(row, 'key');
    if (!key) continue;
    reagents[key] = {
      label: cell(row, 'label').replace(/\\n/g, '\n'),
      category: cell(row, 'category'),
      accepts: splitList(cell(row, 'accepts')),
      image: cell(row, 'image'),
    };
  }
  return reagents;
}

// "Steps" tab: Problem | Step | Current reagent | Standard key |
// Also accept (this step only) | Paper's conditions | Reviewer notes
function parseStepsSheet(rows) {
  const header = rows[0] || [];
  const col = {
    problem: findColumn(header, (h) => h.startsWith('problem')),
    step: findColumn(header, (h) => h === 'step' || h.startsWith('step ')),
    key: findColumn(header, (h) => h === 'key' || h.startsWith('standard key')),
    accepts: findColumn(header, (h) => h.includes('accept')),
    note: findColumn(header, (h) => h.includes('condition')),
  };
  const cell = (row, name) => (col[name] >= 0 ? (row[col[name]] || '').trim() : '');
  const steps = {};
  for (const row of rows.slice(1)) {
    const problem = cell(row, 'problem').toUpperCase().replace(/\s+/g, '');
    const step = parseInt(cell(row, 'step'), 10);
    const key = cell(row, 'key');
    if (!problem || !step || !key) continue; // rows without a standard key keep the current reagent
    const accepts = cell(row, 'accepts');
    steps[`${problem}:${step}`] = {
      key,
      accepts: accepts ? splitList(accepts) : null,
      note: cell(row, 'note').replace(/\\n/g, '\n'),
    };
  }
  return steps;
}

// Each step becomes { key, accepts, note }. A step in reactions.json can be a
// plain reagent key (as before) or an object with those fields; the Steps
// tab of the reagent sheet overrides either. Alternatives default to the
// dictionary's "accepts" for that key.
function buildSteps(set, index, sequence) {
  return sequence.map((entry, s) => {
    const base = typeof entry === 'string' ? { key: entry } : { ...entry };
    const override = dictionary.steps[`${set[0]}${index}:${s + 1}`];
    const key = (override && override.key) || base.key;
    const accepts = (override && override.accepts)
      || base.accepts
      || (dictionary.reagents[key] && dictionary.reagents[key].accepts)
      || [];
    const note = (override && override.note) || base.note || '';
    return { key, accepts: accepts.filter((a) => a !== key), note };
  });
}

// Loads and caches a set's reactions.json. `pool` is every reagent that can
// appear on the keyboard: the listed decoys plus every reagent used in any
// answer, so seeing a reagent on the keyboard never gives away that it's in
// the answer.
async function loadData(set) {
  if (!dataCache[set]) {
    dataCache[set] = Promise.all([fetchText(`${set}/reactions.json`), loadDictionary()])
      .then(([text]) => {
        const data = JSON.parse(text);
        const reactions = data.reactions.map((r, i) => ({ ...r, steps: buildSteps(set, i, r.sequence) }));
        return {
          reactions,
          pool: [...new Set([...(data.reagents || []), ...reactions.flatMap((r) => r.steps.map((s) => s.key))])],
        };
      })
      .catch((err) => {
        delete dataCache[set]; // allow a retry
        throw err;
      });
  }
  return dataCache[set];
}

// Same puzzle for everyone on a given calendar day.
function dailyIndex(count) {
  const now = new Date();
  const dayOfYear = Math.floor((now - new Date(now.getFullYear(), 0, 0)) / 86400000);
  const x = Math.sin(dayOfYear) * 10000;
  return Math.floor((x - Math.floor(x)) * count);
}

// The answer reagents plus decoys, shuffled. Decoys are chosen to look like
// the answers: typed and picture tiles in the same proportion as among the
// answers (so a tile's style never gives it away), preferring tiles from the
// same categories (see reagents.json). Two tiles with the same text never
// appear together.
function pickKeyboardReagents(pool, answer, count) {
  const picked = [...new Set(answer)];
  const seen = new Set(picked.map(tileText));
  const categories = new Set(picked.flatMap(tileCategories));
  const sameCategory = (r) => tileCategories(r).some((c) => categories.has(c));
  const ranked = (typed) => shuffle(pool.filter((r) => !picked.includes(r) && isTypedTile(r) === typed))
    .sort((a, b) => sameCategory(b) - sameCategory(a)); // stable: random within each group
  const typedShare = picked.filter(isTypedTile).length / picked.length;
  const wantTyped = Math.round((count - picked.length) * typedShare);
  const take = (list, limit) => {
    for (const r of list) {
      if (picked.length >= limit) break;
      const text = tileText(r);
      if (seen.has(text) || picked.includes(r)) continue;
      seen.add(text);
      picked.push(r);
    }
  };
  const typedDecoys = ranked(true);
  const pictureDecoys = ranked(false);
  take(typedDecoys, picked.length + wantTyped);
  take(pictureDecoys, count);
  take(typedDecoys, count); // not enough pictures: fill up with typed tiles
  return shuffle(picked);
}

const isTypedTile = (id) => {
  const entry = dictionary.reagents[id];
  return Boolean(entry && entry.label && !entry.image);
};
const tileCategories = (id) => splitList((dictionary.reagents[id] || {}).category).map((c) => c.toLowerCase());
const tileText = (id) => {
  const entry = dictionary.reagents[id];
  return ((entry && entry.label) || id).toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
};

// Wordle-style scoring. `accepts[i]` is the set of keys that count as correct
// for step i (its key plus any alternatives). A guess is "present" if it fits
// another step that hasn't been matched yet; each step can only be matched
// once, so repeated reagents are handled correctly.
function scoreGuess(guess, answer, accepts = answer.map((a) => new Set([a]))) {
  const result = guess.map(() => 'absent');
  const open = []; // steps not matched by the guess in their own position
  guess.forEach((g, i) => {
    if (accepts[i].has(g)) result[i] = 'correct';
    else open.push(i);
  });
  guess.forEach((g, i) => {
    if (result[i] === 'correct') return;
    const j = open.findIndex((k) => accepts[k].has(g));
    if (j >= 0) {
      result[i] = 'present';
      open.splice(j, 1);
    }
  });
  return result;
}

// ----------------------------------------------------- class assignments --
// class.json switches the class feature on. Without an assignmentsSheet the
// class button stays hidden. When the site runs on your own computer
// (localhost), local/class.json is tried first; the local/ folder is ignored
// by git, so test settings there never reach the live site.
async function loadClassConfig() {
  const sources = IS_LOCAL ? ['local/class.json', 'class.json'] : ['class.json'];
  const cfg = await fetchFirstJson(sources, (c) => Boolean(c.assignmentsSheet));
  return cfg ? { courseName: '', assignmentsTab: '', resultsForm: '', maxGuesses: 10, ...cfg } : null;
}

// A Google Sheet shared as "anyone with the link can view" can be read as CSV
// through its gviz endpoint (which allows cross-site requests). Any other URL
// is assumed to already be a CSV link.
function sheetCsvUrl(url, tab) {
  const match = url.match(/\/spreadsheets\/d\/([a-zA-Z0-9_-]{20,})/);
  if (!match) return url;
  const sheet = tab ? `&sheet=${encodeURIComponent(tab)}` : '';
  return `https://docs.google.com/spreadsheets/d/${match[1]}/gviz/tq?tqx=out:csv&headers=1${sheet}`;
}

// Minimal CSV parser (handles quoted fields, commas and newlines in quotes).
function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') { field += '"'; i++; }
      else if (ch === '"') quoted = false;
      else field += ch;
    } else if (ch === '"') {
      quoted = true;
    } else if (ch === ',') {
      row.push(field); field = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(field); rows.push(row); row = []; field = '';
    } else {
      field += ch;
    }
  }
  if (field || row.length) { row.push(field); rows.push(row); }
  return rows;
}

// Accepts 2027-01-05, 1/5/2027, 1/5/27 or anything Date can read.
function parseSheetDate(text) {
  const s = (text || '').trim();
  let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (m) return dateKey(new Date(+m[1], +m[2] - 1, +m[3]));
  m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})/);
  if (m) return dateKey(new Date(m[3].length === 2 ? 2000 + +m[3] : +m[3], +m[1] - 1, +m[2]));
  const t = Date.parse(s);
  return Number.isNaN(t) ? null : dateKey(new Date(t));
}

// "H12, E3, C1" (also "Hard 12", "class #1") -> [{ set, id, key }]
function parseProblemList(text) {
  const problems = [];
  const re = /\b(hard|easy|class|[hec])\s*#?\s*(\d+)/gi;
  let m;
  while ((m = re.exec(text || ''))) {
    const set = SET_BY_LETTER[m[1][0].toUpperCase()];
    const id = Number(m[2]);
    problems.push({ set, id, key: `${set[0]}${id}` });
  }
  return problems;
}

// Sheet rows -> assignments, newest first. Columns are found by their header
// (Date, Title, Problems); extra columns are ignored.
function parseAssignments(rows) {
  const header = (rows[0] || []).map((h) => h.trim().toLowerCase());
  const col = (name) => header.findIndex((h) => h.startsWith(name));
  const [dateCol, titleCol, problemsCol] = [col('date'), col('title'), col('problem')];
  if (dateCol < 0 || problemsCol < 0) throw new Error('Assignments sheet needs Date and Problems columns');

  return rows.slice(1)
    .map((row, i) => {
      const date = parseSheetDate(row[dateCol]);
      const title = titleCol >= 0 ? (row[titleCol] || '').trim() : '';
      const problems = parseProblemList(row[problemsCol]);
      return { date, title, problems, order: i, key: `${date} ${title}`.trim() };
    })
    .filter((a) => a.date && a.problems.length)
    .sort((a, b) => b.date.localeCompare(a.date) || a.order - b.order);
}

function loadAssignments() {
  if (!assignmentsPromise) {
    assignmentsPromise = fetch(sheetCsvUrl(classConfig.assignmentsSheet, classConfig.assignmentsTab))
      .then((res) => {
        if (!res.ok) throw new Error(`Assignments sheet: HTTP ${res.status}`);
        return res.text();
      })
      .then((text) => parseAssignments(parseCsv(text)))
      .catch((err) => {
        assignmentsPromise = null; // allow a retry
        throw err;
      });
  }
  return assignmentsPromise;
}

// 'solved' | 'failed' | 'started' | 'new'
function problemStatus(problem) {
  const { results, saved } = classStore();
  const result = results[problem.key];
  if (result) return result.solved ? 'solved' : 'failed';
  return saved[problem.key] && saved[problem.key].guesses.length ? 'started' : 'new';
}

async function openClass() {
  const { name } = classStore();
  $('studentName').value = name;
  $('courseName').textContent = classConfig.courseName;
  $('assignmentList').replaceChildren(makeEl('p', 'class-note', 'Loading assignments…'));
  openModal('classModal');
  try {
    renderAssignments(await loadAssignments());
  } catch (err) {
    console.error(err);
    $('assignmentList').replaceChildren(makeEl('p', 'class-note', "Couldn't load the assignments. Check your connection and try again."));
  }
}

// Assignments appear on their date. TAs can add ?preview to the address to
// see scheduled ones early.
function renderAssignments(assignments) {
  const today = dateKey();
  const preview = new URLSearchParams(window.location.search).has('preview');
  const visible = preview ? assignments : assignments.filter((a) => a.date <= today);
  if (!visible.length) {
    $('assignmentList').replaceChildren(makeEl('p', 'class-note', 'No assignments yet. Check back after class.'));
    return;
  }
  $('assignmentList').replaceChildren(...visible.map((a) => renderAssignment(a, a.date > today)));
}

function renderAssignment(assignment, scheduled = false) {
  const { results, submitted } = classStore();
  const statuses = assignment.problems.map(problemStatus);
  const finished = statuses.filter((s) => s === 'solved' || s === 'failed').length;
  const solved = statuses.filter((s) => s === 'solved').length;
  const total = assignment.problems.length;

  const card = makeEl('div', 'assignment');
  const head = makeEl('div', 'assignment-head');
  head.append(
    makeEl('span', 'assignment-date', formatDateKey(assignment.date, { month: 'short', day: 'numeric' })),
    makeEl('span', 'assignment-title', assignment.title || `${total} problem${total === 1 ? '' : 's'}`),
  );
  if (scheduled) head.append(makeEl('span', 'assignment-scheduled', 'Scheduled'));

  // One small tile per problem: attempts on green when solved, X when not.
  const progress = makeEl('div', 'assignment-progress');
  assignment.problems.forEach((problem, i) => {
    const status = statuses[i];
    const result = results[problem.key];
    const pip = makeEl('span', 'problem-pip');
    if (status === 'solved') {
      pip.classList.add('correct');
      pip.textContent = result.attempts;
      pip.title = `Problem ${i + 1}: solved in ${result.attempts} attempt${result.attempts === 1 ? '' : 's'}`;
    } else if (status === 'failed') {
      pip.classList.add('absent');
      pip.textContent = '✕';
      pip.title = `Problem ${i + 1}: not solved`;
    } else if (status === 'started') {
      pip.classList.add('present');
      pip.textContent = '…';
      pip.title = `Problem ${i + 1}: in progress`;
    } else {
      pip.title = `Problem ${i + 1}: not started`;
    }
    progress.append(pip);
  });
  progress.append(makeEl('span', 'assignment-summary', finished ? `${solved} of ${total} solved` : `${total} problem${total === 1 ? '' : 's'}`));

  const actions = makeEl('div', 'assignment-actions');
  const firstOpen = statuses.findIndex((s) => s === 'new' || s === 'started');
  const play = makeEl('button', 'btn btn-secondary btn-small', firstOpen < 0 ? 'Review' : finished || statuses.includes('started') ? 'Continue' : 'Start');
  play.type = 'button';
  play.addEventListener('click', () => startAssignment(assignment, Math.max(0, firstOpen)));
  actions.append(play);

  if (finished === total && classConfig.resultsForm) {
    const submit = makeEl('button', 'btn btn-primary btn-small', submitted[assignment.key] ? 'Submit again' : 'Submit results');
    submit.type = 'button';
    submit.addEventListener('click', () => submitResults(assignment));
    actions.append(submit);
    if (submitted[assignment.key]) {
      const when = new Date(submitted[assignment.key]).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
      actions.append(makeEl('span', 'assignment-submitted', `Submitted ${when}`));
    }
  }

  card.append(head, progress, actions);
  return card;
}

function startAssignment(assignment, index) {
  const problem = assignment.problems[index];
  closeModal('classModal');
  Object.assign(settings, { set: problem.set, reactionID: problem.id, isForward: false });
  startGame({ mode: 'class', assignment, problemIndex: index });
}

// Same style as the share text, one block per problem:
//   H10 · 3/10
//   ⬜🟨⬜⬜
//   🟨🟩⬜🟩
//   🟩🟩🟩🟩
// "X/10" means not solved; unplayed problems read "H12 · not attempted".
function resultsText(assignment) {
  const { results } = classStore();
  return assignment.problems.map((p) => {
    const r = results[p.key];
    if (!r) return `${p.key} · not attempted`;
    const score = `${r.solved ? r.attempts : 'X'}/${classConfig.maxGuesses}`;
    return [`${p.key} · ${score}`, ...(r.grid || [])].join('\n');
  }).join('\n\n');
}

// Opens the course's form with the name, assignment and results filled in;
// the student still presses the form's own Submit button.
function submitResults(assignment) {
  const store = classStore();
  const name = store.name.trim();
  if (!name) {
    showNotification('Enter your name first');
    $('studentName').focus();
    return;
  }
  const values = {
    name,
    assignment: `${assignment.date} ${assignment.title}`.trim(),
    results: resultsText(assignment),
  };
  let url = classConfig.resultsForm;
  for (const [field, token] of Object.entries(FORM_TOKENS)) {
    url = url.split(token).join(encodeURIComponent(values[field]));
  }
  window.open(url, '_blank', 'noopener');
  store.submitted[assignment.key] = new Date().toISOString();
  saveStore();
  loadAssignments().then(renderAssignments).catch(() => {});
}

// ------------------------------------------------------------------ game --
// Today's daily puzzle, picking up where the player left off if they've
// already started it.
function playDaily() {
  const today = dateKey();
  const saved = store.daily && store.daily.date === today ? store.daily : null;
  Object.assign(settings, DAILY_SETTINGS, { reactionID: saved ? saved.reactionID : dailyReactionID });
  startGame({ mode: 'daily' });
}

async function startGame({ mode = 'practice', assignment = null, problemIndex = 0 } = {}) {
  const token = ++game.token;
  game.takingInput = false;

  let data;
  let pool;
  const reagentDirs = new Map();
  try {
    data = await loadData(settings.set);
    pool = data.pool;
    // Class problems use their own reagent images; decoys come from Hard too,
    // so a short Class set still fills the keyboard.
    if (settings.set === 'Class') {
      const hard = await loadData('Hard');
      data.pool.forEach((id) => reagentDirs.set(id, 'Class'));
      hard.pool.forEach((id) => { if (!reagentDirs.has(id)) reagentDirs.set(id, 'Hard'); });
      pool = [...reagentDirs.keys()];
    }
  } catch (err) {
    console.error(err);
    showNotification('Could not load puzzles. Please refresh.');
    return;
  }
  if (token !== game.token) return; // a newer game started while loading

  if (settings.reactionID >= data.reactions.length) {
    showNotification(`${settings.set} problem #${settings.reactionID} doesn't exist yet`);
    if (mode === 'class') {
      openClass();
      return;
    }
    settings.reactionID = 0;
  }
  settings.reactionID = clamp(settings.reactionID, 0, data.reactions.length - 1);
  const reaction = data.reactions[settings.reactionID];
  // Steps in on-screen order (reversed in retro mode). stepNumbers[i] is the
  // step's place in the synthesis (1 = from the starting material).
  const order = reaction.steps.map((_, s) => s);
  if (!settings.isForward) order.reverse();
  const steps = order.map((s) => reaction.steps[s]);
  const answer = steps.map((s) => s.key);

  // Daily and class games save their progress; practice games don't.
  const today = dateKey();
  let saveSlot = null;
  if (mode === 'daily') {
    if (!store.daily || store.daily.date !== today) {
      store.daily = { date: today, reactionID: settings.reactionID, keyboard: null, guesses: [] };
    }
    saveSlot = store.daily;
  } else if (mode === 'class') {
    const { saved } = classStore();
    const key = assignment.problems[problemIndex].key;
    saved[key] = saved[key] || { keyboard: null, guesses: [] };
    saveSlot = saved[key];
  }
  const keyboard = saveSlot && saveSlot.keyboard && saveSlot.keyboard.length
    ? saveSlot.keyboard
    : pickKeyboardReagents(pool, answer, NUM_CHOICES);
  const savedGuesses = saveSlot ? [...saveSlot.guesses] : [];

  const maxGuesses = mode === 'class' ? classConfig.maxGuesses : settings.numGuesses;
  Object.assign(game, {
    mode,
    dailyDate: mode === 'daily' ? today : null,
    assignment,
    problemIndex,
    saveSlot,
    answer,
    accepts: steps.map((s) => new Set([s.key, ...s.accepts])),
    notes: steps.map((s) => s.note),
    stepNumbers: order.map((s) => s + 1),
    width: answer.length,
    maxGuesses,
    row: 0,
    col: 0,
    tiles: [],
    columns: [],
    intermediates: [],
    keys: new Map(),
    reagentDirs,
    guesses: [],
    results: [],
    takingInput: true,
    over: false,
    won: false,
  });

  renderBoard(mode === 'class' ? Math.min(CLASS_START_ROWS, maxGuesses) : maxGuesses);
  renderKeyboard(keyboard);
  renderPuzzleInfo(reaction);

  if (saveSlot) {
    saveSlot.keyboard = keyboard;
    saveStore();
    if (savedGuesses.length) restoreGuesses(savedGuesses);
  }
}

function renderPuzzleInfo(reaction) {
  // Problems imported from ChemDraw come with the whole scheme as drawn.
  game.scheme = reaction.scheme ? reactionSrc('scheme') : null;
  updateBoardSchemeButton(); // hidden until this game is over
  const reference = (reaction.reference || '').trim();
  $('reference').innerHTML = /^no reference$/i.test(reference) ? '' : reference;
  $('credit').textContent = reaction.credit ? `Submitted by: ${reaction.credit}` : '';

  // "Daily puzzle | December 21", "Practice | Hard #12" or
  // "Lecture 3 | Problem 1 of 3"
  let mode;
  let detail;
  if (game.mode === 'daily') {
    mode = 'Daily puzzle';
    detail = formatDateKey(game.dailyDate, { month: 'long', day: 'numeric' });
  } else if (game.mode === 'class') {
    mode = game.assignment.title || formatDateKey(game.assignment.date, { month: 'long', day: 'numeric' });
    detail = `Problem ${game.problemIndex + 1} of ${game.assignment.problems.length}`;
  } else {
    mode = 'Practice';
    detail = `${settings.set} #${settings.reactionID}`;
  }
  $('modeLabel').replaceChildren(makeEl('span', 'mode-name', mode), makeEl('span', 'mode-detail', detail));
}

// Landscape: a flex row [end][column][intermediate][column]...[end].
// Portrait: the same elements on a CSS grid (see wordle.css). The grid has two
// narrow tracks per structure; structures fill the top row and each tile spans
// the two tracks between the structures it connects. The inline grid
// positions are ignored in landscape because the board is flex there.
function placeInGrid(el, col, row) {
  el.style.gridColumn = `${col} / span 2`;
  el.style.gridRow = String(row);
}

function makeTile(r, c) {
  const tile = makeEl('div', 'box');
  placeInGrid(tile, 2 * c + 2, r + 2);
  game.tiles[r][c] = tile;
  return tile;
}

function renderBoard(rows) {
  const board = $('board');
  const frag = document.createDocumentFragment();
  const steps = game.width;

  let structureCount = 0;
  const addStructure = (el) => {
    placeInGrid(el, 2 * structureCount + 1, 1);
    structureCount++;
    frag.append(el);
  };

  const endpoint = (cls, file, label, alt) => {
    const el = makeEl('div', `endpoint ${cls}`);
    el.append(makeImg(reactionSrc(file), alt), makeEl('div', 'structure-label', label));
    makeZoomable(el, reactionSrc(file), `${alt} (${label})`);
    return el;
  };
  const start = endpoint('start', 'sm', 'SM', 'Starting material');
  const product = endpoint('product', 'product', 'TGT', 'Target');

  board.style.gridTemplateColumns = `repeat(${2 * (steps + 1)}, minmax(0, 1fr))`;
  game.tiles = Array.from({ length: rows }, () => []);
  addStructure(settings.isForward ? start : product);

  for (let c = 0; c < steps; c++) {
    const column = makeEl('div', 'column');
    for (let r = 0; r < rows; r++) column.append(makeTile(r, c));
    game.columns[c] = column;
    frag.append(column);

    // Intermediate after this column. Forward: the product of step c.
    // Retro: the precursor of the step shown in column c.
    if (c < steps - 1) {
      const intermediate = makeEl('div', 'intermediate');
      intermediate.dataset.index = settings.isForward ? c : steps - 2 - c;
      game.intermediates[c] = intermediate;
      addStructure(intermediate);
    }
  }

  addStructure(settings.isForward ? product : start);
  board.replaceChildren(frag);
  markActiveRow();
}

// Class boards grow one row at a time, up to maxGuesses.
function addRow() {
  const r = game.tiles.length;
  game.tiles.push([]);
  game.columns.forEach((column, c) => column.append(makeTile(r, c)));
}

function renderKeyboard(reagents) {
  const frag = document.createDocumentFragment();
  for (const id of reagents) {
    const key = makeEl('div', 'key reagent');
    key.setAttribute('role', 'button');
    key.setAttribute('aria-label', id);
    key.dataset.reagent = id;
    key.append(makeFace(id));
    game.keys.set(id, key);
    frag.append(key);
  }

  const enter = makeEl('div', 'key action-key enter-button', 'Enter');
  enter.setAttribute('role', 'button');
  const del = makeEl('div', 'key action-key delete-button');
  del.setAttribute('role', 'button');
  del.setAttribute('aria-label', 'Delete');
  del.innerHTML = BACKSPACE_ICON;

  frag.append(makeEl('div', 'key-row-break'), enter, del);
  $('keyboard').replaceChildren(frag);
}

function markActiveRow() {
  game.tiles.forEach((row, r) => {
    row.forEach((tile) => tile.classList.toggle('active', r === game.row && !game.over));
  });
}

function canPlay() {
  return game.takingInput && !game.over && !openModalId();
}

function addReagent(id) {
  if (game.col >= game.width) return;
  const tile = game.tiles[game.row][game.col];
  tile.dataset.reagent = id;
  tile.replaceChildren(makeFace(id));
  tile.classList.add('filled');
  game.col++;
}

function removeReagent() {
  if (game.col === 0) return;
  game.col--;
  const tile = game.tiles[game.row][game.col];
  delete tile.dataset.reagent;
  tile.replaceChildren();
  tile.classList.remove('filled');
}

function submitGuess() {
  if (game.col < game.width) {
    showNotification('Fill in every step first!');
    return;
  }

  const token = game.token;
  const row = game.row;
  const guess = game.tiles[row].map((tile) => tile.dataset.reagent);
  const result = scoreGuess(guess, game.answer, game.accepts);
  game.takingInput = false;
  game.guesses.push(guess);
  game.results.push(result);
  if (game.saveSlot) {
    game.saveSlot.guesses = game.guesses;
    saveStore();
  }

  result.forEach((status, c) => {
    setTimeout(() => {
      if (token !== game.token) return;
      const tile = game.tiles[row][c];
      tile.classList.add('flip');
      setTimeout(() => {
        if (token !== game.token) return;
        tile.classList.add(status);
        markKey(guess[c], status);
        if (status === 'correct') revealIntermediate(c);
      }, FLIP_REVEAL_MS);
    }, c * FLIP_STAGGER_MS);
  });

  setTimeout(() => {
    if (token !== game.token) return;
    finishRow(result);
    if (game.over) {
      setTimeout(() => {
        if (token === game.token) openStats();
      }, GAME_OVER_DELAY_MS);
    }
  }, game.width * FLIP_STAGGER_MS);
}

// Move on to the next row, or end the game. `instant` skips animations.
function finishRow(result, instant = false) {
  game.row++;
  game.col = 0;
  if (result.every((s) => s === 'correct')) {
    endGame(true, instant);
  } else if (game.row >= game.maxGuesses) {
    endGame(false, instant);
  } else {
    if (game.row >= game.tiles.length) {
      addRow();
      if (!instant) game.tiles[game.row][0].scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }
    game.takingInput = true;
    markActiveRow();
  }
}

function endGame(won, instant = false) {
  game.over = true;
  game.won = won;
  markActiveRow();
  if (!won) game.intermediates.forEach((_, c) => revealIntermediate(c, instant));
  if (game.mode === 'daily') recordDailyResult();
  if (game.mode === 'class') recordClassResult();
  updateBoardSchemeButton();
}

// Re-apply saved guesses instantly (no animation) after a refresh.
function restoreGuesses(guesses) {
  for (const guess of guesses) {
    if (game.over) break;
    if (game.row >= game.tiles.length) addRow();
    guess.forEach(addReagent);
    const result = scoreGuess(guess, game.answer, game.accepts);
    game.guesses.push(guess);
    game.results.push(result);
    result.forEach((status, c) => {
      game.tiles[game.row][c].classList.add('restored', 'flip', status);
      markKey(guess[c], status);
      if (status === 'correct') revealIntermediate(c, true);
    });
    finishRow(result, true);
  }
  if (game.over) {
    const token = game.token;
    setTimeout(() => {
      if (token === game.token) openStats();
    }, 400);
  }
}

// Keyboard keys keep their best status: correct > present > absent.
function markKey(id, status) {
  const key = game.keys.get(id);
  if (!key) return;
  const current = Object.keys(STATUS_RANK).find((s) => key.classList.contains(s));
  if (current && STATUS_RANK[current] >= STATUS_RANK[status]) return;
  key.classList.remove('absent', 'present', 'correct');
  key.classList.add(status);
}

function revealIntermediate(col, instant = false) {
  const el = game.intermediates[col];
  if (!el || el.classList.contains('flip')) return;
  const src = reactionSrc(`int${el.dataset.index}`);
  el.replaceChildren(makeImg(src, 'Intermediate'));
  if (instant) el.classList.add('restored');
  el.classList.add('flip');
  makeZoomable(el, src, 'Intermediate');
}

// After a loss: the answer, left to right as on the board. When the steps
// have the paper's conditions, they're listed step by step instead (after a
// win too), so every game ends with what the authors actually used.
// The full scheme (with the paper's conditions) is a button below.
function renderAnswerReveal() {
  const box = $('answerReveal');
  $('schemeButton').hidden = !(game.over && game.scheme);
  if (game.won) {
    $('gameOverDetail').textContent = '';
    box.replaceChildren();
    return;
  }
  $('gameOverDetail').textContent = 'The correct sequence was:';
  const frag = document.createDocumentFragment();
  game.answer.forEach((id, i) => {
    if (i > 0) frag.append(makeEl('span', 'answer-arrow', settings.isForward ? '→' : '←'));
    const tile = makeEl('span', 'answer-tile correct');
    tile.append(makeFace(id));
    frag.append(tile);
  });
  box.replaceChildren(frag);
}

// Below the board once the game is over, so the scheme can still be opened
// after the results are closed.
function updateBoardSchemeButton() {
  $('boardSchemeButton').hidden = !(game.over && game.scheme);
}

// ----------------------------------------------------------- stats modal --
// After a daily or practice game: the result plus daily stats. After a class
// problem: the result plus "next problem". From the header icon: daily stats.
function openStats() {
  const stats = getStats();
  const over = game.over;
  const classResult = over && game.mode === 'class';

  $('resultSection').hidden = !over;
  if (over) {
    const n = game.row;
    if (classResult) {
      $('gameOverMessage').textContent = game.won
        ? `Solved in ${n} attempt${n === 1 ? '' : 's'}!`
        : `Not solved in ${n} attempts`;
    } else {
      $('gameOverMessage').textContent = game.won
        ? `Success in ${n} generation${n === 1 ? '' : 's'}!`
        : 'Game over!';
    }
    renderAnswerReveal();
  }

  $('statsBody').hidden = classResult;
  $('statsActions').hidden = !over || classResult;
  $('classActions').hidden = !classResult;
  if (classResult) {
    const hasNext = game.problemIndex < game.assignment.problems.length - 1;
    $('nextProblemButton').hidden = !hasNext;
  }

  $('statPlayed').textContent = stats.played;
  $('statWinPct').textContent = stats.played ? Math.round((100 * stats.wins) / stats.played) : 0;
  $('statStreak').textContent = liveStreak(stats);
  $('statMaxStreak').textContent = stats.maxStreak;
  renderDistribution(stats);

  $('statsNote').textContent = over && game.mode === 'practice'
    ? "This was a practice game, so it doesn't count toward your stats."
    : stats.played === 0 ? 'Finish a daily puzzle to start your stats.' : '';
  $('nextPuzzle').hidden = !dailyFinishedToday();

  updateCountdown();
  clearInterval(countdownTimer);
  countdownTimer = setInterval(updateCountdown, 1000);
  openModal('statsModal');
}

function renderDistribution(stats) {
  const maxGuesses = Math.max(DAILY_SETTINGS.numGuesses, ...Object.keys(stats.distribution).map(Number));
  const counts = Array.from({ length: maxGuesses }, (_, i) => stats.distribution[i + 1] || 0);
  const biggest = Math.max(1, ...counts);
  const highlight = game.mode === 'daily' && game.over && game.won ? game.row : null;

  const frag = document.createDocumentFragment();
  counts.forEach((count, i) => {
    const row = makeEl('div', 'dist-row');
    const bar = makeEl('div', 'dist-bar', String(count));
    bar.style.width = `${Math.max(8, (100 * count) / biggest)}%`;
    if (i + 1 === highlight) bar.classList.add('highlight');
    row.append(makeEl('span', 'dist-label', String(i + 1)), bar);
    frag.append(row);
  });
  $('distribution').replaceChildren(frag);
}

function updateCountdown() {
  const now = new Date();
  const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  const secs = Math.max(0, Math.floor((midnight - now) / 1000));
  const pad = (n) => String(Math.floor(n)).padStart(2, '0');
  $('countdown').textContent = `${pad(secs / 3600)}:${pad((secs % 3600) / 60)}:${pad(secs % 60)}`;
}

// ----------------------------------------------------------------- share --
function shareText() {
  const score = `${game.won ? game.row : 'X'}/${game.maxGuesses}`;
  const direction = settings.isForward ? ' · Forward' : '';
  const title = game.mode === 'daily'
    ? `Synthordle ${formatDateKey(game.dailyDate)} · ${score}${direction}`
    : `Synthordle ${settings.set} #${settings.reactionID} (practice) · ${score}${direction}`;
  const grid = game.results.map((row) => row.map((s) => SHARE_EMOJI[s]).join('')).join('\n');
  return `${title}\n${grid}\n${SITE_URL}`;
}

// Phones get the native share sheet; computers copy to the clipboard.
async function shareResults() {
  const text = shareText();
  const isTouch = window.matchMedia('(pointer: coarse)').matches;
  if (isTouch && navigator.share) {
    try {
      await navigator.share({ text });
      return;
    } catch (err) {
      if (err.name === 'AbortError') return; // player closed the share sheet
    }
  }
  showNotification((await copyText(text)) ? 'Copied results to clipboard' : 'Could not copy results');
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // Older browsers / insecure contexts: fall back to a hidden textarea.
    const area = Object.assign(document.createElement('textarea'), { value: text });
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.append(area);
    area.select();
    let ok = false;
    try {
      ok = document.execCommand('copy');
    } catch {
      ok = false;
    }
    area.remove();
    return ok;
  }
}

// ---------------------------------------------------------------- modals --
function openModal(id) {
  const modal = $(id);
  modal.style.display = 'flex';
  modal.querySelector('.modal-card').scrollTop = 0;
  // Focus the main button so Enter/Space work, without scrolling to it.
  modal.querySelector('[data-autofocus]:not([hidden])')?.focus({ preventScroll: true });
}

function closeModal(id) {
  const modal = $(id);
  modal.style.display = 'none';
  if (modal.contains(document.activeElement)) document.activeElement.blur();
  if (id === 'statsModal') clearInterval(countdownTimer);
}

function openModalId() {
  return MODAL_IDS.find((id) => $(id).style.display === 'flex');
}

function openZoomStructure(src, label) {
  const img = makeImg(src, label);
  img.className = 'zoom-structure';
  $('zoomBody').replaceChildren(img);
  $('zoomCaption').textContent = label;
  $('zoomCaption').classList.remove('zoom-note');
  $('zoomCard').classList.remove('zoom-reagent-card', 'zoom-scheme-card');
  openZoom();
}

// `note` (the paper's conditions) is shown under the reagent when given.
function openZoomReagent(id, note = '') {
  const frame = makeEl('div', 'zoom-reagent');
  frame.append(makeFace(id));
  $('zoomBody').replaceChildren(frame);
  $('zoomCaption').replaceChildren();
  $('zoomCaption').classList.toggle('zoom-note', Boolean(note));
  if (note) $('zoomCaption').append(makeEl('span', 'zoom-note-label', 'In the paper: '), formatReagent(note));
  $('zoomCard').classList.remove('zoom-scheme-card');
  $('zoomCard').classList.add('zoom-reagent-card');
  openZoom();
}

function openZoom() {
  zoomArmed = false; // ignore the release of the press that opened it
  openModal('zoomModal');
}

// The whole scheme with the paper's conditions, after the game. On a narrow
// screen it scrolls sideways rather than shrinking out of legibility.
function openZoomScheme() {
  const frame = makeEl('div', 'zoom-scheme');
  frame.append(makeImg(game.scheme, 'Full scheme with the conditions used in the paper'));
  $('zoomBody').replaceChildren(frame);
  $('zoomCaption').textContent = 'Full scheme';
  $('zoomCaption').classList.remove('zoom-note');
  $('zoomCard').classList.remove('zoom-reagent-card');
  $('zoomCard').classList.add('zoom-scheme-card');
  openZoom();
}

// Settings form <-> settings object. The form is filled when the modal opens,
// so Cancel simply closes it without touching the current game.
async function openSettings() {
  $('numGuesses').value = settings.numGuesses;
  setRadio('direction', settings.isForward ? 'forward' : 'retro');
  setRadio('difficulty', settings.set === 'Easy' ? 'easy' : 'hard');
  await syncReactionSlider(settings.set === 'Class' ? 0 : settings.reactionID);
  openModal('settingsModal');
}

function saveSettings() {
  settings.reactionID = parseInt($('reactionID').value, 10) || 0;
  settings.numGuesses = parseInt($('numGuesses').value, 10) || 4;
  settings.isForward = radioValue('direction') === 'forward';
  settings.set = radioValue('difficulty') === 'hard' ? 'Hard' : 'Easy';
  closeModal('settingsModal');
  startGame({ mode: 'practice' });
}

function updateSliderLabels() {
  $('IDValue').textContent = $('reactionID').value;
  $('guessValue').textContent = $('numGuesses').value;
}

// Keep the reaction slider's range in step with the difficulty selected in
// the form (Easy and Hard have different numbers of puzzles). The max is set
// before the value so the browser doesn't clamp the value to a stale max.
async function syncReactionSlider(value) {
  const slider = $('reactionID');
  const wanted = value ?? (parseInt(slider.value, 10) || 0);
  try {
    const { reactions } = await loadData(radioValue('difficulty') === 'hard' ? 'Hard' : 'Easy');
    slider.max = reactions.length - 1;
    slider.value = clamp(wanted, 0, reactions.length - 1);
  } catch (err) {
    console.error(err);
  }
  updateSliderLabels();
}

async function randomizeReaction() {
  await syncReactionSlider();
  const slider = $('reactionID');
  slider.value = Math.floor(Math.random() * (Number(slider.max) + 1));
  updateSliderLabels();
}

// --------------------------------------------------------- notifications --
function showNotification(message) {
  const container = $('notificationContainer');
  const existing = container.querySelectorAll('.notification');
  if (existing.length >= 3) existing[0].remove();

  const note = makeEl('div', 'notification', message);
  container.append(note);

  setTimeout(() => {
    note.classList.add('fade-out');
    setTimeout(() => note.remove(), 500);
  }, 1500);
}

// ----------------------------------------------------------------- input --
// Press and hold a reagent key to see it enlarged (mainly for phones). The
// click that follows a long press is swallowed so it doesn't also type.
const longPress = { timer: null, x: 0, y: 0, fired: false };

function onKeyPointerDown(e) {
  longPress.fired = false;
  clearTimeout(longPress.timer);
  const key = e.target.closest('.reagent');
  if (!key) return;
  Object.assign(longPress, { x: e.clientX, y: e.clientY });
  longPress.timer = setTimeout(() => {
    longPress.fired = true;
    openZoomReagent(key.dataset.reagent);
  }, LONG_PRESS_MS);
}

function onKeyPointerMove(e) {
  if (Math.hypot(e.clientX - longPress.x, e.clientY - longPress.y) > 10) clearTimeout(longPress.timer);
}

function cancelLongPress() {
  clearTimeout(longPress.timer);
}

function onKeyboardClick(e) {
  if (longPress.fired) {
    longPress.fired = false;
    return;
  }
  if (!canPlay()) return;
  const key = e.target.closest('.key');
  if (!key) return;
  if (key.classList.contains('reagent')) addReagent(key.dataset.reagent);
  else if (key.classList.contains('enter-button')) submitGuess();
  else if (key.classList.contains('delete-button')) removeReagent();
}

// Click a structure, or a reagent already placed on the board, to enlarge it.
function onBoardClick(e) {
  const structure = e.target.closest('.zoomable');
  if (structure) {
    openZoomStructure(structure.dataset.zoomSrc, structure.dataset.zoomLabel);
    return;
  }
  // Just the tile: the paper's conditions are only shown once the game is
  // over, in the results and the full scheme.
  const tile = e.target.closest('.box');
  if (!tile || !tile.dataset.reagent) return;
  openZoomReagent(tile.dataset.reagent);
}

function onKeyDown(e) {
  if (e.key === 'Escape') {
    const id = openModalId();
    if (id) closeModal(id);
    return;
  }
  if (!canPlay()) return;
  // Let focused buttons and form controls handle their own Enter/Backspace.
  if (e.target.closest('button, input, select, textarea')) return;
  if (e.key === 'Backspace') {
    e.preventDefault();
    removeReagent();
  } else if (e.key === 'Enter') {
    e.preventDefault();
    submitGuess();
  }
}

// ------------------------------------------------------------------ init --
async function init() {
  const keyboard = $('keyboard');
  keyboard.addEventListener('click', onKeyboardClick);
  keyboard.addEventListener('pointerdown', onKeyPointerDown);
  keyboard.addEventListener('pointermove', onKeyPointerMove);
  keyboard.addEventListener('pointerup', cancelLongPress);
  keyboard.addEventListener('pointercancel', cancelLongPress);
  keyboard.addEventListener('contextmenu', (e) => {
    if (e.target.closest('.reagent')) e.preventDefault(); // no long-press menu
  });
  $('board').addEventListener('click', onBoardClick);
  document.addEventListener('keydown', onKeyDown);

  $('gearIcon').addEventListener('click', openSettings);
  $('statsIcon').addEventListener('click', openStats);
  $('classIcon').addEventListener('click', openClass);
  $('aboutIcon').addEventListener('click', () => openModal('aboutModal'));
  $('closeButton').addEventListener('click', () => closeModal('aboutModal'));
  $('saveSettings').addEventListener('click', saveSettings);
  $('cancelButton').addEventListener('click', () => closeModal('settingsModal'));
  $('dailyButton').addEventListener('click', () => {
    closeModal('settingsModal');
    playDaily();
  });
  $('randomizeButton').addEventListener('click', randomizeReaction);
  $('reactionID').addEventListener('input', updateSliderLabels);
  $('numGuesses').addEventListener('input', updateSliderLabels);
  document.querySelectorAll('input[name="difficulty"]').forEach((radio) => {
    radio.addEventListener('change', () => syncReactionSlider());
  });
  $('shareButton').addEventListener('click', shareResults);
  $('schemeButton').addEventListener('click', openZoomScheme);
  $('boardSchemeButton').addEventListener('click', openZoomScheme);
  $('playAgainButton').addEventListener('click', () => {
    closeModal('statsModal');
    openSettings();
  });

  // Class mode
  $('studentName').addEventListener('input', (e) => {
    classStore().name = e.target.value;
    saveStore();
  });
  $('assignmentsButton').addEventListener('click', () => {
    closeModal('statsModal');
    openClass();
  });
  $('nextProblemButton').addEventListener('click', () => {
    closeModal('statsModal');
    startAssignment(game.assignment, game.problemIndex + 1);
  });

  // Close a modal by clicking its dimmed backdrop or a [data-close] button.
  // The enlarged image closes on any click (but not the one that opened it).
  MODAL_IDS.forEach((id) => {
    $(id).addEventListener('click', (e) => {
      if (id === 'zoomModal') {
        if (zoomArmed) closeModal(id);
      } else if (e.target === e.currentTarget) {
        closeModal(id);
      }
    });
  });
  $('zoomModal').addEventListener('pointerdown', () => {
    zoomArmed = true;
  });
  document.querySelectorAll('[data-close]').forEach((btn) => {
    btn.addEventListener('click', () => closeModal(btn.dataset.close));
  });

  // The class button appears only when class.json is set up.
  loadClassConfig().then((cfg) => {
    classConfig = cfg;
    $('classIcon').hidden = !cfg;
  });

  // Today's puzzle (always drawn from the Hard set).
  try {
    const { reactions } = await loadData('Hard');
    dailyReactionID = dailyIndex(reactions.length);
  } catch (err) {
    console.error(err);
  }
  playDaily();
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', init);
} else {
  init();
}
