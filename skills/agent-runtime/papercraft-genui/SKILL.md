---
name: papercraft-genui
title: "Papercraft GenUI"
description: Create an interactive paper pop-up book for a journey, field trip, story, or process with distinct places. Narration turns the pages as students explore paper pieces, lift flaps, move tabs, and check predictions. Use slides for derivations or data comparisons.
---

# Papercraft GenUI · paper pop-up book

[Creator credit for this skill](https://github.com/THU-MAIC/OpenMAIC/issues/2612#issuecomment-7911158331)

One `interactive` page holds a pop-up book. The book lies open on a desk; its
spread is a printed map. Each **station** (a place, a scene, a step) is a group
of cardstock pieces that fold up from the page on hinges when that page of the
book is shown, while the camera glides there. A paper card in the lower-left
corner explains the station and can carry a question. The teacher's narration
turns the pages; afterwards learners explore on their own: drag to look around,
scroll to zoom, click pieces, lift flaps, pull tabs, close the book and open it
again.

**Suggested lesson plan:** three to six short
slides that teach the idea → one pop-up book the teacher walks through station
by station with narration → a discussion → a quiz. A whole lesson made only of
book pages is too heavy; one book per lesson is the norm, two at most.

## The page has four parts — you write two

Start from `papercraft-genui/references/page-template.html` (read it in full).

| Part | What it is | Who writes it |
|---|---|---|
| 1. engine `PopBook` | rendering, paper texture, the open book and desk, hinge animation, tilt-shift camera, picking, flaps, sliders, sounds | **copy verbatim** from the template |
| 2. this book | what is printed on the spread, which pieces stand where, camera stops, the route | **you** |
| 3. the pages `STEPS` | for each page: which groups stand up, where the camera goes, the card text, the question, what to find | **you** |
| 4. page logic | card, paging, quiz, find, notes, messages from the platform | **copy verbatim** |

`references/sample-water-cycle.html` is a complete example book (The water cycle, five
pages, every interaction used once) — read it before writing your own.
The HTML includes the engine. Its readable source is in the repository at
`examples/interactive/popbook-engine.js`. For a long reference, compare
`lines` to `totalLines` and continue with `offset` until the needed section is complete.

## Platform rules (hard)

- three.js comes from the platform: keep the template's import map
  `"three": "/vendor/interactive/three@0.160.0/build/three.module.js"`
  exactly — no CDN, no other version. The page loads nothing else: no images,
  fonts or audio files. Everything is drawn by the art library and the pen.
- The whole page stays under ~90 KB (the fixed parts are ~53 KB; your book
  and pages ≤ 30 KB). At most ~90 pieces in one book.
- The fixed UI (title, card, tools) already fits the viewport; do not add
  fixed elements outside it.

## Part 2 — write this book

Coordinates: the spread is `size: [width, depth]` world units (80 × 56 is
right for 5–10 stations), centred on (0, 0). **x runs left → right, z runs
far → near** (larger z is lower on screen, closer to the viewer). The book's
spine runs along x = 0; keep important pieces at least 3 units off it.

```js
const book = PopBook.create({ size: [80, 56], paper: '#efe6d0', cover: '#7a3b2e', light: 'day', pieceScale: 1.3 });
```

| Option | Meaning |
|---|---|
| `paper` | colour of the printed spread (light, warm) |
| `cover` | hard-cover cloth colour around the pages (deep: `#7a3b2e`, `#2f5d6e`, `#3f5a3a`, `#4a3a5a`) |
| `light` | `'day'` (default), `'dusk'` (long warm shadows — endings, history), `'night'` (blue — use `glow` on lamps and windows) |
| `pieceScale` | overall piece size, 1.2–1.5 |
| `sound` / `life` | paper sounds on clicks and page turns (default on, only after the learner touches the page); gentle sway of pieces with `sway` (default on) |

**Print the spread** with `book.paint(p => { … })` — one coloured patch per
place, then paths, rivers and labels:

| Pen | Use |
|---|---|
| `p.blob(x, z, rx, rz, colour, seed)` | island, lawn, plaza, lake — irregular patch with a cream cut edge |
| `p.river([[x,z],…], width, colour)` · `p.road([[x,z],…], width)` | rivers with highlights, dirt roads |
| `p.field(x, z, w, d, colour, rows, rot)` · `p.pond(x, z, rx, rz)` · `p.dots(x, z, w, d, n, colour, seed, r)` | crop fields, ponds, scattered flowers / stones |
| `p.label('Tokyo', x, z, size)` | big place names printed on the page (size 1.4–2.4) |
| `p.rect / circle / ellipse / poly / line / curve / text` | anything else; `p.tone('#hex', k)` lightens (k>0) or darkens (k<0) |

**Stand pieces up** with `book.add(group, ART.xxx(…), { x, z, … })`:

| Option | Meaning |
|---|---|
| `group` | which page raises it. `'base'` stands on every page (trees, distant houses); every other name is a station |
| `x, z` | midpoint of the fold line |
| `yaw` (°, −25…25), `scale` (0.6–1.6), `lean` | turn, size, backward tilt |
| `id`, `label`, `note` | make it clickable: a click wiggles it and shows a paper note with `label` as heading and `note` (one or two sentences) |
| `sway` (0–1.5) | gentle idle sway for trees, flags, waves, clouds, birds |
| `glow: '#ffcc66'` | lit from inside (lanterns, windows at night) |

Layout: one station = 3–8 pieces inside roughly 12 × 8 units; neighbours at
least 2.5 apart sideways and staggered 1–3 in depth so they do not hide each
other; signs in front (larger z). Stations at least 12 apart. `'base'`:
10–25 pieces around the edges and between stations.

**Interactions** (use one or two kinds per book, each where it teaches something):

- **Click to learn** — any piece with `id` + `note`. Use for the 3–6 pieces
  that matter most; not for decoration.
- **Lift the flap** — something hidden under the page:
  `book.flap(group, { id, x, z, w, d, title, note, front: (p, w, d) => {…}, under: (p, w, d) => {…} })`.
  `front` draws the flap's face (origin top-left, size w × d), `under` draws
  what is printed beneath. A click folds it back; `STEPS[k].open: [id]` opens it
  when page k shows. Good for underground, inside, before/after, the answer.
- **Pull tab** — a piece that slides along a dashed groove:
  `book.slider(group, ART.xxx(…), { id, path: [[x,z],…], at: 0, label, note })`.
  Learners drag it; `STEPS[k].set: { id: 0…1 }` moves it. Good for a journey,
  a process that advances, before → after.
- **Find it** — on one page, ask learners to click several pieces:
  `find: { q: 'Look for …', ids: ['a','b','c'], names: ['rain','snow','spring'], done: '…' }`.

**Camera stops**: `book.stop('name', [x, z], distance)` — 30–44 frames one
station; `'fit'` frames the whole open book (use it for the overview page).
**Route** (optional): `book.route([[x,z], …])` — page k draws the dashed red
line up to point k (`STEPS[k].route` overrides k).

### Art library (`ART`)

All pieces are printed card with a cut edge; sizes are before `scale`.

| Kind | Pieces |
|---|---|
| plants | `tree(colour, trunk, fruit\|null)`, `pine(colour)`, `bamboo()`, `bush(colour, berry\|null)`, `flower(colour)`, `grass()`, `mushroom()` |
| land & sky | `hill(colour, w, h)`, `mountain(colour, w, h, snow\|null)`, `rock()`, `volcano()`, `cloud(colour, post)`, `sun(colour, post)`, `moon()`, `star()`, `bird(colour, post)`, `planet({c, ring})` — sky pieces stand on a thin stick of height `post` |
| buildings | `house({wall, roof, door, w, label})`, `tower({c, roof, levels, label})`, `gate({color, label, w})`, `castle({c, roof, label})`, `bridge({c, w})`, `windmill()`, `tent()`, `well()`, `fence(w)`, `stall()`, `lantern()` |
| people & animals | `person({robe, skin, hat: 'straw'\|'crown'\|'helmet'\|'cap'\|'scholar', prop: 'staff'\|'spear'\|'book'\|'flag'\|'basket'})`, `child({…})`, `cat()`, `dog()`, `deer()`, `rabbit()`, `horse()`, `tiger()`, `monkey()` |
| vehicles | `boat({c, sail})`, `car({c})`, `train({c, cars})`, `rocket()` |
| signs & things | `sign('two\nlines', {w, size})`, `banner('sign', {color})`, `flag('flag', {color})`, `coin('coin')`, `chest()`, `bars()`, `ingot('ten')`, `jar()`, `furnace()`, `palm()`, `peak(colour, 'A')` |

Signs: at most 3 lines of at most 6 characters. For anything else draw it:

```js
const vapor = ART.custom(1.8, 4, (p) => {        // width, height; (0,0) top-left, bottom edge = fold
  [[0.9, 3.5, 0.5], [0.6, 2.7, 0.42], [1.05, 2.0, 0.36]].forEach(([x, y, r]) => p.circle(x, y, r, '#e4f1f5'));
  p.poly([[0.55, 0.85], [0.9, 0.1], [1.25, 0.85]], '#5f9fb8');
});
```

Print colours: medium saturation, like offset printing — vermilion `#b5432d`,
ochre `#a8673a`, ink `#33241a`, grass `#7d9a5c`, pine `#3f6e45`, lake
`#3d7c8c`, sea `#8fc4d4`, gold `#e1b04a`, cream `#fbf3de`. Give each piece a
lighter and a darker tone of its colour (`p.tone`) — flat single-colour
pieces look cheap.

## Part 3 — the pages

```js
const STEPS = [
  { stop: 'sea', show: ['sea'], place: 'Stop 1 · Sea', sum: 'What can you see?',
    body: 'Keep each sentence focused on one fact.',
    quiz: { q: 'Predict …?', opts: ['…', '…', '…'], guess: true } },         // a guess, answered later
  { stop: 'cloud', show: ['sea', 'cloud'], place: '…', sum: '…', body: '…', set: { cloud: 0.15 }, keep: 'Remember this point.' },
  { stop: 'rain', show: ['rain'], place: '…', sum: '…', body: '…',
    find: { q: 'Find …', ids: ['rain', 'snow'], names: ['rain', 'snow'], done: 'Found them all! …' } },
  { stop: 'river', show: ['river'], place: '…', sum: '…', body: '…', open: ['under'] },
  { stop: 'all', show: ['sea', 'cloud', 'rain', 'river'], place: 'Review', sum: '…', body: '…',
    quiz: { q: 'Check …?', opts: ['…', '…', '…'], right: 1, yes: 'Correct. …', no: '…' },
    answer: ['Feedback on choice one', '…', '…'], reveal: 'Revisit the opening prediction.' },
];
```

- `show`: groups standing on this page (`'base'` always stands). The previous
  page's pieces fold down first, then these fold up.
- One page per station, 4–10 pages; the last page is usually the overview
  (`stop: 'all'` with `'fit'`, every group shown, full route).
- `sum` is what the learner sees, not a topic name. Card body ≤ 3 sentences.
  Facts must be true; say on the card when something in the scene is schematic.

## Narration drives the book

Put `widget_setState` right before the speech line it belongs to:

| `state` | Effect |
|---|---|
| `{"page": k}` | turn to page k (from 0): camera glides, pieces fold up, card changes |
| `{"page": k, "solve": true}` | reveal page k's question (or complete its find) |
| `{"page": k, "pick": "id"}` | wiggle piece `id` and show its note — use it when you say “Look here…” |
| `{"page": k, "open": ["id"]}` · `{"page": k, "set": {"id": 0.8}}` | lift a flap · move a pull-tab piece |

Write the tour as if pointing at the page: “Look at the snow on the peak” or “Drag the cloud to the right”.
One or two sentences per page, shorter than the card. The first line tells
learners they can drag, zoom and click the paper pieces. For a real question
say “Choose an answer on the card”, then `{"page": k, "solve": true}` and one
line that gives the answer. After the last page, a `discussion` fits well; end
with “After we discuss it, turn the pages and tap the pieces to explore”. The page plays no audio of its
own except quiet paper sounds after the learner clicks.

## Build flow (inside stage-design)

1. In the plan: the stations (3–8 pieces each, what is printed under them),
   which interaction goes where, each page's `sum`, the tour lines, where the
   question sits.
2. Plan one interactive simulation. Keep the template's engine and controls
   intact. Write parts 2 and 3 for this lesson and localize the visible labels.
3. Follow the active page authoring instructions. Pair each `widget_setState`
   with its `speech`, then add the reveal and an optional `discussion`. Verify
   that the saved page contains the complete HTML and matching actions.
   Correct any gaps with `patch_stage` and generate any missing audio when available.
4. Read the page back once and check the list below.

## Checks before you finish

- The import map is the platform address; no other URL appears in the page.
- Parts 1 and 4 match the template except for localized labels.
- Every `show` group exists; every `stop`, `open`, `set`, `find`, `pick` id is defined.
- No piece sits on the spine (|x| < 3) unless it is meant to; no two pieces
  hide each other's signs; every station fits in its camera stop.
- Every page in the narration has a `{"page": k}` before it; a page with a real
  question has a `solve` line.
- Page under ~90 KB, ≤ 90 pieces.
