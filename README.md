# Synthordle
Thank you for playing Synthordle and for taking the time to look at our code! If you are interested in helping us build our library of problems, please reference the instruction below:

- To put in new reactions, please fill out this [**FORM**](https://docs.google.com/forms/d/e/1FAIpQLSdrkp0vub__NcmMhsBd3UnDHJgeTUCK9-VtqpDY_9ydUwbivw/viewform) !!

- **NOTE**: Synthordle only supports sequences of up to **4 steps** (SM, TGT, and 3 Intermediates); anything more would inhibit mobile user experiences and therefore will not be incorporated.

- If you have any questions or suggestions, please reach out to us at kzong@scripps.edu and rshenvi@scripps.edu !

Contributions:
Problems 11, 12, 13, 14 -  Github user: y-oyama-lrcs

---

## Adding problems from ChemDraw

`tools/import_scheme.py` turns ChemDraw schemes into finished problems: structure images, the `reactions.json` entry, a tile for each step, the arrow text as each step's conditions, and a picture of the whole scheme that players can open at the end of the game.

**First time only:** `brew install poppler`, then `pip3 install pillow openpyxl`.

**Draw** each problem left to right: starting material → intermediates → target, up to 4 arrows. House style:

- a gray box around every structure (starting material, each intermediate, target), all the same size as in the template. Each image is cut to exactly its box, so structures keep the size you draw them at; keep each one inside its box (the import warns when one sticks out);
- the conditions as text over each arrow (text under the arrow is read too);
- nothing else on the page: no compound numbers, extra structures or brackets. Grouping things to line them up is fine.

**Save twice** from ChemDraw, named after the problem: *File → Save As → ChemDraw XML* (`Hard_12.cdxml`) and *File → Save As → PDF* (`Hard_12.pdf`). Use `Easy_3`, `Class_0` and so on for the other sets; a number that doesn't exist yet adds a new problem. Keep the files together in `local/schemes/` (not uploaded to GitHub).

**Import** a whole folder, or one file:

```bash
python3 tools/import_scheme.py local/schemes --dry-run      # look first
python3 tools/import_scheme.py local/schemes                # write
python3 tools/import_scheme.py local/schemes/Class_0.cdxml --credit "Ryan Shenvi" \
  --reference "<i>J. Am. Chem. Soc.</i> <b>2024</b>, <i>146</i>, 1234"
```

Each import also saves the whole scheme as drawn (`scheme.png`); at the end of the game, players can open it with **See the full scheme** to read the exact conditions. Re-importing an existing problem replaces its structure images and conditions but keeps its keyboard tiles, reference and credit (give `--reference`/`--credit` to change those, or `--retype` to switch its tiles to typed ones from the arrow text). Afterwards:

- open `local/import-review.html` to check every crop and step;
- the terminal ends with how many problems are done and which are still to draw.

## Reagent tiles

For a **new** problem, each step's tile is matched from the arrow text: first to an existing tile, ignoring case, spaces and punctuation (`m-CPBA` = `mCPBA`), then to an existing picture named after the same reagents in any order (`DMAP, Et3N, Ms2O` → `Ms2ODMAPEt3N`). Only when nothing matches does the arrow text become a new typed tile, or a new picture if a structure is drawn on the arrow. Different wording of the same reagent still makes separate tiles; the import flags likely matches (*looks like: …*), and you combine them in the tiles workbook:

```bash
python3 tools/reagent_tiles.py export    # writes local/reagent-tiles.xlsx
python3 tools/reagent_tiles.py apply     # after editing it
```

Edit the yellow columns:

| Column | Effect |
|---|---|
| Label | Text shown on the tile. |
| Category | The kind of transformation (e.g. oxidation). Keyboard decoys come from the same categories as the answers, so they're plausible. |
| Merge into | Another tile's key. This tile is replaced by that one in every problem, and its wording is remembered, so later imports of the same text go to the merged tile. |
| Also accept | Other keys that also count as correct wherever this tile is the answer. |

*Looks like* lists probable duplicates. Run `export` again before the next round of edits.

### Generic tiles: Δ, [O] and so on

The ChemDraw arrows keep the exact conditions (players see them in the full scheme at the end); the keyboard can use an abridged tile instead. Tiles are chosen **per reagent**: once DMP is merged into `[O]`, every problem using DMP shows `[O]`, and any later arrow that says "DMP" lands on `[O]` too.

1. Make the generic tile, as a picture in the same style as the rest of the keyboard:
   `python3 tools/reagent_tiles.py picture reduction "[H]" --category reduction`
2. In the tiles workbook, set **Merge into** on each reagent that should use it, then `apply`.

Arrows that only heat (a temperature of 50 °C or more, or *reflux*, optionally with a solvent) go to the `heat` tile (Δ) automatically.

**Exceptions:** when one step should keep a specific tile, pin it, and merges and rules leave that step alone:

```bash
python3 tools/reagent_tiles.py step H16 1 DMP      # H16 step 1 shows DMP, not [O]
python3 tools/reagent_tiles.py step H16 1 --unpin  # back to the default
```

The keyboard never shows two tiles with the same text, and picks typed decoys for typed answers and picture decoys for picture answers, so a tile's style doesn't give it away. While problems are being redrawn, the old picture tiles stay on the problems that haven't been converted yet. Once every problem is converted, merge each leftover picture into its typed tile.

Labels and conditions are typeset automatically: numbers after a letter or bracket become subscripts (CH2Cl2, Et3N), *n-*/*t-*/*i-* prefixes, O*t*Bu and *then* are italic, and `hv` becomes hν. ChemDraw italics come through as `*italic*`; you can also use `^{2+}` and `_{x}`.

<details>
<summary>File formats</summary>

`reagents.json` holds the tiles: `"reagents": { "mcpba": { "label": "*m*-CPBA", "category": "oxidation", "accepts": [], "written": ["*m*-CPBA"] } }`. In `reactions.json` a step is a tile key, or `{ "key": "mcpba", "note": "conditions" }`. When running locally, `local/reagents.json` is read before `reagents.json`.

`reagents.json` can also point to a Google Sheet (`"sheet": "<link>"`) whose *Reagent keys* tab (Key, Label, Category, Also accept, Image) and *Steps* tab (Problem, Step, Standard key, Also accept, Paper's conditions) override the files live, without re-importing.
</details>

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

Problems that should never appear in the daily puzzle or practice go in the `Class` set. Draw them in the house style, save them as `Class_0.cdxml` / `Class_0.pdf`, `Class_1…`, and import them (see [Adding problems from ChemDraw](#adding-problems-from-chemdraw)). The first is `C0` in the assignments sheet, the next `C1`, and so on.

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


