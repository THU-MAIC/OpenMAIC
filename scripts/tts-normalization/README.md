# Speech text normalization v1.4

This opt-in Python utility prepares a spoken copy of a lesson segment for a TTS gateway. It runs offline with the Python standard library. It does not change OpenMAIC's default narration path, send requests or synthesize audio.

## Try it locally

From the repository root, run `cd scripts/tts-normalization` and start Python (tested on 3.9 and 3.12). Keep the modules and JSON table together.

```python
from tn_v14_guard import AmbiguousVariable, prepare_checked

source = "计算 (a+b)³。"
try:
    request = prepare_checked(source, domain="math")
except AmbiguousVariable as exc:
    # Ask the author for an explicit reading before synthesizing.
    print(exc)
    raise

print(request.text)           # 计算 A加B的和的立方。
print(request.run_native_tn)  # False
print(request.flags)          # ()
```

Keep the source for display, captions, search and export. Pass only `request.text` to the speech engine. Use `run_native_tn` to decide whether the engine should still expand entities such as numbers and units. Keep cleanup, sentence splitting and all audio settings unchanged. If the engine cannot disable its own normalization pass, check what text actually reaches synthesis.

| Input | Domain | Speech text | Review flags |
| --- | --- | --- | --- |
| 拼音 nǐ。 | `pinyin` | 拼音 你。 | None |
| We have read it. | `english` | We have red it. | None |
| We saw the bass. | `english` | We saw the bass. | `ambiguous:bass` |

## Choosing a reading

Use known lesson metadata where available. `prepare_checked(text, previous=(), subject=None, *, domain="auto")` accepts preceding source segments in chronological order and a subject or course title. The default `auto` uses cues in the segment and subject, falling back to the bundled v1.3 narration pipeline. Pass `plain` to skip domain rewrites. The adapter still applies Unicode NFC and selects the spoken side of `[[formula | spoken reading]]`.

- **Pinyin** (`pinyin`) requires an instructional cue such as 拼音 in the segment, subject or recent history. The adapter uses a single-reading Chinese character for a tone-marked syllable when possible. It flags older fallback mappings or missing entries. Check initials, isolated finals, neutral tones and the pauses between syllables by ear.
- **English** (`english`) uses nearby words and short clause context to choose a speech spelling for selected heteronyms. Conflicting or absent cues leave a candidate unchanged and add a flag. An unrelated cue within the window can still suggest the wrong sense. Spelling changes cannot guarantee stress or pronunciation.
- **Mathematics** (`math`, `algebra`, `calculus`) uses the expression tree to preserve grouping in powers, fractions, roots and functions. Algebra can read a spaced coefficient as multiplication. Calculus can interpret primes as derivatives. Use `physics` for measurements. If the source has already lost its grouping, supply a structured expression or a teacher-approved spoken reading.

The lower-level `tn_v14.prepare` can uppercase variables. The optional `prepare_checked` wrapper raises `AmbiguousVariable` for detected case collisions such as `x` and `X` in one math input. It checks single letters and some two-letter products. Unit abbreviations can trigger false positives. Longer products, Greek letters and distinctions across segments need separate review. For explicit pairs, the check inspects the spoken side.

Review flags before automatic use. A flag can indicate protected text, a fallback, an ambiguous reading or remaining entities. An empty tuple does not establish audible correctness. Use short lesson segments and review mixed-language material, names and code explicitly.

## Tests and table generation

Run these commands from this directory.

```sh
python3 -B -m unittest discover -v
```

Only rebuilding the bundled 1,028-entry character table needs an additional dependency. In a separate Python environment, run

```sh
python3 -m pip install pypinyin==0.55.0
python3 -B build_carriers.py
git diff -- tn_v14_carriers.json
```

The builder selects characters with one listed pronunciation and ranks them by GB2312 level, occurrence in dictionary phrases and code point. The data comes from [pypinyin](https://github.com/mozillazg/python-pinyin), including [pinyin-data](https://github.com/mozillazg/pinyin-data) and [phrase-pinyin-data](https://github.com/mozillazg/phrase-pinyin-data). See [the license notices](LICENSE-pypinyin.txt).
