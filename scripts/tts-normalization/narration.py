"""Model-agnostic TTS narration normalizer (units, pinyin, formulas, radix, letters)."""

import re
from typing import Literal

from letter_names import prepare_letters, spoken_greek_en, spoken_letters
from tn_base import int_to_zh
from tn_formula import normalize_segment as formula_segment
from tn_pinyin import (
    EN_PINYIN_TARGET_KW,
    PINYIN_KEYWORDS,
    normalize_segment as pinyin_segment,
    pinyin_policy,
)
from tn_pipeline import normalize_lesson
from tn_units import normalize_units


PinyinFormat = Literal["marked", "hanzi"]
_VALID_PINYIN_FORMATS = ("marked", "hanzi")

RULE_VERSION = (
    "tn_rules_v1.3+compositional-si-units+bilingual-pinyin-guard"
    "+greek-en-zh-expansion+pinyin-format-enum"
)
TOPIC = re.compile(r"(?P<math>公式|代数式)|(?P<pinyin>" + PINYIN_KEYWORDS.pattern + r")")
# 兜底展开 [[$LaTeX$ | 口语读法]]（OpenMAIC 已在解析层拆分；此处防止直接调用服务端时漏拆）
PAIRED_FORMULA = re.compile(
    r"\[\[\s*(?:\$\$[\s\S]+?\$\$|\$[^$\n]+?\$|[^\[\]\n]+?)\s*\|\s*([\s\S]+?)\s*\]\]"
)
# 百分号与摄氏度兜底（排除 7 % 2 这类取模运算）
PERCENT = re.compile(r"(?<![0-9A-Za-z])([+\-−－﹣]?\d+(?:\.\d+)?)%(?![0-9A-Za-z])")
CELSIUS = re.compile(r"℃|°\s*C(?![A-Za-z])")
ENV_NAMES = {
    "pmatrix": "矩阵",
    "bmatrix": "矩阵",
    "vmatrix": "行列式",
    "matrix": "矩阵",
    "cases": "分段表达式",
    "aligned": "",
    "align": "",
    "array": "",
}


def unwrap_paired_formulas(text: str) -> str:
    if "[[" not in text:
        return text
    return PAIRED_FORMULA.sub(lambda m: m.group(1).strip() or m.group(0), text)


def expand_common_units(text: str) -> str:
    def repl_pct(m):
        num = m.group(1)
        if num[0] in "-−－﹣":
            return "负百分之" + num[1:]
        if num[0] == "+":
            return "正百分之" + num[1:]
        return "百分之" + num

    text = PERCENT.sub(repl_pct, text)
    text = CELSIUS.sub("摄氏度", text)
    return normalize_units(text, lang="zh")


def sanitize_residual_latex(text: str) -> str:
    """当 tn_formula 遇到未覆盖环境块（如矩阵/分段函数）原样保留时，剥掉 LaTeX 控制符避免读崩。"""
    if "$" not in text and "\\" not in text:
        return text

    def clean_span(raw: str) -> str:
        s = re.sub(r"\\begin\{([A-Za-z*]+)\}", lambda m: (ENV_NAMES.get(m.group(1), "") + " "), raw)
        s = re.sub(r"\\end\{[A-Za-z*]+\}", "", s)
        s = s.replace(r"\\", "，").replace("&", " ")
        s = re.sub(
            r"\\(?:left|right|displaystyle|mathrm|mathbf|mathit|mathbb|mathcal|text|quad|qquad)\b",
            " ",
            s,
        )
        s = re.sub(r"\\([A-Za-z]+)", r" \1 ", s)
        s = re.sub(r"[${}_^\\]", " ", s)
        return re.sub(r"\s+", " ", s).strip()

    text = re.sub(
        r"\$\$([\s\S]+?)\$\$|\$([^$\n]+?)\$", lambda m: clean_span(m.group(1) or m.group(2)), text
    )
    return text


DECIMAL = re.compile(
    r"(十进制(?:的数值|的值|数)?(?:就是|等于|是|为))\s*"
    r"([1-9][0-9]{1,14})(?![0-9A-Za-z._²³⁰-⁹₀-₉])"
)
SUM = re.compile(
    r"(?<![0-9.])(?P<terms>[0-9](?:\s*加\s*[0-9])+)"
    r"(?P<result>\s*[，,]\s*结果(?:就是|是|为))\s*"
    r"(?P<number>[1-9][0-9]{1,3})(?![0-9A-Za-z._²³⁰-⁹₀-₉])"
)


def reviewed_decimals(text):
    def verified_sum(match):
        terms = list(map(int, re.findall(r"[0-9]", match["terms"])))
        value = int(match["number"])
        # A sum written entirely in 0s and 1s could itself be binary.
        if max(terms) > 1 and sum(terms) == value:
            return match["terms"] + match["result"] + int_to_zh(value)
        return match[0]

    text = DECIMAL.sub(lambda m: m[1] + int_to_zh(int(m[2])), text)
    return SUM.sub(verified_sum, text)


def reading(text, previous, subject=None, pinyin_format: PinyinFormat = "marked"):
    """Model-agnostic narration normalization.

    subject: 课程学科或课程标题，决定拼音转换范围（见 tn_pinyin.pinyin_policy）。
    pinyin_format: 能力枚举 `"marked" | "hanzi"`，控制拼音呼读输出格式，与具体 TTS 引擎解耦。
    """
    if pinyin_format not in _VALID_PINYIN_FORMATS:
        raise ValueError(
            f"Unsupported pinyin_format {pinyin_format!r}; expected 'marked' or 'hanzi'"
        )
    text = unwrap_paired_formulas(text)
    previous = [unwrap_paired_formulas(line) for line in previous]
    masked, restore = prepare_letters(text)
    policy = pinyin_policy(subject)
    spoken, language = _normalized(masked, previous, policy, pinyin_format=pinyin_format)
    if language is None:
        # Pure-English path: expand safe compound SI units (e.g. 9.8 m/s^2),
        # isolated Greek symbols (e.g. "capital Σ" -> "capital sigma"),
        # and explicit English-taught pinyin initials/finals (e.g. "pinyin initials d, t, n, l").
        out = normalize_units(text, lang="en")
        out = spoken_greek_en(out)
        if (
            policy == "full"
            and re.search(r"\bpinyin\b", out, re.I)
            and EN_PINYIN_TARGET_KW.search(out)
        ):
            out = pinyin_segment(
                out, in_scope=True, pinyin_format=pinyin_format, policy="full"
            ).spoken
        return out, None
    spoken = sanitize_residual_latex(spoken)
    return spoken_letters(spoken, text).translate(restore), language


def _normalized(text, previous, policy="full", pinyin_format: PinyinFormat = "marked"):
    lines = [*previous[-3:], text]
    # Keep purely foreign-language prose in its original language. Standalone
    # numbers, pinyin and formulas still use the course's Chinese readings.
    if (
        not re.search(r"[\u3400-\u9fff]", "".join(lines))
        and re.search(r"[A-Za-z]{2,}", text)
        and not re.search(r"[a-zü][1-5]\b|[āáǎàēéěèīíǐìōóǒòūúǔùǖǘǚǜ]", text, re.I)
    ):
        # A formula such as "sin(x) + 1" also contains a multi-letter word.
        spans = formula_segment(text).spans
        outside = text
        for span in reversed(spans):
            outside = outside[: span.start] + " " + outside[span.end :]
        if not spans or re.search(r"[A-Za-z]{2,}", outside):
            return text, None
    history = [reviewed_decimals(expand_common_units(line)) for line in lines[:-1]]
    text = reviewed_decimals(expand_common_units(text))
    topics = list(TOPIC.finditer("。".join(lines)))
    if policy != "full" or {match.lastgroup for match in topics} != {"math", "pinyin"}:
        return normalize_lesson(
            [*history, text], pinyin_format=pinyin_format, pinyin_policy=policy
        )[-1]["spoken"], "Chinese"

    # "读声母 b。再看公式 x²" switches the meaning of Latin letters mid-turn.
    # Split on that explicit switch only. Keep radix context even in math mode.
    prior_topics = list(TOPIC.finditer("。".join(history)))
    topic = prior_topics[-1].lastgroup if prior_topics else None
    start, parts = 0, []
    for match in TOPIC.finditer(text):
        if topic and match.lastgroup != topic and match.start() > start:
            parts.append((start, match.start(), topic))
            start = match.start()
        topic = match.lastgroup
    parts.append((start, len(text), topic))
    spoken = []
    for start, end, topic in parts:
        context = [*history, text[:start]] if start else history
        if topic == "math":
            context = [PINYIN_KEYWORDS.sub("", line) for line in context]
        spoken.append(
            normalize_lesson([*context, text[start:end]], pinyin_format=pinyin_format)[-1]["spoken"]
        )
    return "".join(spoken), "Chinese"
