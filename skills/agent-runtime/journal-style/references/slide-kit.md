# Grid journal slide kit (1000 × 562.5)

Every value here is exact. Copy the JSON, then change only words, `left`/`top`,
and — where a component says so — `width`/`height`. One element per line; each
line is a complete `add_element` payload (no `id`).

## 1. Theme tokens

Pick one theme for the whole course. Replace each `{TOKEN}` in the JSON below
with the theme's value. Fixed colours (not tokens) are the same in every theme.

| Token | cream  | blush  | sky  | Role |
|---|---|---|---|---|
| `{BG}` | `#FFF6DF` | `#FFF5F8` | `#F2F8FF` | paper colour; text on dark band |
| `{STRIPE}` | `#EFEAD3` | `#F7E1E8` | `#DCEAF8` | grid stripe (background only) |
| `{ACC}` | `#E8672C` | `#FB7299` | `#2F86E8` | accent: the one thing to remember, numbers, arrows |
| `{ACCT}` | `#C9501A` | `#D6336C` | `#1660C2` | accent as small text (darker, readable) |
| `{ACCL}` | `#FFE3D2` | `#FFD9E4` | `#D4E8FF` | accent-light card / pill / tape |
| `{STICKY}` | `#FFE27A` | `#FFB8CB` | `#FFD966` | sticky notes, kicker, highlight band text |
| `{CARD}` | `#FFFDF6` | `#FFFCFD` | `#FCFDFF` | card face |
| `{BAR}` | `#ECE6D3` | `#F6DCE4` | `#D6E5F5` | Mac window title bar |

Fixed colours: ink / outline / hard shadow `#1D1D1F`; deep blue (eyebrow, sub-headline) `#1F4E79`;
caption grey `#655F66`; rule grey `#8E949C` with light grey card `#E4E6E9`; red (wrong, stop) `#B3261E`;
green (right) `#1E7B45` with light green `#E1F0D5`; chat bubbles `#DCE8F3` (learner) / `#F5F5F2` (AI).

Fonts (both are on the platform's slide font list): titles, big words, captions,
stamps → `ZCOOL KuaiLe`; everything else → `Noto Sans SC`. Never bold ZCOOL.

## 2. Page background (grid paper + pixel OpenMAIC mark)

One `patch_stage` op per page: `{"op":"set","path":"/content/canvas/background","value": <the line for your theme>}`.
The pixel **OpenMAIC** mark is part of this background (top-right, x 779–950, y 24–55):
keep that corner empty, never add the mark as an element, never paint over it.

**cream**

```json
{"type":"image","image":{"src":"data:image/svg+xml,%3Csvg%20xmlns=%27http://www.w3.org/2000/svg%27%20width=%271920%27%20height=%271080%27%20viewBox=%270%200%201920%201080%27%3E%3Cdefs%3E%3Cpattern%20id=%27g%27%20width=%2764%27%20height=%2764%27%20patternUnits=%27userSpaceOnUse%27%3E%3Crect%20width=%2764%27%20height=%2764%27%20fill=%27%23FFF6DF%27/%3E%3Crect%20y=%2762%27%20width=%2764%27%20height=%272%27%20fill=%27%23EFEAD3%27/%3E%3Crect%20width=%272%27%20height=%2764%27%20fill=%27%231F4E79%27%20fill-opacity=%27.09%27/%3E%3C/pattern%3E%3Cpath%20id=%27L%27%20d=%27M7,0h21v7h-21zM0,7h7v7h-7zM28,7h7v7h-7zM0,14h7v7h-7zM28,14h7v7h-7zM0,21h7v7h-7zM28,21h7v7h-7zM0,28h7v7h-7zM28,28h7v7h-7zM0,35h7v7h-7zM28,35h7v7h-7zM7,42h21v7h-21zM42,14h28v7h-28zM42,21h7v7h-7zM70,21h7v7h-7zM42,28h7v7h-7zM70,28h7v7h-7zM42,35h28v7h-28zM42,42h7v7h-7zM42,49h7v7h-7zM91,14h21v7h-21zM84,21h7v7h-7zM112,21h7v7h-7zM84,28h35v7h-35zM84,35h7v7h-7zM91,42h28v7h-28zM126,14h28v7h-28zM126,21h7v7h-7zM154,21h7v7h-7zM126,28h7v7h-7zM154,28h7v7h-7zM126,35h7v7h-7zM154,35h7v7h-7zM126,42h7v7h-7zM154,42h7v7h-7zM168,0h7v7h-7zM196,0h7v7h-7zM168,7h14v7h-14zM189,7h14v7h-14zM168,14h7v7h-7zM182,14h7v7h-7zM196,14h7v7h-7zM168,21h7v7h-7zM182,21h7v7h-7zM196,21h7v7h-7zM168,28h7v7h-7zM196,28h7v7h-7zM168,35h7v7h-7zM196,35h7v7h-7zM168,42h7v7h-7zM196,42h7v7h-7zM217,0h21v7h-21zM210,7h7v7h-7zM238,7h7v7h-7zM210,14h7v7h-7zM238,14h7v7h-7zM210,21h35v7h-35zM210,28h7v7h-7zM238,28h7v7h-7zM210,35h7v7h-7zM238,35h7v7h-7zM210,42h7v7h-7zM238,42h7v7h-7zM252,0h35v7h-35zM266,7h7v7h-7zM266,14h7v7h-7zM266,21h7v7h-7zM266,28h7v7h-7zM266,35h7v7h-7zM252,42h35v7h-35zM301,0h28v7h-28zM294,7h7v7h-7zM294,14h7v7h-7zM294,21h7v7h-7zM294,28h7v7h-7zM294,35h7v7h-7zM301,42h28v7h-28z%27/%3E%3C/defs%3E%3Crect%20width=%271920%27%20height=%271080%27%20fill=%27url%28%23g%29%27/%3E%3Cuse%20href=%27%23L%27%20x=%271498%27%20y=%2749%27%20fill=%27%23E8672C%27/%3E%3Cuse%20href=%27%23L%27%20x=%271495%27%20y=%2746%27%20fill=%27%231D1D1F%27/%3E%3C/svg%3E","size":"cover"}}
```

**blush**

```json
{"type":"image","image":{"src":"data:image/svg+xml,%3Csvg%20xmlns=%27http://www.w3.org/2000/svg%27%20width=%271920%27%20height=%271080%27%20viewBox=%270%200%201920%201080%27%3E%3Cdefs%3E%3Cpattern%20id=%27g%27%20width=%2764%27%20height=%2764%27%20patternUnits=%27userSpaceOnUse%27%3E%3Crect%20width=%2764%27%20height=%2764%27%20fill=%27%23FFF5F8%27/%3E%3Crect%20y=%2762%27%20width=%2764%27%20height=%272%27%20fill=%27%23F7E1E8%27/%3E%3Crect%20width=%272%27%20height=%2764%27%20fill=%27%2300A1D6%27%20fill-opacity=%27.13%27/%3E%3C/pattern%3E%3Cpath%20id=%27L%27%20d=%27M7,0h21v7h-21zM0,7h7v7h-7zM28,7h7v7h-7zM0,14h7v7h-7zM28,14h7v7h-7zM0,21h7v7h-7zM28,21h7v7h-7zM0,28h7v7h-7zM28,28h7v7h-7zM0,35h7v7h-7zM28,35h7v7h-7zM7,42h21v7h-21zM42,14h28v7h-28zM42,21h7v7h-7zM70,21h7v7h-7zM42,28h7v7h-7zM70,28h7v7h-7zM42,35h28v7h-28zM42,42h7v7h-7zM42,49h7v7h-7zM91,14h21v7h-21zM84,21h7v7h-7zM112,21h7v7h-7zM84,28h35v7h-35zM84,35h7v7h-7zM91,42h28v7h-28zM126,14h28v7h-28zM126,21h7v7h-7zM154,21h7v7h-7zM126,28h7v7h-7zM154,28h7v7h-7zM126,35h7v7h-7zM154,35h7v7h-7zM126,42h7v7h-7zM154,42h7v7h-7zM168,0h7v7h-7zM196,0h7v7h-7zM168,7h14v7h-14zM189,7h14v7h-14zM168,14h7v7h-7zM182,14h7v7h-7zM196,14h7v7h-7zM168,21h7v7h-7zM182,21h7v7h-7zM196,21h7v7h-7zM168,28h7v7h-7zM196,28h7v7h-7zM168,35h7v7h-7zM196,35h7v7h-7zM168,42h7v7h-7zM196,42h7v7h-7zM217,0h21v7h-21zM210,7h7v7h-7zM238,7h7v7h-7zM210,14h7v7h-7zM238,14h7v7h-7zM210,21h35v7h-35zM210,28h7v7h-7zM238,28h7v7h-7zM210,35h7v7h-7zM238,35h7v7h-7zM210,42h7v7h-7zM238,42h7v7h-7zM252,0h35v7h-35zM266,7h7v7h-7zM266,14h7v7h-7zM266,21h7v7h-7zM266,28h7v7h-7zM266,35h7v7h-7zM252,42h35v7h-35zM301,0h28v7h-28zM294,7h7v7h-7zM294,14h7v7h-7zM294,21h7v7h-7zM294,28h7v7h-7zM294,35h7v7h-7zM301,42h28v7h-28z%27/%3E%3C/defs%3E%3Crect%20width=%271920%27%20height=%271080%27%20fill=%27url%28%23g%29%27/%3E%3Cuse%20href=%27%23L%27%20x=%271498%27%20y=%2749%27%20fill=%27%23FB7299%27/%3E%3Cuse%20href=%27%23L%27%20x=%271495%27%20y=%2746%27%20fill=%27%231D1D1F%27/%3E%3C/svg%3E","size":"cover"}}
```

**sky**

```json
{"type":"image","image":{"src":"data:image/svg+xml,%3Csvg%20xmlns=%27http://www.w3.org/2000/svg%27%20width=%271920%27%20height=%271080%27%20viewBox=%270%200%201920%201080%27%3E%3Cdefs%3E%3Cpattern%20id=%27g%27%20width=%2764%27%20height=%2764%27%20patternUnits=%27userSpaceOnUse%27%3E%3Crect%20width=%2764%27%20height=%2764%27%20fill=%27%23F2F8FF%27/%3E%3Crect%20y=%2762%27%20width=%2764%27%20height=%272%27%20fill=%27%23DCEAF8%27/%3E%3Crect%20width=%272%27%20height=%2764%27%20fill=%27%2300A1D6%27%20fill-opacity=%27.13%27/%3E%3C/pattern%3E%3Cpath%20id=%27L%27%20d=%27M7,0h21v7h-21zM0,7h7v7h-7zM28,7h7v7h-7zM0,14h7v7h-7zM28,14h7v7h-7zM0,21h7v7h-7zM28,21h7v7h-7zM0,28h7v7h-7zM28,28h7v7h-7zM0,35h7v7h-7zM28,35h7v7h-7zM7,42h21v7h-21zM42,14h28v7h-28zM42,21h7v7h-7zM70,21h7v7h-7zM42,28h7v7h-7zM70,28h7v7h-7zM42,35h28v7h-28zM42,42h7v7h-7zM42,49h7v7h-7zM91,14h21v7h-21zM84,21h7v7h-7zM112,21h7v7h-7zM84,28h35v7h-35zM84,35h7v7h-7zM91,42h28v7h-28zM126,14h28v7h-28zM126,21h7v7h-7zM154,21h7v7h-7zM126,28h7v7h-7zM154,28h7v7h-7zM126,35h7v7h-7zM154,35h7v7h-7zM126,42h7v7h-7zM154,42h7v7h-7zM168,0h7v7h-7zM196,0h7v7h-7zM168,7h14v7h-14zM189,7h14v7h-14zM168,14h7v7h-7zM182,14h7v7h-7zM196,14h7v7h-7zM168,21h7v7h-7zM182,21h7v7h-7zM196,21h7v7h-7zM168,28h7v7h-7zM196,28h7v7h-7zM168,35h7v7h-7zM196,35h7v7h-7zM168,42h7v7h-7zM196,42h7v7h-7zM217,0h21v7h-21zM210,7h7v7h-7zM238,7h7v7h-7zM210,14h7v7h-7zM238,14h7v7h-7zM210,21h35v7h-35zM210,28h7v7h-7zM238,28h7v7h-7zM210,35h7v7h-7zM238,35h7v7h-7zM210,42h7v7h-7zM238,42h7v7h-7zM252,0h35v7h-35zM266,7h7v7h-7zM266,14h7v7h-7zM266,21h7v7h-7zM266,28h7v7h-7zM266,35h7v7h-7zM252,42h35v7h-35zM301,0h28v7h-28zM294,7h7v7h-7zM294,14h7v7h-7zM294,21h7v7h-7zM294,28h7v7h-7zM294,35h7v7h-7zM301,42h28v7h-28z%27/%3E%3C/defs%3E%3Crect%20width=%271920%27%20height=%271080%27%20fill=%27url%28%23g%29%27/%3E%3Cuse%20href=%27%23L%27%20x=%271498%27%20y=%2749%27%20fill=%27%232F86E8%27/%3E%3Cuse%20href=%27%23L%27%20x=%271495%27%20y=%2746%27%20fill=%27%231D1D1F%27/%3E%3C/svg%3E","size":"cover"}}
```

## 3. Fixed page furniture (every page except the cover)

Eyebrow (section · step) + title (≤ 20 characters, one line) + footer (course name, page n / N).
```json
{"type":"text","left":50,"top":14,"width":620,"height":41,"rotate":0,"content":"<p style=\"font-size:14px;\"><strong>Part 1 · Intro</strong></p>","defaultFontName":"Noto Sans SC","defaultColor":"#1F4E79"}
{"type":"text","left":50,"top":40,"width":720,"height":70,"rotate":0,"content":"<p style=\"font-size:32px;\">What can you see?</p>","defaultFontName":"ZCOOL KuaiLe","defaultColor":"#1D1D1F"}
{"type":"text","left":50,"top":515,"width":600,"height":39,"rotate":0,"content":"<p style=\"font-size:13px;\">Course · Section</p>","defaultFontName":"Noto Sans SC","defaultColor":"#655F66"}
{"type":"text","left":800,"top":515,"width":150,"height":39,"rotate":0,"content":"<p style=\"font-size:13px;text-align:right;\">2 / 7</p>","defaultFontName":"Noto Sans SC","defaultColor":"#655F66"}
```
Content area: `left` 50–950, `top` 118–505. Footer sits at `top` 515.

## 4. Components

A shape that has a `shadow` must not carry a label — the shadow filter would also
hit the words. Put a separate `text` element on top (same box) as shown. Pills,
stamps and number circles have no shadow, so they carry their label inside.

**Card** (any size; `fill` = `{CARD}` normal, `{ACCL}` the key idea, `#E4E6E9` background info / rules people wrote, `#E1F0D5` right answer) + its text:
```json
{"type":"shape","left":50,"top":120,"width":435,"height":270,"rotate":0,"viewBox":[435,270],"path":"M12,0 L423,0 A12,12 0 0,1 435,12 L435,258 A12,12 0 0,1 423,270 L12,270 A12,12 0 0,1 0,258 L0,12 A12,12 0 0,1 12,0 Z","fixedRatio":false,"fill":"{CARD}","pathFormula":"roundRect","keypoints":[0.0444],"outline":{"color":"#1D1D1F","width":2.5,"style":"solid"},"shadow":{"h":3,"v":3,"blur":0,"color":"#1D1D1F"}}
{"type":"text","left":68,"top":134,"width":400,"height":58,"rotate":0,"content":"<p style=\"font-size:24px;\">Card title</p>","defaultFontName":"ZCOOL KuaiLe","defaultColor":"#1D1D1F"}
{"type":"text","left":68,"top":186,"width":400,"height":110,"rotate":0,"content":"<p style=\"font-size:16.5px;\">One to three sentences.</p>","defaultFontName":"Noto Sans SC","defaultColor":"#1D1D1F","lineHeight":1.65}
```
**Kicker** (cover only, rotated sticky label; box and text move together):
```json
{"type":"shape","left":50.0,"top":104.0,"width":300,"height":42,"rotate":-2,"viewBox":[300,42],"path":"M8,0 L292,0 A8,8 0 0,1 300,8 L300,34 A8,8 0 0,1 292,42 L8,42 A8,8 0 0,1 0,34 L0,8 A8,8 0 0,1 8,0 Z","fixedRatio":false,"fill":"{STICKY}","pathFormula":"roundRect","keypoints":[0.1905],"outline":{"color":"#1D1D1F","width":2.5,"style":"solid"},"shadow":{"h":3,"v":3,"blur":0,"color":"#1D1D1F"}}
{"type":"text","left":50.0,"top":104.0,"width":300,"height":42,"rotate":-2,"content":"<p style=\"font-size:15px;text-align:center;\"><strong>Series · Ten minutes</strong></p>","defaultFontName":"Noto Sans SC","defaultColor":"#1D1D1F"}
```
**Sticky note** (the question, the one-line takeaway; 1–2 lines):
```json
{"type":"shape","left":470.0,"top":262.0,"width":480,"height":72,"rotate":-1,"viewBox":[480,72],"path":"M8,0 L472,0 A8,8 0 0,1 480,8 L480,64 A8,8 0 0,1 472,72 L8,72 A8,8 0 0,1 0,64 L0,8 A8,8 0 0,1 8,0 Z","fixedRatio":false,"fill":"{STICKY}","pathFormula":"roundRect","keypoints":[0.1111],"outline":{"color":"#1D1D1F","width":2.5,"style":"solid"},"shadow":{"h":3,"v":3,"blur":0,"color":"#1D1D1F"}}
{"type":"text","left":470.0,"top":268.5,"width":480,"height":59.0,"rotate":-1,"content":"<p style=\"font-size:26px;text-align:center;\">What will we find out?</p>","defaultFontName":"ZCOOL KuaiLe","defaultColor":"#1D1D1F"}
```
**Pill** (tags, options A/B/C; width ≈ 16 × characters + 40):
```json
{"type":"shape","left":50,"top":378,"width":104,"height":38,"rotate":0,"viewBox":[104,38],"path":"M19.0,0 L85.0,0 A19.0,19.0 0 0,1 104,19.0 L104,19.0 A19.0,19.0 0 0,1 85.0,38 L19.0,38 A19.0,19.0 0 0,1 0,19.0 L0,19.0 A19.0,19.0 0 0,1 19.0,0 Z","fixedRatio":false,"fill":"{ACCL}","pathFormula":"roundRect","keypoints":[0.5],"outline":{"color":"#1D1D1F","width":2,"style":"solid"},"text":{"content":"<p style=\"font-size:15px;text-align:center;\"><strong>Botany</strong></p>","defaultFontName":"Noto Sans SC","defaultColor":"#1D1D1F","align":"middle"}}
{"type":"shape","left":470,"top":362,"width":130,"height":44,"rotate":0,"viewBox":[130,44],"path":"M22,0 L108,0 A22,22 0 0,1 130,22 L130,22 A22,22 0 0,1 108,44 L22,44 A22,22 0 0,1 0,22 L0,22 A22,22 0 0,1 22,0 Z","fixedRatio":false,"fill":"{CARD}","pathFormula":"roundRect","keypoints":[0.5],"outline":{"color":"#1D1D1F","width":2,"style":"solid"},"text":{"content":"<p style=\"font-size:16px;text-align:center;\"><span style=\"color:{ACC};\"><strong>A  </strong></span><strong>Option</strong></p>","defaultFontName":"Noto Sans SC","defaultColor":"#1D1D1F","align":"middle"}}
```
**Polaroid** (every picture goes in one; frame + image + caption + tape). Keep the image 10 px inside the frame, caption under it. `rotate` −2…2, all four elements the same angle:
```json
{"type":"shape","left":50.0,"top":120.0,"width":380,"height":340,"rotate":0,"viewBox":[380,340],"path":"M3,0 L377,0 A3,3 0 0,1 380,3 L380,337 A3,3 0 0,1 377,340 L3,340 A3,3 0 0,1 0,337 L0,3 A3,3 0 0,1 3,0 Z","fixedRatio":false,"fill":"{CARD}","pathFormula":"roundRect","keypoints":[0.0088],"outline":{"color":"#1D1D1F","width":2.5,"style":"solid"},"shadow":{"h":4,"v":4,"blur":0,"color":"#1D1D1F"}}
{"type":"image","left":60.0,"top":130.0,"width":360,"height":286,"rotate":0,"src":"<IMAGE_SRC>","fixedRatio":true,"outline":{"color":"#1D1D1F","width":1.5,"style":"solid"}}
{"type":"text","left":50.0,"top":417.2,"width":380,"height":45.5,"rotate":0,"content":"<p style=\"font-size:17px;text-align:center;\">Caption</p>","defaultFontName":"ZCOOL KuaiLe","defaultColor":"#1D1D1F"}
{"type":"shape","left":200.0,"top":108.0,"width":80,"height":24,"rotate":-4,"viewBox":[80,24],"path":"M2,0 L78,0 A2,2 0 0,1 80,2 L80,22 A2,2 0 0,1 78,24 L2,24 A2,2 0 0,1 0,22 L0,2 A2,2 0 0,1 2,0 Z","fixedRatio":false,"fill":"{ACCL}","pathFormula":"roundRect","keypoints":[0.0833],"outline":{"color":"#1D1D1F","width":1,"style":"solid"},"opacity":0.9}
```
**Numbered steps** (2–4 steps; row gap 80–100):
```json
{"type":"shape","left":475,"top":130,"width":30,"height":30,"rotate":0,"viewBox":[200,200],"path":"M 100 0 A 100 100 0 1 1 100 200 A 100 100 0 1 1 100 0 Z","fixedRatio":true,"fill":"{ACC}","pathFormula":"ellipse","outline":{"color":"#1D1D1F","width":2,"style":"solid"},"text":{"content":"<p style=\"font-size:15px;text-align:center;\"><strong>1</strong></p>","defaultFontName":"Noto Sans SC","defaultColor":"#FFFFFF","align":"middle"}}
{"type":"text","left":515,"top":124,"width":435,"height":88,"rotate":0,"content":"<p style=\"font-size:16.5px;\">First step.</p>","defaultFontName":"Noto Sans SC","defaultColor":"#1D1D1F","lineHeight":1.55}
{"type":"shape","left":475,"top":218,"width":30,"height":30,"rotate":0,"viewBox":[200,200],"path":"M 100 0 A 100 100 0 1 1 100 200 A 100 100 0 1 1 100 0 Z","fixedRatio":true,"fill":"{ACC}","pathFormula":"ellipse","outline":{"color":"#1D1D1F","width":2,"style":"solid"},"text":{"content":"<p style=\"font-size:15px;text-align:center;\"><strong>2</strong></p>","defaultFontName":"Noto Sans SC","defaultColor":"#FFFFFF","align":"middle"}}
{"type":"text","left":515,"top":212,"width":435,"height":88,"rotate":0,"content":"<p style=\"font-size:16.5px;\">Second step.</p>","defaultFontName":"Noto Sans SC","defaultColor":"#1D1D1F","lineHeight":1.55}
```
**Band** (one per course section at most; the conclusion line). Dark ink in cream/sky; in blush use `"fill":"{STICKY}"` with ink outline, title `#1D1D1F`, subline `{ACCT}`:
```json
{"type":"shape","left":50,"top":432,"width":900,"height":80,"rotate":0,"viewBox":[900,80],"path":"M6,0 L894,0 A6,6 0 0,1 900,6 L900,74 A6,6 0 0,1 894,80 L6,80 A6,6 0 0,1 0,74 L0,6 A6,6 0 0,1 6,0 Z","fixedRatio":false,"fill":"#1D1D1F","pathFormula":"roundRect","keypoints":[0.075]}
{"type":"text","left":68,"top":436,"width":864,"height":53,"rotate":0,"content":"<p style=\"font-size:22px;\">One conclusion</p>","defaultFontName":"ZCOOL KuaiLe","defaultColor":"{BG}"}
{"type":"text","left":68,"top":472,"width":864,"height":40,"rotate":0,"content":"<p style=\"font-size:13.5px;\">Add an example.</p>","defaultFontName":"Noto Sans SC","defaultColor":"{STICKY}"}
```
**Quote bar** (closing line under two cards):
```json
{"type":"line","left":50,"top":424,"start":[0,0],"end":[0,76],"width":6,"style":"solid","color":"{ACC}","points":["",""]}
{"type":"text","left":66,"top":416,"width":884,"height":53,"rotate":0,"content":"<p style=\"font-size:22px;\">Conclusion</p>","defaultFontName":"ZCOOL KuaiLe","defaultColor":"#1D1D1F"}
{"type":"text","left":66,"top":454,"width":884,"height":42,"rotate":0,"content":"<p style=\"font-size:14px;\">A detail.</p>","defaultFontName":"Noto Sans SC","defaultColor":"#655F66"}
```
**Stamp** (right = green `#1E7B45`, wrong / “not this” = red `#B3261E`; one per page):
```json
{"type":"shape","left":770,"top":440,"width":160,"height":51.2,"rotate":-6,"viewBox":[160,51.2],"path":"M6,0 L154,0 A6,6 0 0,1 160,6 L160,45.2 A6,6 0 0,1 154,51.2 L6,51.2 A6,6 0 0,1 0,45.2 L0,6 A6,6 0 0,1 6,0 Z","fixedRatio":false,"fill":"{BG}","pathFormula":"roundRect","keypoints":[0.1172],"outline":{"color":"#B3261E","width":3,"style":"solid"},"text":{"content":"<p style=\"font-size:22px;text-align:center;\">Vegetable</p>","defaultFontName":"ZCOOL KuaiLe","defaultColor":"#B3261E","align":"middle"}}
{"type":"shape","left":68,"top":306,"width":150,"height":51.2,"rotate":-4,"viewBox":[150,51.2],"path":"M6,0 L144,0 A6,6 0 0,1 150,6 L150,45.2 A6,6 0 0,1 144,51.2 L6,51.2 A6,6 0 0,1 0,45.2 L0,6 A6,6 0 0,1 6,0 Z","fixedRatio":false,"fill":"{BG}","pathFormula":"roundRect","keypoints":[0.1172],"outline":{"color":"#1E7B45","width":3,"style":"solid"},"text":{"content":"<p style=\"font-size:22px;text-align:center;\">Fruit</p>","defaultFontName":"ZCOOL KuaiLe","defaultColor":"#1E7B45","align":"middle"}}
```
**Big number** (one per page; number in `{ACC}`, unit in ink):
```json
{"type":"text","left":50,"top":108,"width":420,"height":140.0,"rotate":0,"content":"<p style=\"font-size:100px;\"><span style=\"color:{ACC};\">1893</span><span style=\"font-size:34px;color:#1D1D1F;font-family:'Noto Sans SC';\"><strong> yr</strong></span></p>","defaultFontName":"ZCOOL KuaiLe","defaultColor":"{ACC}","lineHeight":1.2}
```
**Paper sheet** (original wording, a rule, a source; grey shadow) + label pill + text + source line:
```json
{"type":"shape","left":500,"top":118,"width":450,"height":300,"rotate":0,"viewBox":[450,300],"path":"M4,0 L446,0 A4,4 0 0,1 450,4 L450,296 A4,4 0 0,1 446,300 L4,300 A4,4 0 0,1 0,296 L0,4 A4,4 0 0,1 4,0 Z","fixedRatio":false,"fill":"{CARD}","pathFormula":"roundRect","keypoints":[0.0133],"outline":{"color":"#1D1D1F","width":2,"style":"solid"},"shadow":{"h":4,"v":4,"blur":0,"color":"#B4B9C0"}}
{"type":"shape","left":520,"top":136,"width":130,"height":32,"rotate":0,"viewBox":[130,32],"path":"M16.0,0 L114.0,0 A16.0,16.0 0 0,1 130,16.0 L130,16.0 A16.0,16.0 0 0,1 114.0,32 L16.0,32 A16.0,16.0 0 0,1 0,16.0 L0,16.0 A16.0,16.0 0 0,1 16.0,0 Z","fixedRatio":false,"fill":"{ACCL}","pathFormula":"roundRect","keypoints":[0.5],"outline":{"color":"#1D1D1F","width":2,"style":"solid"},"text":{"content":"<p style=\"font-size:14px;text-align:center;\"><strong>Source</strong></p>","defaultFontName":"Noto Sans SC","defaultColor":"#1D1D1F","align":"middle"}}
{"type":"text","left":520,"top":180,"width":410,"height":170,"rotate":0,"content":"<p style=\"font-size:18px;\">A rule or quotation.</p>","defaultFontName":"Noto Sans SC","defaultColor":"#1D1D1F","lineHeight":1.75}
{"type":"text","left":520,"top":356,"width":410,"height":52,"rotate":0,"content":"<p style=\"font-size:12.5px;\">Author, year</p>","defaultFontName":"Noto Sans SC","defaultColor":"#655F66"}
```
**Mac window** (every conversation with an AI, every app screen or file). Bubble height = 22 × lines + 30; next bubble `top` = previous bubble bottom + 30:
```json
{"type":"shape","left":50,"top":118,"width":540,"height":350,"rotate":0,"viewBox":[540,350],"path":"M10,0 L530,0 A10,10 0 0,1 540,10 L540,340 A10,10 0 0,1 530,350 L10,350 A10,10 0 0,1 0,340 L0,10 A10,10 0 0,1 10,0 Z","fixedRatio":false,"fill":"#FFFFFF","pathFormula":"roundRect","keypoints":[0.0286],"outline":{"color":"#1D1D1F","width":2.5,"style":"solid"},"shadow":{"h":4,"v":4,"blur":0,"color":"#1D1D1F"}}
{"type":"shape","left":50,"top":118,"width":540,"height":28,"rotate":0,"viewBox":[540,28],"path":"M0,10 A10,10 0 0,1 10,0 L530,0 A10,10 0 0,1 540,10 L540,28 L0,28 Z","fixedRatio":false,"fill":"{BAR}","outline":{"color":"#1D1D1F","width":2.5,"style":"solid"}}
{"type":"shape","left":62,"top":127,"width":10,"height":10,"rotate":0,"viewBox":[200,200],"path":"M 100 0 A 100 100 0 1 1 100 200 A 100 100 0 1 1 100 0 Z","fixedRatio":true,"fill":"#FF5F57","pathFormula":"ellipse","outline":{"color":"#1D1D1F","width":1.5,"style":"solid"}}
{"type":"shape","left":78,"top":127,"width":10,"height":10,"rotate":0,"viewBox":[200,200],"path":"M 100 0 A 100 100 0 1 1 100 200 A 100 100 0 1 1 100 0 Z","fixedRatio":true,"fill":"#FEBC2E","pathFormula":"ellipse","outline":{"color":"#1D1D1F","width":1.5,"style":"solid"}}
{"type":"shape","left":94,"top":127,"width":10,"height":10,"rotate":0,"viewBox":[200,200],"path":"M 100 0 A 100 100 0 1 1 100 200 A 100 100 0 1 1 100 0 Z","fixedRatio":true,"fill":"#28C840","pathFormula":"ellipse","outline":{"color":"#1D1D1F","width":1.5,"style":"solid"}}
{"type":"text","left":120,"top":114,"width":400,"height":36,"rotate":0,"content":"<p style=\"font-size:12px;text-align:center;\"><strong> AI  chat</strong></p>","defaultFontName":"Noto Sans SC","defaultColor":"#3A363B"}
{"type":"text","left":241.2,"top":150,"width":334.8,"height":37,"rotate":0,"content":"<p style=\"font-size:11px;text-align:right;\"><strong>You</strong></p>","defaultFontName":"Noto Sans SC","defaultColor":"#8E949C"}
{"type":"shape","left":241.2,"top":176,"width":334.8,"height":52,"rotate":0,"viewBox":[334.8,52],"path":"M12,0 L322.8,0 A12,12 0 0,1 334.8,12 L334.8,40 A12,12 0 0,1 322.8,52 L12,52 A12,12 0 0,1 0,40 L0,12 A12,12 0 0,1 12,0 Z","fixedRatio":false,"fill":"#DCE8F3","pathFormula":"roundRect","keypoints":[0.2308],"outline":{"color":"#1D1D1F","width":2,"style":"solid"}}
{"type":"text","left":241.2,"top":176,"width":334.8,"height":52,"rotate":0,"content":"<p style=\"font-size:14.5px;\">Question</p>","defaultFontName":"Noto Sans SC","defaultColor":"#1D1D1F","lineHeight":1.55}
{"type":"text","left":64,"top":232,"width":432.0,"height":37,"rotate":0,"content":"<p style=\"font-size:11px;\"><strong>AI</strong></p>","defaultFontName":"Noto Sans SC","defaultColor":"#8E949C"}
{"type":"shape","left":64,"top":258,"width":432.0,"height":82,"rotate":0,"viewBox":[432.0,82],"path":"M12,0 L420.0,0 A12,12 0 0,1 432.0,12 L432.0,70 A12,12 0 0,1 420.0,82 L12,82 A12,12 0 0,1 0,70 L0,12 A12,12 0 0,1 12,0 Z","fixedRatio":false,"fill":"#F5F5F2","pathFormula":"roundRect","keypoints":[0.1463],"outline":{"color":"#1D1D1F","width":2,"style":"solid"}}
{"type":"text","left":64,"top":258,"width":432.0,"height":82,"rotate":0,"content":"<p style=\"font-size:14.5px;\">AI  reply</p>","defaultFontName":"Noto Sans SC","defaultColor":"#1D1D1F","lineHeight":1.55}
```
**Dashed box** (what happens behind the scenes, side notes):
```json
{"type":"shape","left":625,"top":314,"width":325,"height":184,"rotate":0,"viewBox":[325,184],"path":"M10,0 L315,0 A10,10 0 0,1 325,10 L325,174 A10,10 0 0,1 315,184 L10,184 A10,10 0 0,1 0,174 L0,10 A10,10 0 0,1 10,0 Z","fixedRatio":false,"fill":"{BG}","pathFormula":"roundRect","keypoints":[0.0543],"outline":{"color":"#8E949C","width":2,"style":"dashed"}}
{"type":"text","left":641,"top":322,"width":295,"height":41,"rotate":0,"content":"<p style=\"font-size:15px;\"><strong>Title</strong></p>","defaultFontName":"Noto Sans SC","defaultColor":"#1F4E79"}
{"type":"text","left":641,"top":358,"width":295,"height":135,"rotate":0,"content":"<p style=\"font-size:15px;\">Line 1</p><p style=\"font-size:15px;\">Line 2</p>","defaultFontName":"Noto Sans SC","defaultColor":"#1D1D1F","lineHeight":1.75}
```
**Arrow** (`end` is relative to `left`/`top`):
```json
{"type":"line","left":426,"top":290,"start":[0,0],"end":[40,0],"width":3,"style":"solid","color":"{ACC}","points":["","arrow"]}
```

## 5. Layout maps

Boxes are `left, top, width, height`. Pick the map whose shape matches the
page's content, then build it from the components above. Do not use the same
map on two pages in a row.

| Map | When | Boxes |
|---|---|---|
| **Cover** | page 1 | kicker 50,104,300 · title text 50,158,520,155 (ZCOOL 54 px, two `<p>`, key word in `{ACC}`, `lineHeight` 1.25) · sub-headline 50,318,520,47 (18 px bold `#1F4E79`) · 3 pills at top 378 (x 50/168/286) · note 50,430,500,41 (14 px grey) · polaroid 585,96,360,380 rotate 2 |
| **Hook** | the opening question | polaroid 50,120,380,340 rotate −1.5 · story card 470,120,480,118 + text · sticky question 470,262,480,72 · option pills at top 362 · hint 470,420,480,41 |
| **Picture + steps** | a process, how something works | polaroid 50,122,380,300 · steps x 475 from top 128, gap 88 · band 50,432,900,80 |
| **Two cards** | compare, two views, right vs wrong | cards 50,120,435,270 and 515,120,435,270 (`{ACCL}` vs `#E4E6E9`) · heading + body inside · one stamp each at top 306 · quote bar 50,420 |
| **Three in a row** | sequence, three examples | polaroids or cards at x 50 / 360 / 670, width 280, top 120, height 220 · arrows between at y 230 · text under each at top 350 · `{ACCL}` strip 50,448,900,46 |
| **Big number** | one fact or date | big number 50,108,420 · explanation 50,250,420,130 · small polaroid 60,392,190,118 · paper sheet 500,118,450,300 · stamp 770,440 |
| **Dialogue** | asking an AI, an app, a chat | Mac window 50,118,540,350 · sticky 625,128,325,150 rotate 2 · dashed box 625,314,325,184 |
| **Summary** | last content page | band 50,118,900,86 · three cards at x 50 / 360 / 670, top 232, 280 × 206 (pill + ZCOOL 38 px word in `{ACC}` + one line) · next-page line 50,458,900,46 (16.5 px bold `{ACCT}`, ends with ▸) |

## 6. Text sizes (1000-wide canvas)

| Role | Size | Font | Height for 1 / 2 / 3 lines |
|---|---|---|---|
| Cover title | 54 px, `lineHeight` 1.25 | ZCOOL | 88 / 155 / — |
| Page title | 32 px | ZCOOL | 70 |
| Card heading, band title, quote | 22–26 px | ZCOOL | 53–59 |
| Body | 16–18 px, `lineHeight` 1.6–1.75 | Noto Sans SC | 46–52 / 72–83 / 98–115 |
| Eyebrow | 14 px bold `#1F4E79` | Noto Sans SC | 41 |
| Caption, footer, source | 12.5–14 px grey | Noto Sans SC | 39–41 |

Height = size × lineHeight × lines + 20. Never let words spill below the box:
shorten first, then widen, then step the size down by 1–2 px.
