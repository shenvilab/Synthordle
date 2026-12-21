'use strict';

/* =========================================================================
 * Synthordle
 * Pick the reagents, in order, that take the starting material (SM) to the
 * target (TGT). Puzzle data lives in {Hard,Easy}/reactions.json and images in
 * {Hard,Easy}/Reactions/<id>/ and {Hard,Easy}/Reagents/.
 *
 * The page opens on the daily puzzle. Its progress and the player's stats are
 * saved in the browser (localStorage), so refreshing doesn't reset it. Games
 * started from the settings modal are practice games and aren't counted.
 * ========================================================================= */

// ---------------------------------------------------------------- config --
const NUM_CHOICES = 14;          // reagent keys on the on-screen keyboard
const FLIP_STAGGER_MS = 1000;    // delay between tile flips
const FLIP_REVEAL_MS = 250;      // when a tile's colour appears mid-flip
const GAME_OVER_DELAY_MS = 600;  // pause before the results modal
const LONG_PRESS_MS = 450;       // press-and-hold on a key to enlarge it
const STATUS_RANK = { absent: 1, present: 2, correct: 3 };
const SHARE_EMOJI = { correct: '🟩', present: '🟨', absent: '⬜' };
const SITE_URL = 'https://shenvilab.github.io/Synthordle/';
const STORAGE_KEY = 'synthordle';
const DAILY_SETTINGS = { numGuesses: 4, isForward: false, isHard: true };
const MODAL_IDS = ['zoomModal', 'statsModal', 'aboutModal', 'settingsModal']; // topmost first

const BACKSPACE_ICON = `
  <svg viewBox="0 0 24 24" aria-hidden="true">
    <path d="M9 5h11a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H9l-6-7z" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/>
    <path d="M12 9.5l5 5M17 9.5l-5 5" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>
  </svg>`;

// ----------------------------------------------------------------- state --
// Player-adjustable settings (changed through the settings modal).
const settings = {
  reactionID: 0,
  ...DAILY_SETTINGS,
};

// Per-game state, reset by startGame().
const game = {
  token: 0,            // bumped on every new game so stale timers can bail out
  isDaily: false,
  dailyDate: null,     // 'YYYY-MM-DD' of the daily puzzle being played
  answer: [],          // reagent ids in on-screen order (reversed in retro mode)
  width: 0,            // number of steps
  row: 0,
  col: 0,
  tiles: [],           // tiles[row][col] -> element
  intermediates: [],   // intermediates[col] -> intermediate shown after that column
  keys: new Map(),     // reagent id -> keyboard key element
  guesses: [],         // submitted guesses (arrays of reagent ids)
  results: [],         // their scores (arrays of 'correct' / 'present' / 'absent')
  takingInput: false,
  over: false,
  won: false,
};

const dataCache = {};
let dailyReactionID = 0;
let countdownTimer = null;
let zoomArmed = false; // the enlarged image closes on a click that started inside it

// --------------------------------------------------------------- helpers --
const $ = (id) => document.getElementById(id);
const levelDir = (isHard) => (isHard ? 'Hard' : 'Easy');
const clamp = (n, min, max) => Math.min(Math.max(n, min), max);
const reagentSrc = (id) => `${levelDir(settings.isHard)}/Reagents/${encodeURIComponent(id)}.png`;
const reactionSrc = (name) => `${levelDir(settings.isHard)}/Reactions/${settings.reactionID}/${name}.png`;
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

// A reagent image with its built-in frame cropped off (see .face in CSS).
function makeFace(id) {
  const face = makeEl('span', 'face');
  face.append(makeImg(reagentSrc(id), id));
  return face;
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

function formatDateKey(key) {
  return parseDateKey(key).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
}

// --------------------------------------------------------------- storage --
// Everything saved lives under one localStorage key:
//   { daily: { date, reactionID, keyboard, guesses }, stats: { ... } }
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

function dailyFinishedToday() {
  return getStats().lastPlayedDate === dateKey();
}

// ------------------------------------------------------------------ data --
// Loads and caches a difficulty's reactions.json. `pool` is every reagent that
// can appear on the keyboard: the listed decoys plus every reagent used in any
// answer, so seeing a reagent on the keyboard never gives away that it's in
// the answer.
async function loadData(isHard) {
  const dir = levelDir(isHard);
  if (!dataCache[dir]) {
    dataCache[dir] = fetch(`${dir}/reactions.json`)
      .then((res) => {
        if (!res.ok) throw new Error(`${dir}/reactions.json: HTTP ${res.status}`);
        return res.json();
      })
      .then((data) => ({
        reactions: data.reactions,
        pool: [...new Set([...(data.reagents || []), ...data.reactions.flatMap((r) => r.sequence)])],
      }))
      .catch((err) => {
        delete dataCache[dir]; // allow a retry
        throw err;
      });
  }
  return dataCache[dir];
}

// Same puzzle for everyone on a given calendar day.
function dailyIndex(count) {
  const now = new Date();
  const dayOfYear = Math.floor((now - new Date(now.getFullYear(), 0, 0)) / 86400000);
  const x = Math.sin(dayOfYear) * 10000;
  return Math.floor((x - Math.floor(x)) * count);
}

// The answer reagents plus random decoys, shuffled.
function pickKeyboardReagents(pool, answer, count) {
  const picked = new Set(answer);
  const decoys = shuffle(pool.filter((r) => !picked.has(r)));
  for (const r of decoys) {
    if (picked.size >= count) break;
    picked.add(r);
  }
  return shuffle([...picked]);
}

// Wordle-style scoring that handles repeated reagents correctly: a reagent is
// only marked "present" as many times as it is still unaccounted for.
function scoreGuess(guess, answer) {
  const result = guess.map(() => 'absent');
  const unmatched = {};
  answer.forEach((reagent, i) => {
    if (guess[i] === reagent) result[i] = 'correct';
    else unmatched[reagent] = (unmatched[reagent] || 0) + 1;
  });
  guess.forEach((reagent, i) => {
    if (result[i] !== 'correct' && unmatched[reagent] > 0) {
      result[i] = 'present';
      unmatched[reagent]--;
    }
  });
  return result;
}

// ------------------------------------------------------------------ game --
// Today's daily puzzle, picking up where the player left off if they've
// already started it.
function playDaily() {
  const today = dateKey();
  const saved = store.daily && store.daily.date === today ? store.daily : null;
  Object.assign(settings, DAILY_SETTINGS, { reactionID: saved ? saved.reactionID : dailyReactionID });
  startGame({ daily: true });
}

async function startGame({ daily = false } = {}) {
  const token = ++game.token;
  game.takingInput = false;

  let data;
  try {
    data = await loadData(settings.isHard);
  } catch (err) {
    console.error(err);
    showNotification('Could not load puzzles. Please refresh.');
    return;
  }
  if (token !== game.token) return; // a newer game started while loading

  settings.reactionID = clamp(settings.reactionID, 0, data.reactions.length - 1);
  const reaction = data.reactions[settings.reactionID];
  const answer = [...reaction.sequence];
  if (!settings.isForward) answer.reverse();

  const today = dateKey();
  const saved = daily && store.daily && store.daily.date === today ? store.daily : null;
  const keyboard = saved && saved.keyboard && saved.keyboard.length
    ? saved.keyboard
    : pickKeyboardReagents(data.pool, answer, NUM_CHOICES);

  Object.assign(game, {
    isDaily: daily,
    dailyDate: daily ? today : null,
    answer,
    width: answer.length,
    row: 0,
    col: 0,
    tiles: [],
    intermediates: [],
    keys: new Map(),
    guesses: [],
    results: [],
    takingInput: true,
    over: false,
    won: false,
  });

  renderBoard();
  renderKeyboard(keyboard);
  renderPuzzleInfo(reaction);

  if (daily) {
    if (saved) {
      restoreGuesses(saved.guesses || []);
    } else {
      store.daily = { date: today, reactionID: settings.reactionID, keyboard, guesses: [] };
      saveStore();
    }
  }
}

function renderPuzzleInfo(reaction) {
  const reference = (reaction.reference || '').trim();
  $('reference').innerHTML = /^no reference$/i.test(reference) ? '' : reference;
  $('credit').textContent = reaction.credit ? `Submitted by: ${reaction.credit}` : '';
  $('modeLabel').textContent = game.isDaily
    ? `Daily puzzle · ${formatDateKey(game.dailyDate)}`
    : `Practice · ${settings.isHard ? 'Hard' : 'Easy'} #${settings.reactionID}`;
  $('modeLabel').classList.toggle('practice', !game.isDaily);
}

// Landscape: a flex row [end][column][intermediate][column]...[end].
// Portrait: the same elements on a CSS grid (see wordle.css). The grid has two
// narrow tracks per structure; structures fill the top row and each tile spans
// the two tracks between the structures it connects. The inline grid
// positions are ignored in landscape because the board is flex there.
function renderBoard() {
  const board = $('board');
  const frag = document.createDocumentFragment();
  const steps = game.width;
  const guesses = settings.numGuesses;
  const place = (el, col, row) => {
    el.style.gridColumn = `${col} / span 2`;
    el.style.gridRow = String(row);
  };

  let structureCount = 0;
  const addStructure = (el) => {
    place(el, 2 * structureCount + 1, 1);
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
  game.tiles = Array.from({ length: guesses }, () => []);
  addStructure(settings.isForward ? start : product);

  for (let c = 0; c < steps; c++) {
    const column = makeEl('div', 'column');
    for (let r = 0; r < guesses; r++) {
      const tile = makeEl('div', 'box');
      place(tile, 2 * c + 2, r + 2);
      game.tiles[r][c] = tile;
      column.append(tile);
    }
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
  const result = scoreGuess(guess, game.answer);
  game.takingInput = false;
  game.guesses.push(guess);
  game.results.push(result);
  if (game.isDaily) {
    store.daily.guesses = game.guesses;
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
  } else if (game.row >= settings.numGuesses) {
    endGame(false, instant);
  } else {
    game.takingInput = true;
    markActiveRow();
  }
}

function endGame(won, instant = false) {
  game.over = true;
  game.won = won;
  markActiveRow();
  if (!won) game.intermediates.forEach((_, c) => revealIntermediate(c, instant));
  if (game.isDaily) recordDailyResult();
}

// Re-apply today's saved guesses instantly (no animation) after a refresh.
function restoreGuesses(guesses) {
  for (const guess of guesses) {
    if (game.over) break;
    guess.forEach(addReagent);
    const result = scoreGuess(guess, game.answer);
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

// The answer in the same left-to-right order as the board.
function renderAnswerReveal(answer) {
  const frag = document.createDocumentFragment();
  answer.forEach((id, i) => {
    if (i > 0) frag.append(makeEl('span', 'answer-arrow', settings.isForward ? '→' : '←'));
    const tile = makeEl('span', 'answer-tile correct');
    tile.append(makeFace(id));
    frag.append(tile);
  });
  $('answerReveal').replaceChildren(frag);
}

// ----------------------------------------------------------- stats modal --
function openStats() {
  const stats = getStats();
  const over = game.over;

  // Result of the game on the board, if it's finished.
  $('resultSection').hidden = !over;
  if (over) {
    const n = game.row;
    $('gameOverMessage').textContent = game.won
      ? `Success in ${n} generation${n === 1 ? '' : 's'}!`
      : 'Game over!';
    $('gameOverDetail').textContent = game.won ? '' : 'The correct sequence was:';
    renderAnswerReveal(game.won ? [] : game.answer);
  }

  $('statPlayed').textContent = stats.played;
  $('statWinPct').textContent = stats.played ? Math.round((100 * stats.wins) / stats.played) : 0;
  $('statStreak').textContent = liveStreak(stats);
  $('statMaxStreak').textContent = stats.maxStreak;
  renderDistribution(stats);

  $('statsNote').textContent = over && !game.isDaily
    ? "This was a practice game, so it doesn't count toward your stats."
    : stats.played === 0 ? 'Finish a daily puzzle to start your stats.' : '';
  $('nextPuzzle').hidden = !dailyFinishedToday();
  $('statsActions').hidden = !over;

  updateCountdown();
  clearInterval(countdownTimer);
  countdownTimer = setInterval(updateCountdown, 1000);
  openModal('statsModal');
}

function renderDistribution(stats) {
  const maxGuesses = Math.max(DAILY_SETTINGS.numGuesses, ...Object.keys(stats.distribution).map(Number));
  const counts = Array.from({ length: maxGuesses }, (_, i) => stats.distribution[i + 1] || 0);
  const biggest = Math.max(1, ...counts);
  const highlight = game.isDaily && game.over && game.won ? game.row : null;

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
  const score = `${game.won ? game.row : 'X'}/${settings.numGuesses}`;
  const direction = settings.isForward ? ' · Forward' : '';
  const title = game.isDaily
    ? `Synthordle ${formatDateKey(game.dailyDate)} · ${score}${direction}`
    : `Synthordle ${settings.isHard ? 'Hard' : 'Easy'} #${settings.reactionID} (practice) · ${score}${direction}`;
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
  $('zoomCard').classList.remove('zoom-reagent-card');
  openZoom();
}

function openZoomReagent(id) {
  const frame = makeEl('div', 'zoom-reagent');
  frame.append(makeFace(id));
  $('zoomBody').replaceChildren(frame);
  $('zoomCaption').textContent = '';
  $('zoomCard').classList.add('zoom-reagent-card');
  openZoom();
}

function openZoom() {
  zoomArmed = false; // ignore the release of the press that opened it
  openModal('zoomModal');
}

// Settings form <-> settings object. The form is filled when the modal opens,
// so Cancel simply closes it without touching the current game.
async function openSettings() {
  $('numGuesses').value = settings.numGuesses;
  setRadio('direction', settings.isForward ? 'forward' : 'retro');
  setRadio('difficulty', settings.isHard ? 'hard' : 'easy');
  await syncReactionSlider(settings.reactionID);
  openModal('settingsModal');
}

function saveSettings() {
  settings.reactionID = parseInt($('reactionID').value, 10) || 0;
  settings.numGuesses = parseInt($('numGuesses').value, 10) || 4;
  settings.isForward = radioValue('direction') === 'forward';
  settings.isHard = radioValue('difficulty') === 'hard';
  closeModal('settingsModal');
  startGame();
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
    const { reactions } = await loadData(radioValue('difficulty') === 'hard');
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
  const tile = e.target.closest('.box');
  if (tile && tile.dataset.reagent) openZoomReagent(tile.dataset.reagent);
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
  $('playAgainButton').addEventListener('click', () => {
    closeModal('statsModal');
    openSettings();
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

  // Today's puzzle (always drawn from the Hard set).
  try {
    const { reactions } = await loadData(true);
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
