# -*- coding: utf-8 -*-
"""
拼音规范化（课程 TTS 前置文本规范化的一部分）

处理三类东西：
  1. 单独出现的声母（b p m f …）→ 呼读音（b 读"玻 bō"，不是英文字母 B）
  2. 单独出现的韵母（a o e … ai ei … ang eng …）→ 韵母的呼读
  3. 音节（带声调符号 bā、带数字 ba1、或在拼音语境里不带调的 ba）

输出格式（pinyin_format，与具体 TTS 引擎解耦）：
  pinyin_format="marked"   输出带声调符号的拼音，如 bō、mǎ、lǜ（默认）
  pinyin_format="hanzi"    输出同音汉字（给不支持带调拉丁拼音的引擎），优先选非多音字
  pinyin_format="numeric"  备用：拼音 + 声调数字，如 bo1、ma3（兼容旧调用 mode="moss"/"dots" → "marked"）

识别原则（和进制模块一样）：
  - 带声调符号或 ü 的一定是拼音，任何地方都处理；
  - 不带声调的字母（b、a、ba）只有在"拼音语境"里才处理（本段或前几段提到
    声母/韵母/拼音/音节/声调等），否则按普通字母/单词原样保留；
  - 判断不了、或 hanzi 模式找不到合适同音字的，标记送 LLM/人工。
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from typing import Dict, List, Optional

# ----------------------------------------------------------------------------
# 读法表（需要和教研确认；改表即可，不用改代码）
# ----------------------------------------------------------------------------
# 声母呼读音：(MOSS 拼音标记, 同音汉字)
INITIAL_HU: Dict[str, tuple] = {
    "b": ("bo1", "玻"),
    "p": ("po1", "坡"),
    "m": ("mo1", "摸"),
    "f": ("fo2", "佛"),
    "d": ("de2", "德"),
    "t": ("te4", "特"),
    "n": ("ne4", "讷"),
    "l": ("le4", "勒"),
    "g": ("ge1", "哥"),
    "k": ("ke1", "科"),
    "h": ("he1", "喝"),
    "j": ("ji1", "基"),
    "q": ("qi1", "欺"),
    "x": ("xi1", "希"),
    "zh": ("zhi1", "知"),
    "ch": ("chi1", "吃"),
    "sh": ("shi1", "诗"),
    "r": ("ri4", "日"),
    "z": ("zi1", "资"),
    "c": ("ci1", "疵"),
    "s": ("si1", "思"),
    "y": ("yi1", "衣"),
    "w": ("wu1", "乌"),
}
# 韵母单独教学时的呼读；None 表示没有合适的同音字
FINAL_HU: Dict[str, tuple] = {
    "a": ("a1", "啊"),
    "o": ("o1", "喔"),
    "e": ("e1", "婀"),
    "i": ("yi1", "衣"),
    "u": ("wu1", "乌"),
    "ü": ("yu1", "迂"),
    "ai": ("ai1", "哀"),
    "ei": ("ei1", "诶"),
    "ui": ("wei1", "威"),
    "ao": ("ao1", "凹"),
    "ou": ("ou1", "欧"),
    "iu": ("you1", "优"),
    "ie": ("ye1", "耶"),
    "üe": ("yue1", "曰"),
    "er": ("er2", "儿"),
    "an": ("an1", "安"),
    "en": ("en1", "恩"),
    "in": ("yin1", "因"),
    "un": ("wen1", "温"),
    "ün": ("yun1", "晕"),
    "ang": ("ang1", "肮"),
    "eng": ("eng1", None),
    "ing": ("ying1", "英"),
    "ong": ("ong1", None),
}
# 这些同音字是多音字，TTS 可能读错，需要实测
POLYPHONE_HANZI = {"佛", "勒", "喝", "诶", "晕", "啊"}
# 拼音里不能独立成音节的韵母（MOSS 也可能读不好），需实测
NOT_STANDALONE = {"ong1", "eng1"}

# 音节 → 同音汉字（hanzi 模式用）。这里只放常见教学音节；
# 完整表建议用 pypinyin 离线生成：遍历常用字，保留只有一个读音的字。
SYLLABLE_HANZI: Dict[str, str] = {
    "ba1": "八",
    "ba2": "拔",
    "ba3": "靶",
    "ba4": "爸",
    "ma1": "妈",
    "ma2": "麻",
    "ma3": "马",
    "ma4": "骂",
    "bo1": "玻",
    "po1": "坡",
    "mo1": "摸",
    "fo2": "佛",
    "lv4": "滤",
    "lu4": "路",
    "lv3": "旅",
    "lu3": "鲁",
    "zhi1": "知",
    "chi1": "吃",
    "shi1": "诗",
    "ri4": "日",
    "zi1": "资",
    "ci1": "疵",
    "si1": "思",
    "yi1": "衣",
    "wu1": "乌",
    "yu1": "迂",
    "ye1": "耶",
    "yue1": "曰",
    "yuan1": "渊",
    "yin1": "因",
    "yun1": "晕",
    "ying1": "英",
    "a1": "啊",
    "o1": "喔",
    "hua1": "花",
    "shu1": "书",
    "ni3": "你",
    "hao3": "好",
    "da4": "大",
    "pa4": "怕",
    "tu4": "兔",
    "mi3": "米",
}

# 整体认读音节不带调时的默认声调
WHOLE_SYLLABLE_TONE = {"ri": 4}

# ----------------------------------------------------------------------------
# 按课程学科决定拼音转换范围（改表即可）
#   full   语文/拼音课：带调拼音 + 拼音语境里不带调的字母（b、ang）都转换
#   marked 其他用中文讲的学科（数学、物理…）：只转换带声调符号的拼音
#   off    外语课：完全不做拼音转换（ten、men、a pen、café 原样保留）
# 没有提供学科时保持旧行为（full），兼容还没传学科的调用方。
# ----------------------------------------------------------------------------
PINYIN_POLICIES = ("full", "marked", "off")
SUBJECT_PINYIN = re.compile(r"拼音|声母|韵母|整体认读|pinyin", re.I)
SUBJECT_CHINESE = re.compile(r"语文|汉语|普通话|识字|古诗|诗词|文言|chinese|mandarin", re.I)
SUBJECT_FOREIGN = re.compile(
    r"英语|英文|自然拼读|音标|法语|德语|日语|韩语|俄语|西班牙语|意大利语|葡萄牙语|阿拉伯语|外语|"
    r"雅思|托福|english|phonics|esl\b|efl\b|ielts|toefl|french|german|japanese|korean|spanish|"
    r"russian|italian|portuguese|arabic",
    re.I,
)


def pinyin_policy(subject: Optional[str]) -> str:
    """课程学科（或课程标题）→ full / marked / off。也可以直接传策略名。"""
    s = (subject or "").strip()
    if not s:
        return "full"
    if s.lower() in PINYIN_POLICIES:
        return s.lower()
    if SUBJECT_PINYIN.search(s):
        return "full"
    cn, fl = SUBJECT_CHINESE.search(s), SUBJECT_FOREIGN.search(s)
    if cn and fl:  # "Chinese for English speakers" / "English for Chinese students"：先出现的是学科
        return "full" if cn.start() < fl.start() else "off"
    if fl:
        return "off"
    if cn:
        return "full"
    return "marked"


# ----------------------------------------------------------------------------
# 拼音结构
# ----------------------------------------------------------------------------
_TONE_CHARS = {
    "ā": ("a", 1),
    "á": ("a", 2),
    "ǎ": ("a", 3),
    "à": ("a", 4),
    "ō": ("o", 1),
    "ó": ("o", 2),
    "ǒ": ("o", 3),
    "ò": ("o", 4),
    "ē": ("e", 1),
    "é": ("e", 2),
    "ě": ("e", 3),
    "è": ("e", 4),
    "ī": ("i", 1),
    "í": ("i", 2),
    "ǐ": ("i", 3),
    "ì": ("i", 4),
    "ū": ("u", 1),
    "ú": ("u", 2),
    "ǔ": ("u", 3),
    "ù": ("u", 4),
    "ǖ": ("ü", 1),
    "ǘ": ("ü", 2),
    "ǚ": ("ü", 3),
    "ǜ": ("ü", 4),
}
_FINALS = (
    "iang|iong|uang|ueng|ang|eng|ing|ong|iao|ian|uai|uan|üan|van|ai|ei|ao|ou|an|en|"
    "in|un|ün|vn|ia|ie|iu|ua|uo|ui|üe|ue|ve|er|a|o|e|i|u|ü|v"
)
SYLLABLE_RE = re.compile(r"^(zh|ch|sh|[bpmfdtnlgkhjqxrzcsyw])?(" + _FINALS + r")$")

PINYIN_KEYWORDS = re.compile(
    r"声母|韵母|拼音|音节|声调|整体认读|拼读|呼读|第[一二三四]声|轻声|四声|"
    r"\bpinyin\b",
    re.I,
)
EN_PINYIN_TARGET_KW = re.compile(r"\b(?:initials?|finals?)\b|声母|韵母", re.I)
EN_FUNCTION_WORDS = {
    "a",
    "an",
    "in",
    "on",
    "to",
    "do",
    "go",
    "so",
    "no",
    "me",
    "he",
    "we",
    "be",
    "at",
    "as",
    "is",
    "it",
    "of",
    "or",
    "by",
    "up",
    "us",
    "my",
    "the",
    "and",
    "for",
    "are",
    "but",
    "not",
    "you",
    "all",
    "can",
    "had",
    "her",
    "was",
    "one",
    "our",
    "out",
    "each",
    "part",
    "with",
    "from",
    "this",
    "that",
    "they",
    "have",
}
_EN_WORD_RE = re.compile(r"[A-Za-z]{2,}")


def _is_english_dominant(text: str) -> bool:
    """True when text is predominantly English prose (mixed or pure English)."""
    en_non_py = 0
    for m in _EN_WORD_RE.finditer(text):
        w = m.group(0).lower()
        if w not in INITIAL_HU and w not in FINAL_HU and not SYLLABLE_RE.match(w):
            en_non_py += 1
            if en_non_py >= 2:
                return True
    return False


PINYIN_FORMATS = ("marked", "hanzi", "numeric")
_LEGACY_FORMAT_MAP = {"moss": "marked", "dots": "marked"}


def resolve_pinyin_format(pinyin_format: str = "marked", mode: Optional[str] = None) -> str:
    """Resolve capability-based pinyin_format (accepting legacy mode aliases)."""
    raw = mode if mode is not None else pinyin_format
    fmt = _LEGACY_FORMAT_MAP.get(raw, raw)
    if fmt not in PINYIN_FORMATS:
        raise ValueError(f"Unsupported pinyin_format {raw!r}; expected one of {PINYIN_FORMATS}")
    return fmt


def _is_pinyin_partner(word: Optional[str], via_comma: bool) -> bool:
    if not word:
        return False
    w = word.lower()
    if w in FINAL_HU or w in INITIAL_HU:
        if w not in EN_FUNCTION_WORDS:
            return True
        # Single-vowel finals in comma-separated list like "a, o, e"
        if via_comma and w in ("a", "o", "e", "i", "u"):
            return True
    return False


def _in_english_prose_position(text: str, start: int, end: int, bare: str) -> bool:
    """Protect English words (like 'in' in 'in each', 'a' in 'a third tone') in English-dominant text."""
    after = text[end:]
    before = text[:start]

    # Look at the immediately following ASCII word (if no comma/sentence break between)
    m_after = re.match(r"^[ \t]+([A-Za-z]+)\b", after)
    next_word = m_after.group(1).lower() if m_after else None

    # If immediately followed by an English non-pinyin word (other than 'and'/'or' joining targets),
    # this token is part of an English phrase (e.g. "in each", "a third tone", "an example").
    if next_word and next_word not in ("and", "or"):
        if next_word not in INITIAL_HU and next_word not in FINAL_HU:
            return True

    # If followed by 'and'/'or', check what follows 'and'/'or' — if it's NOT a pinyin initial/final, protect!
    if next_word in ("and", "or"):
        m_after2 = re.match(r"^[ \t]+(?:and|or)[ \t]+([A-Za-z]+)\b", after, re.I)
        w2 = m_after2.group(1).lower() if m_after2 else None
        if w2 and w2 not in INITIAL_HU and w2 not in FINAL_HU:
            return True

    # Protect English function words unless explicitly in a pinyin target list
    # (either right after initials/finals/comma/and, OR paired directly with a pinyin target
    # like "an, ang", "an and ang", "in, ing", "a, o, e").
    if bare in EN_FUNCTION_WORDS:
        m_pair_after = re.match(
            r"^\s*(?:(?P<comma>[,、，])\s*|\b(?:and|or)\s+)([A-Za-z]{1,4})\b", after, re.I
        )
        if m_pair_after and _is_pinyin_partner(
            m_pair_after.group(2), bool(m_pair_after.group("comma"))
        ):
            return False
        m_pair_before = re.search(
            r"\b([A-Za-z]{1,4})(?:(?P<comma>\s*[,、，]\s*)|\s+(?:and|or)\s+)$", before, re.I
        )
        if m_pair_before and _is_pinyin_partner(
            m_pair_before.group(1), bool(m_pair_before.group("comma"))
        ):
            return False

        prev_ok = bool(
            re.search(
                r"(?:initials?|finals?|声母|韵母|[,、，]|(?:\band\b|\bor\b))\s*$", before, re.I
            )
        )
        next_ok = bool(
            re.match(r"^\s*(?:[,、，.。!?]|(?:\band\b|\bor\b)\s+[A-Za-z]{1,3}\b)", after, re.I)
        )
        if not (prev_ok and next_ok):
            return True
    return False


_LETTERS = "A-Za-züÜāáǎàōóǒòēéěèīíǐìūúǔùǖǘǚǜ"
TOKEN_RE = re.compile(rf"(?<![{_LETTERS}0-9])([{_LETTERS}]+)([1-5])?(?![{_LETTERS}0-9])")
SEP_RE = re.compile(r"^\s*[-—–－→]\s*$")
_CJK = "一-鿿"


@dataclass
class PinyinToken:
    start: int
    end: int
    text: str
    kind: str = ""  # initial / final / syllable
    key: str = ""  # 规范化后的拼音（如 ba1）
    reading: str = ""
    route: str = ""
    flag: Optional[str] = None
    note: str = ""


@dataclass
class PinyinResult:
    original: str
    spoken: str
    tokens: List[PinyinToken] = field(default_factory=list)
    in_scope: bool = False


def _strip_tone(s: str):
    """bā → ('ba', 1)；没有声调符号返回 tone=None。"""
    tone, out = None, []
    for ch in s:
        if ch in _TONE_CHARS:
            base, tone = _TONE_CHARS[ch]
            out.append(base)
        else:
            out.append(ch)
    return "".join(out), tone


_MARK = {(v, t): ch for ch, (v, t) in _TONE_CHARS.items()}
_MARKED_CHARS = "".join(_TONE_CHARS)
# 紧挨着这些运算符号的不带调字母是公式变量，不是拼音。"-" 和 "→" 不算：拼读写法 b-ā-bā 要用。
_FORMULA_NEIGHBOR = set("+＋=＝×÷*/<>≤≥≠≈^()（）²³")


def _in_formula(text: str, start: int, end: int) -> bool:
    before = text[:start].rstrip(" \t")
    after = text[end:].lstrip(" \t")
    return bool(
        (before and before[-1] in _FORMULA_NEIGHBOR) or (after and after[0] in _FORMULA_NEIGHBOR)
    )


def to_marked(key: str) -> str:
    """数字声调 → 声调符号：bo1→bō，lv4→lǜ，liu2→liú，gui4→guì。
    标调规则：有 a 标 a；没有 a 有 e 标 e；ou 标 o；其余标最后一个元音。轻声（5）不标。"""
    m = re.match(r"^([a-zü]+?)([1-5])$", key.replace("v", "ü"))
    if not m:
        return key
    syl, tone = m.group(1), int(m.group(2))
    if tone == 5:
        return syl
    if "a" in syl:
        i = syl.index("a")
    elif "e" in syl:
        i = syl.index("e")
    elif "ou" in syl:
        i = syl.index("o")
    else:
        i = max(syl.rfind(v) for v in "aeiouü")
    return syl[:i] + _MARK[(syl[i], tone)] + syl[i + 1 :]


def _ascii(syl: str, u_style: str) -> str:
    return syl.replace("ü", u_style).replace("v", u_style) if u_style != "ü" else syl


def normalize_segment(
    text: str,
    in_scope: bool,
    pinyin_format: str = "marked",
    u_style: str = "v",
    hanzi_table: Optional[Dict[str, str]] = None,
    policy: str = "full",
    mode: Optional[str] = None,
) -> PinyinResult:
    fmt = resolve_pinyin_format(pinyin_format, mode)
    if policy == "off":
        return PinyinResult(text, text, [], False)
    table = {**SYLLABLE_HANZI, **(hanzi_table or {})}
    scope = policy == "full" and (in_scope or bool(PINYIN_KEYWORDS.search(text)))
    en_dom = _is_english_dominant(text)
    en_target_ok = bool(EN_PINYIN_TARGET_KW.search(text))
    toks: List[PinyinToken] = []

    for m in TOKEN_RE.finditer(text):
        word, digit = m.group(1), m.group(2)
        bare, tone = _strip_tone(word)
        has_mark = tone is not None or "ü" in word.lower()
        if has_mark:
            bare = bare.lower()  # 句首大写的 Lǜ 也按拼音处理
        if digit:
            tone = int(digit)
        t = PinyinToken(m.start(), m.end(), m.group(0))

        if not has_mark and not scope:
            continue  # 普通字母/英文单词，不处理
        if not has_mark and _in_formula(text, m.start(), m.end()):
            continue  # 拼音课里的 a + b = c：字母交给公式模块
        if not has_mark and en_dom:
            if not en_target_ok:
                continue  # 英文句子只在明确示范声母/韵母时展开无调目标，不强行给音节赋一声
            if _in_english_prose_position(text, m.start(), m.end(), bare.lower()):
                continue  # 保护英文介词/冠词（如 in each / a third tone）
            # 在英文声母/韵母列举中，允许单大写字母 D, T, N, L / Z, C, S 当声母（仅限列举位）
            if bare != bare.lower():
                if bare.lower() in INITIAL_HU and (
                    re.search(r"(?:initials?|声母|[,、，]|\band\b)\s*$", text[: m.start()], re.I)
                    and re.match(r"^\s*(?:[,、，.。!?]|\band\b)", text[m.end() :], re.I)
                ):
                    bare = bare.lower()
                else:
                    continue
        elif not has_mark and bare != bare.lower():
            continue  # 大写字母（如"大写 B"）不当拼音
        if not has_mark and len(bare) > 6:
            continue  # 太长，不像拼音

        if tone is None and bare in INITIAL_HU:
            if (
                en_dom
                and re.search(r"\bfinals?\b|韵母", text, re.I)
                and not re.search(r"\binitials?\b|声母", text, re.I)
            ):
                continue
            moss, hz = INITIAL_HU[bare]
            t.kind, t.key, t.route = "initial", moss, "声母 → 呼读音"
        elif tone is None and bare in FINAL_HU:
            if (
                en_dom
                and re.search(r"\binitials?\b|声母", text, re.I)
                and not re.search(r"\bfinals?\b|韵母", text, re.I)
            ):
                continue
            moss, hz = FINAL_HU[bare]
            t.kind, t.key, t.route = "final", moss, "韵母 → 呼读"
        elif SYLLABLE_RE.match(bare):
            if en_dom and tone is None:
                continue  # 英文叙述中的无调多字母词不当默认一声拼音音节
            if tone is None:
                tone = WHOLE_SYLLABLE_TONE.get(bare, 1)
                t.note = "原文没标声调，按默认声调读"
            t.kind, t.route = "syllable", "音节"
            t.key = f"{_ascii(bare, u_style)}{tone}"
            hz = None
        else:
            if has_mark:
                t.flag, t.route = "llm", "带声调符号但不是合法音节"
                t.reading = t.text
                toks.append(t)
            continue

        t.key = _ascii(t.key, u_style)
        if fmt in ("marked", "numeric"):
            t.reading = t.key if fmt == "numeric" else to_marked(t.key)
            if t.key in NOT_STANDALONE:
                t.flag = "llm"
                t.note = "不是独立音节，模型能否读对需实测"
        else:
            hz = hz if t.kind != "syllable" else table.get(t.key)
            if hz is None:
                hz = table.get(t.key)
            if hz:
                t.reading = hz
                if hz in POLYPHONE_HANZI:
                    t.note = (t.note + "；" if t.note else "") + f"同音字“{hz}”是多音字，需实测"
            else:
                t.reading = t.text
                t.flag = "llm"
                t.note = (
                    t.note + "；" if t.note else ""
                ) + f"同音字表里没有 {t.key}，需补表或确认模型能否吃拼音"
        toks.append(t)

    # 拼装：拼读序列里的 "-"、"→" 变成停顿
    out, pos = [], 0
    for k, t in enumerate(toks):
        out.append(text[pos : t.start])
        out.append(t.reading)
        pos = t.end
        if k + 1 < len(toks) and SEP_RE.match(text[t.end : toks[k + 1].start]):
            out.append("，")
            pos = toks[k + 1].start
    out.append(text[pos:])
    spoken = "".join(out)
    if fmt in ("marked", "numeric"):
        # 拼音和汉字之间留一个空格，方便中英混读模型正确分词
        py = r"[a-zü]+[1-5]" if fmt == "numeric" else rf"[a-zü]*[{_MARKED_CHARS}][a-zü]*"
        spoken = re.sub(rf"(?<=[{_CJK}])\s*({py})", r" \1", spoken)
        spoken = re.sub(rf"({py})\s*(?=[{_CJK}])", r"\1 ", spoken)
    else:
        spoken = re.sub(rf"(?<=[{_CJK}，、])\s+(?=[{_CJK}，、。])", "", spoken)
    return PinyinResult(text, spoken, toks, scope)


def normalize_lesson(
    segments: List[str],
    pinyin_format: str = "marked",
    scope_ttl: int = 3,
    mode: Optional[str] = None,
    **kw,
) -> List[PinyinResult]:
    fmt = resolve_pinyin_format(pinyin_format, mode)
    ttl, results = 0, []
    for seg in segments:
        mentioned = bool(PINYIN_KEYWORDS.search(seg))
        r = normalize_segment(seg, ttl > 0 or mentioned, pinyin_format=fmt, **kw)
        ttl = scope_ttl if mentioned else max(ttl - 1, 0)
        results.append(r)
    return results
