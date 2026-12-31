"""Opt-in speech adapter. Use next to the v1.3 modules. Never edit display text."""

from dataclasses import dataclass
import json
from pathlib import Path
import re
import unicodedata
import narration
import tn_pinyin as py
from tn_v14_english import disambiguate
from tn_v14_math import formulas, spoken_math
from tn_units import normalize_units

VERSION = "1.4.0"
CARRIERS = json.loads(Path(__file__).with_name("tn_v14_carriers.json").read_text(encoding="utf-8"))
# The legacy lesson inventory also contains approximations and ambiguous
# characters. Use them only as a fallback and keep a review flag.
FALLBACK = {py.to_marked(k): v for k, v in py.SYLLABLE_HANZI.items()}
for k, v in [*py.INITIAL_HU.values(), *py.FINAL_HU.values()]:
    if v:
        FALLBACK.setdefault(py.to_marked(k), v)
CJK = re.compile(r"[一-鿿]")
MATH = re.compile(
    r"数学|代数|微积分|算法|几何|函数|公式|算式|行列式|方程|数列|对数|极限|导数|math|algebra|calculus",
    re.I,
)
PIN = re.compile(r"拼音|声母|韵母|音节|拼读|声调|\bpinyin\b", re.I)
TECH = re.compile(r"https?://|\S+@\S+|`|\b0[xX][\da-fA-F]+|(?:进制|编码|序列号|版本号)")
DATED = re.compile(r"\d+\s*(?:年|月|日|[:：])|\d{1,2}[-/]\d{1,2}[-/]\d{2,4}")


@dataclass(frozen=True)
class Prepared:
    text: str
    run_native_tn: bool
    flags: tuple = ()


def carriers(text, flags):
    tokens = py.normalize_segment(text, in_scope=True, pinyin_format="marked", policy="full").tokens
    parts = []
    offset = 0
    for idx, token in enumerate(tokens):
        between = text[offset : token.start]
        if idx and py.SEP_RE.match(between):
            between = "，"
        parts.append(between)
        key = token.reading.lower()
        out = CARRIERS.get(key)
        if not out:
            out = FALLBACK.get(key)
            flags.append(("legacy-carrier:" if out else "no-carrier:") + key)
        # Preserve syllable boundaries, particularly in syllabification drills.
        if parts[-1] and parts[-1].isspace() and idx:
            parts[-1] = "，"
        parts.append(out or token.text)
        offset = token.end
    parts.append(text[offset:])
    return "".join(parts)


def prepare(text, previous=(), subject=None, *, domain="auto"):
    """domain is curricular metadata, never inferred from a case ID.
    run_native_tn=False still requires ordinary text preparation and splitting.
    """
    if domain not in {
        "auto",
        "pinyin",
        "english",
        "math",
        "algebra",
        "calculus",
        "physics",
        "plain",
    }:
        raise ValueError("unknown domain")
    if not isinstance(text, str) or not text.strip():
        raise ValueError("empty speech")
    s = unicodedata.normalize("NFC", narration.unwrap_paired_formulas(text))
    if TECH.search(s) or DATED.search(s) or domain == "plain":
        return Prepared(s, True, ("protected",))
    flags = []
    topic = subject or ""
    if domain == "auto":
        if PIN.search(s) and py.pinyin_policy(topic) != "off":
            domain = "pinyin"
        elif not CJK.search(s) and not MATH.search(topic):
            domain = "english"
        elif MATH.search(topic + " " + s):
            domain = "math"
        elif re.search("物理|力学|physics", topic, re.I):
            domain = "physics"
        else:
            return Prepared(narration.reading(s, list(previous), subject=subject)[0], True)
    if domain == "pinyin":
        if not PIN.search(s) and not PIN.search(topic) and not PIN.search(" ".join(previous[-3:])):
            return Prepared(s, True, ("missing-pinyin-context",))
        out = carriers(s, flags)
    elif domain == "english":
        base = narration.spoken_greek_en(normalize_units(s, lang="en"))
        out, notes = disambiguate(base)
        flags.extend(notes)
        # Protect fully verbalized English rate units from a second pass.
        rates = re.search(r"\bper\s+(second|minute|hour|day|week|month|year)s?\b", out, re.I)
        if out == s and not rates:
            return Prepared(s, True, tuple(flags))
    else:
        algebra = domain == "algebra" or bool(re.search(r"代数|算法|algebra", topic, re.I))
        calculus = domain == "calculus" or bool(
            re.search(r"微积分|导数|求导|calculus", topic + " " + s, re.I)
        )
        base = narration.expand_common_units(s)
        if domain != "physics":
            base = formulas(base, flags, calculus)
        base = spoken_math(base, flags, calculus, algebra)
        out = narration.reading(base, list(previous), subject=topic or "数学")[0]
        if "unparsed-formula" in flags:
            flags.append("check-source")
        if out == s:
            return Prepared(s, True, tuple(flags))
    # Do not silently abandon still-needed native expansions in mixed text.
    residual = bool(re.search(r"[0-9%$\\]|[=<>×÷]", out))
    if residual:
        flags.append("remaining-entities")
    return Prepared(out, residual or out == s and domain != "english", tuple(flags))
