# Bundled font licenses & attribution

`@openmaic/renderer` does **not** embed any font binaries. `fonts.css` only declares
`@font-face` rules whose `src` points at self-hosted woff2 files on object
storage (`https://file.maic.chat/fonts/<name>.woff2`). Serving those faces is a
form of redistribution, so each face below must be cleared for redistribution
and attributed here. This file is the font attribution/clearance record; it is
**separate** from the package's own `LICENSE` (MIT), which does not cover
the fonts.

> The importer does not remap fonts: it passes each slide's original
> `font-family` names through unchanged. A name only renders in one of the faces
> below if it matches; otherwise the browser falls back. This list mirrors
> `fonts.config.mjs`.

## Whitelist (5 SIL OFL-1.1 families)

| Family (`font-family`) | Chinese name | License | Redistribution | Copyright / source |
| ---------------------- | ------------ | ------- | :------------: | ------------------ |
| `SourceHanSans`   | 思源黑体 | SIL OFL 1.1 | ✅ | © 2014–2021 Adobe, Reserved Font Name "Source Han Sans" — https://github.com/adobe-fonts/source-han-sans |
| `SourceHanSerif`  | 思源宋体 | SIL OFL 1.1 | ✅ | © 2017–2021 Adobe, Reserved Font Name "Source Han Serif" — https://github.com/adobe-fonts/source-han-serif |
| `LXGWWenKai`      | 霞鹜文楷 | SIL OFL 1.1 | ✅ | © 2021–2026 LXGW (Reserved Font Names '霞鹜', '霞鶩', '落霞孤鹜', '落霞孤鶩', 'LXGW', with web-font delivery additional permission); © 2020 The Klee Project Authors — https://github.com/lxgw/LxgwWenKai ([license](./font-licenses/LXGWWenKai-OFL.txt)) |
| `ZhuQueFangSong`  | 朱雀仿宋 | SIL OFL 1.1 | ✅ | © 2023 Zhejiang JadeFoci Technology Co. LTD — https://www.jadefoci.com/ |
| `LongCang`        | 龙藏体   | SIL OFL 1.1 | ✅ | © 2018 The Long Cang Project Authors — https://github.com/google/fonts/tree/main/ofl/longcang ([license](./font-licenses/LongCang-OFL.txt)) |

### Picker aliases (`picker-fonts.css`)

The opt-in `picker-fonts.css` declares four other names for faces above, from
`FONT_ALIASES` in `fonts.config.mjs`. They are the Google Fonts names of the
same typefaces, which the `@openmaic/editor` default font picker writes into
slides. An alias is only another CSS `font-family` name: its rule points at the
same woff2 as its target, so no extra font is served and the font files are
unchanged.

| Alias (`font-family`) | Renders with      |
| --------------------- | ----------------- |
| `Noto Sans SC`        | `SourceHanSans`   |
| `Noto Serif SC`       | `SourceHanSerif`  |
| `LXGW WenKai`         | `LXGWWenKai`      |
| `Long Cang`           | `LongCang`        |

### Legacy compatibility mappings (`fonts.css`)

To keep previously authored courses rendering smoothly without rewriting stored
slide JSON, `fonts.css` also declares CSS-only compatibility mappings from
retired non-OFL family names (`LEGACY_FONT_ALIASES` in `fonts.config.mjs`) to
their SIL OFL-1.1 replacements. No retired font binaries are served.

| Legacy `font-family` | Renders with (`woff2`) |
| -------------------- | ---------------------- |
| `ZcoolHappy`         | `LongCang`             |
| `ZCOOL KuaiLe`       | `LongCang`             |
| `WenDingPLKaiTi`     | `LXGWWenKai`           |
| `AR PL KaitiM GB`    | `LXGWWenKai`           |

✅ = free to redistribute (bundle/embed/serve) under SIL OFL 1.1 as long as its
conditions are met (copyright notice and license travel with the font; not sold
on its own; reserved font names respected).

## SIL Open Font License 1.1

OFL §2 requires the copyright notice + license text to accompany every
redistributed copy. The shared OFL 1.1 notice covering all five faces is bundled
at [`font-licenses/OFL.txt`](./font-licenses/OFL.txt), with upstream license
files for the two replacement/reused faces at
[`font-licenses/LongCang-OFL.txt`](./font-licenses/LongCang-OFL.txt) and
[`font-licenses/LXGWWenKai-OFL.txt`](./font-licenses/LXGWWenKai-OFL.txt).

## Removed faces

Faces previously bundled or served that were **dropped** from the whitelist to
keep all served font assets strictly under SIL OFL 1.1:

- `ZcoolHappy` (`ZCOOL KuaiLe`) — custom free-use statement rather than SIL OFL;
  replaced in the picker by `Long Cang` (`LongCang.woff2`) with CSS fallback
  mappings in `fonts.css`.
- `WenDingPLKaiTi` (`AR PL KaitiM GB`) — Arphic Public License (1999), where
  format conversion constitutes modification; replaced via CSS fallback mappings
  in `fonts.css` pointing to `LXGWWenKai.woff2`.
- The FangZheng family (Hei / Kai / ShuSong / FangSong), MiSans, DeYiHei and
  several display faces — commercially licensed.
- `AlibabaPuHuiTi` — free for commercial **use**, but its license grants no
  explicit redistribution/re-host right (unlike OFL), so it was dropped to keep
  redistribution unambiguous.

If any face is added in the future, add a cleared license entry above first.
