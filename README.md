# Synthordle
Thank you for playing Synthordle and for taking the time to look at our code! If you are interested in helping us build our library of problems, please reference the instruction below:

- To put in new reactions, please fill out this [**FORM**](https://docs.google.com/forms/d/e/1FAIpQLSdrkp0vub__NcmMhsBd3UnDHJgeTUCK9-VtqpDY_9ydUwbivw/viewform) !!

- **NOTE**: Synthordle only supports sequences of up to **4 steps** (SM, TGT, and 3 Intermediates); anything more would inhibit mobile user experiences and therefore will not be incorporated.

- If you have any questions or suggestions, please reach out to us at kzong@scripps.edu and rshenvi@scripps.edu !

Contributions:
Problems 11, 12, 13, 14 -  Github user: y-oyama-lrcs

---

## Adding a problem from ChemDraw

`tools/import_scheme.py` turns one ChemDraw scheme into a finished problem: structure images, the `reactions.json` entry, and the arrow text as each step's paper's conditions.

**Draw** the route left to right: starting material → intermediates → target, up to 4 arrows. House style:

- a gray box around every structure (starting material, each intermediate, target);
- the conditions as text over each arrow (text under the arrow is read too);
- nothing else on the page: no compound numbers, extra structures or brackets.

The boxes are left out of the images, even where a box touches its structure.

**Save twice** from ChemDraw: *File → Save As → ChemDraw XML (.cdxml)*, and *File → Save As → PDF* with the same name.

**Run** from the Synthordle folder (first time only: `brew install poppler` and `pip3 install pillow`):

```bash
python3 tools/import_scheme.py ~/Desktop/Smith2024.cdxml --set Class --credit "Ryan Shenvi" \
  --reference "<i>J. Am. Chem. Soc.</i> <b>2024</b>, <i>146</i>, 1234" --dry-run
```

It lists each step's reagent key and conditions. Drop `--dry-run` to write the files.

- Each step's key comes from the arrow text. If a picture with that name already exists (in any set) it is reused; otherwise the arrow text becomes a typed tile, saved in `reagents.json`. A reagent drawn as a structure over the arrow becomes a new picture.
- When it says *similar existing pictures*, the same reagent is probably already in the game under another name. Rerun with `--keys` (one per step, comma-separated) to reuse those names instead, so the keyboard doesn't show the same reagent twice.
- `--id N` replaces problem N (re-importing keeps its current keys); without it the problem is added at the end.
- Check the result locally (`python3 -m http.server 8000`) before pushing.

---

## Standard reagents and the paper's conditions

Each step's answer is a reagent **key**. Keys can come with accepted alternatives (also scored green) and with the conditions the paper used, which players see once a step is solved and at the end of the game. Nothing changes until you fill these in.

The easiest way to manage this is the review spreadsheet (`local/reagent-review.xlsx`; its first tab explains every column):

1. Upload it to Google Drive, open it and choose **File → Save as Google Sheets**.
2. Share it as **Anyone with the link → Viewer**.
3. Paste the link into `reagents.json`:

```json
{ "sheet": "https://docs.google.com/spreadsheets/d/…/edit", "keysTab": "Reagent keys", "stepsTab": "Steps", "reagents": {} }
```

The game reads two tabs. It finds columns by their header text, so keep row 1 as it is.

| Tab | Columns | What it does |
|---|---|---|
| Reagent keys | Key, Label, Category, Also accept, Image | One row per key. A **Label** shows typed text on the tile instead of a picture; leave it blank to keep the picture with the same name. **Also accept** lists other keys that count as correct. |
| Steps | Problem, Step, Standard key, Also accept (this step only), Paper's conditions | One row per step (`H12`, step 1 = from the starting material). A blank Standard key keeps the current reagent. Step-level Also accept replaces the key's own list. |

Labels and conditions are typeset automatically: numbers after a letter or bracket become subscripts (CH2Cl2, Et3N), *n-*/*t-*/*i-* prefixes, O*t*Bu and *then* are italic, and `hv` becomes hν. You can also use `^{2+}`, `_{x}`, `*italic*`, and a new line in the cell (or `\n`).

Without a sheet, the same information can go straight into the files: `reagents.json` → `"reagents": { "DMP": { "label": "", "category": "", "accepts": ["Swern"], "image": "" } }`, and in `reactions.json` a step can be an object instead of a name: `{ "key": "DMP", "accepts": [], "note": "conditions" }`. The sheet wins where both are set. When running locally, `local/reagents.json` is read before `reagents.json`.

---

## Using Synthordle in a class

Class mode lets TAs assign problems for each lecture. Students open them from the cap icon in the header, keep guessing until each problem is solved (up to 10 tries), then send their attempt counts to the course through a form.

The cap icon only appears once `class.json` has an assignments sheet. Until then the site works exactly as before.

### 1. The assignments sheet (TAs edit this)

Make a Google Sheet with these three column headers in row 1:

| Date | Title | Problems |
|---|---|---|
| 1/5/2027 | Lecture 1: Radical cyclizations | H12, H18, C0 |
| 1/7/2027 | Lecture 2: Ionic rearrangements | E3, C1, C2 |

- **Date:** the day the assignment appears for students (their local time). Rows with a future date stay hidden, so you can schedule the whole quarter ahead of time.
- **Title:** shown to students, and copied into their results.
- **Problems:** problem codes separated by commas. `H12` = Hard #12, `E3` = Easy #3, `C0` = Class #0. The number is the Reaction ID shown in the game's settings (counting starts at 0).

Share the sheet as **Anyone with the link → Viewer**, then paste its normal link (the one in the address bar) into `"assignmentsSheet"` in `class.json`. If the assignments aren't on the first tab, put the tab's name in `"assignmentsTab"`. Use the sheet's share link, not "Publish to web": browsers block the game from reading published links.

Changes to the sheet show up for students within a minute or two; no code or pushes needed. To check upcoming rows before their date, open the site with `?preview` at the end, e.g. `https://shenvilab.github.io/Synthordle/?preview`.

### 2. The results form (set up once)

Students' results go to a form you own, and the form's responses spreadsheet becomes your gradebook. Either Microsoft Forms or Google Forms works:

1. Create a form with three text questions: **Name**, **Assignment**, **Results**. Results spans several lines, so make it a **Long answer** question (Microsoft Forms) or a **Paragraph** question (Google Forms).
   - Microsoft Forms: under Settings, choose **Only people in my organization can respond** and **Record name**, so every response is tied to the student's Scripps login.
2. Turn on pre-filled answers:
   - Microsoft Forms: **…** menu → **Settings** → **Enable pre-filled answers**, then **…** → **Get pre-filled URL**.
   - Google Forms: **⋮** menu → **Get pre-filled link**.
3. Type these exact placeholders as the answers: `NAME_HERE`, `ASSIGNMENT_HERE`, `RESULTS_HERE`.
4. Copy the generated link and paste it into `"resultsForm"` in `class.json`.

When a student finishes every problem in an assignment, a **Submit results** button opens the form with everything filled in, e.g.:

- Name: `Jane Smith`
- Assignment: `2027-01-05 Lecture 1: Radical cyclizations`
- Results, in the same style as the game's share text (one block per problem, one row per guess):

  ```
  H12 · 3/10
  ⬜🟨⬜⬜
  🟨🟩⬜🟩
  🟩🟩🟩🟩

  H18 · X/10
  ...

  C0 · not attempted
  ```

The number after each problem code is how many attempts it took; `X/10` means it wasn't solved in 10 tries. Students can submit again if needed, and the form records the time of each response.

### 3. Class-only problems (optional)

Problems that should never appear in the daily puzzle or practice go in the `Class` folder, in the same format as `Hard`:

- `Class/reactions.json`: add entries to `"reactions"` just like `Hard/reactions.json`. The first one is `C0`, the next `C1`, and so on.
- `Class/Reactions/<number>/`: `sm.png`, `product.png`, and `int0.png`, `int1.png`, … for the intermediates.
- `Class/Reagents/<name>.png`: one image for **every** reagent used in a class problem, made with `ReagentBoxDONOTRESIZE.cdxml`. Copy images from `Hard/Reagents` if a reagent is already there.

Decoy reagents on the keyboard are drawn from both the Class and Hard sets.

### `class.json` settings

| Setting | What it does |
|---|---|
| `courseName` | Shown under "Class assignments" (optional) |
| `assignmentsSheet` | Link to the assignments Google Sheet. Leave empty to hide class mode |
| `assignmentsTab` | Tab name, if not the first tab (optional) |
| `resultsForm` | Pre-filled form link with `NAME_HERE`, `ASSIGNMENT_HERE`, `RESULTS_HERE` |
| `maxGuesses` | Tries per class problem before the answer is shown (default 10) |

### Trying it on your own computer

When the site runs locally (`python3 -m http.server 8000`, then `http://localhost:8000`), the game reads `local/class.json` before `class.json`. The `local/` folder is ignored by git, so you can test with a CSV file in place of the Google Sheet (`"assignmentsSheet": "local/assignments.csv"`) without affecting the live site.

### Good to know

- Progress is saved in each student's browser. Refreshing doesn't reset a problem, and a finished problem stays finished. Switching browsers or devices starts fresh.
- The answers live in the public `reactions.json` files, so a determined student could look them up. That's fine for practice and participation; don't rely on it for graded exams.


