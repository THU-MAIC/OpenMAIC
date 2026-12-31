"""Generate offline speech-only carriers from a fixed general Mandarin lexicon."""

import collections
import importlib.metadata
import json
import unicodedata
from pathlib import Path
from pypinyin.constants import PINYIN_DICT, PHRASES_DICT


def build():
    counts = collections.Counter("".join(PHRASES_DICT))
    pool = collections.defaultdict(list)
    for cp, variants in PINYIN_DICT.items():
        char = chr(cp)
        if "," in variants or not 0x4E00 <= cp <= 0x9FFF:
            continue
        key = unicodedata.normalize("NFC", variants.lower())
        if not any(c in key for c in "āáǎàōóǒòēéěèīíǐìūúǔùǖǘǚǜ"):
            continue
        try:
            code = char.encode("gb2312")
        except UnicodeEncodeError:
            continue
        # Prefer level-1 simplified characters and widely attested morphemes.
        pool[key].append((code[0] > 0xD7, -counts[char], cp, char))
    return {k: min(v)[-1] for k, v in sorted(pool.items())}


if __name__ == "__main__":
    assert importlib.metadata.version("pypinyin") == "0.55.0"
    table = build()
    dest = Path(__file__).with_name("tn_v14_carriers.json")
    dest.write_text(json.dumps(table, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(len(table))
