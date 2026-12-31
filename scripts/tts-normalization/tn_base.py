# -*- coding: utf-8 -*-
"""
进制数规范化（课程 TTS 前置文本规范化的一部分）

把课程稿里的进制数改写成口语读法，并给每个数字片段标注"处理路径"：
  规则直接处理 / 等式校验确定 / 仅凭上下文（送 LLM 复核）/ 校验失败（送人工）

设计要点
  1. 规则按结构写，不按具体数值写：任意长度、任意进制（2–16）都逐位读。
  2. 记住"当前正在讲的进制"（上下文进制状态），可跨段延续若干段。
  3. 用数学校验兜底：
       - 数位合法性：五进制里出现 5–9、二进制里出现 2–9，说明判断或原稿有误；
       - 等式/换算校验："1011 等于十进制的 11"、"1 + 1 = 10" 等，
         逐个候选进制代入计算，只有等式成立的进制才被采纳。
  4. 判断不了的不硬猜，标记出来交给 LLM（带整课上下文）或人工。

用法
  from tn_base import normalize_lesson
  results = normalize_lesson(["今天学习二进制数 1011。", "1011 等于十进制的 11。"])
  for r in results:
      print(r.spoken)
      for t in r.tokens: print(t.text, t.reading, t.route, t.flag)
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from fractions import Fraction
from typing import List, Optional, Tuple

# ----------------------------------------------------------------------------
# 读法基础
# ----------------------------------------------------------------------------
ZH_DIGITS = "零一二三四五六七八九"
SUP_TRANS = str.maketrans("⁰¹²³⁴⁵⁶⁷⁸⁹", "0123456789")
SUB_TRANS = str.maketrans("₀₁₂₃₄₅₆₇₈₉", "0123456789")


def int_to_zh(n: int) -> str:
    """十进制整数的中文数值读法：11→十一，1011→一千零一十一。"""
    if n == 0:
        return "零"
    if n < 0:
        return "负" + int_to_zh(-n)

    def section(x: int) -> str:
        s, zero = "", False
        for unit_val, unit in ((1000, "千"), (100, "百"), (10, "十"), (1, "")):
            d = x // unit_val % 10
            if d == 0:
                if s:
                    zero = True
            else:
                if zero:
                    s += "零"
                    zero = False
                s += ZH_DIGITS[d] + unit
        return s

    groups = []
    while n:
        groups.append(n % 10000)
        n //= 10000
    big = ["", "万", "亿", "万亿"]
    out, need_zero = "", False
    for i in range(len(groups) - 1, -1, -1):
        g = groups[i]
        if g == 0:
            if out:
                need_zero = True
            continue
        if out and (need_zero or g < 1000):
            out += "零"
        out += section(g) + big[i]
        need_zero = False
    if out.startswith("一十"):
        out = out[1:]
    # 口语里千、万、亿前面的 2 读“两”：2000→两千，22000→两万两千；十二万、二百不变
    return re.sub(r"(?<!十)二(?=[千万亿])", "两", out)


def read_digits(d: str) -> str:
    """逐位读：1011→一零一一，1F→一F（字母保留，交给 TTS 读字母名）。"""
    return "".join(ZH_DIGITS[int(c)] if c.isdigit() else c.upper() for c in d)


def read_integer(digits: str) -> str:
    """普通整数作为朗读稿中的操作数时，保留单个数字的原写法。"""
    return digits if len(digits) == 1 else int_to_zh(int(digits))


def digits_valid(d: str, base: int) -> bool:
    try:
        return all(int(c, 36) < base for c in d)
    except ValueError:
        return False


# ----------------------------------------------------------------------------
# 正则：进制名、标记、语境
# ----------------------------------------------------------------------------
BASE_NAME = r"(十六|十二|[二三四五六七八九十]|1[0-6]|[2-9])"
_BASE_ZH = {
    "二": 2,
    "三": 3,
    "四": 4,
    "五": 5,
    "六": 6,
    "七": 7,
    "八": 8,
    "九": 9,
    "十": 10,
    "十二": 12,
    "十六": 16,
}


def base_from_name(name: str) -> int:
    return _BASE_ZH[name] if name in _BASE_ZH else int(name)


# 数字前面紧挨着的进制标记："二进制数 1011"、"转换成十进制是 194"
PRE_MARK = re.compile(BASE_NAME + r"进制(?:数|的数)?(?:的|里|中|下|是|为)?\s*$")
# 数字后面紧跟的进制标记："1011 是一个二进制数"
POST_MARK = re.compile(r"^\s*(?:是|为)?(?:一个)?" + BASE_NAME + r"进制")
# 正文里提到某进制（用于建立上下文进制状态）
SCOPE_MENTION = re.compile(BASE_NAME + r"进制")
# 计数/序数语境：第 3 位、每 4 位、1011 页、8 位
COUNT_PRE = re.compile(r"(?:第|每|共|一共|前|后|约)\s*$")
COUNT_POST = re.compile(
    r"^\s*(?:位|个|组|次|步|页|年|月|日|号|章|节|种|倍|行|列|人|元|天|岁|分钟|秒|小时|题|道|字节|比特)"
)
# 年份：保留阿拉伯数字原写法交给 TTS（2026年 不读成 二千零二十六年）。
#   - 4 位、1000–2999、后面紧跟 年/学年/年度（排除 2000多年、2000年来 这类时长）
#   - 公元/公元前 + 1–4 位 + 年
#   - 年份区间：2025-2026学年、2025至2026年
# 前面是时长词（共、长达、历时…）时按普通数字读。
YEAR_ERA = re.compile(r"公元前?\s*$")
YEAR_AFTER = re.compile(r"^\s*(?:学年|年度|年(?!多|来|间|之久|以上|以下|以内|左右|的历史|的时间))")
YEAR_DURATION_PRE = re.compile(
    r"(?:共|一共|总共|约|大约|近|将近|长达|超过|经过|历时|持续|用了|花了|过了|满|足足|整整)\s*$"
)
YEAR_RANGE_SEP = "-−－﹣—–~～至到"
YEAR_RANGE_AFTER = re.compile(
    rf"^\s*[{re.escape(YEAR_RANGE_SEP)}]\s*[12]\d{{3}}\s*(?:学年|年度|年(?!多|来|间|之久))"
)
# 日期写法 2026-11-19、2026/11/19 → 2026年11月19日（之后按年份、月、日规则朗读）
ISO_DATE = re.compile(
    r"(?<![0-9A-Za-z.\-/])([12]\d{3})([-/])(0?[1-9]|1[0-2])\2(0?[1-9]|[12]\d|3[01])(?![0-9A-Za-z.\-/])"
)


def spoken_dates(text: str) -> str:
    return ISO_DATE.sub(lambda m: f"{m[1]}年{int(m[3])}月{int(m[4])}日", text)


TOKEN_RE = re.compile(
    r"""
  (?P<prefix>(?<![0-9A-Za-z])0(?P<pfx>[bBoOxX])(?P<pdig>[0-9A-Fa-f]+))
 |(?P<sub>(?P<lp>\()?(?P<sdig>[0-9A-F]+)(?(lp)\))(?:(?P<subu>[₀₁₂₃₄₅₆₇₈₉]+)|_\{?\(?(?P<suba>\d+)\)?\}?))
 |(?P<pow>(?<![0-9A-Za-z.])(?P<pbase>\d+)(?:(?P<supu>[⁰¹²³⁴⁵⁶⁷⁸⁹]+)|\^(?P<supa>\d+)))
 |(?P<suf>(?<![0-9A-Za-z])(?P<fdig>[0-9][0-9A-F]*?)(?P<fs>[BOQDH])(?![0-9A-Za-z]))
 |(?P<dec>(?<![0-9A-Za-z.])\d+\.\d+(?![0-9A-Za-z.]))
 |(?P<grp>(?<![0-9])[01]{4}(?:\ [01]{4})+(?![0-9]))
 |(?P<plain>(?<![0-9A-Za-z.])\d+(?:[A-F][0-9A-F]*)?(?![0-9A-Za-z]))
""",
    re.X,
)

_SUFFIX_BASE = {"B": 2, "O": 8, "Q": 8, "D": 10, "H": 16}
_PREFIX_BASE = {"b": 2, "o": 8, "x": 16}

# 运算与等式连接词
MINUS_SIGNS = "-−－﹣"
OP_SYM = {**dict.fromkeys(MINUS_SIGNS, "-"), "+": "+", "×": "*", "*": "*", "÷": "/", "/": "/"}
OP_SYM_READ = {
    **dict.fromkeys(MINUS_SIGNS, "减"),
    "+": "加",
    "×": "乘",
    "*": "乘",
    "÷": "除以",
    "/": "除以",
}
# A minus left outside the formula parser can still belong to a spoken
# operand ("大于 -1"). Keep separators and binary operators on their own path.
MINUS_TAIL = re.compile(rf"[{re.escape(MINUS_SIGNS)}][ \t]*\Z")
OPERAND_CUE = re.compile(
    r"(?:[于为是取从到至和与或含有约]|超过|不到|取值|温度|坐标|数值|数轴上|例如|比如|"
    r"考虑|比较|输入|输出|返回|加上?|减去?|乘以?|除以|负数)\Z"
)
OPERAND_BOUNDARIES = "([{（［【｛，,。；;：:！？!?、\n=＝<>≤≥≠≈+＋×÷*/±"
OP_WORD = {"加": "+", "加上": "+", "减": "-", "减去": "-", "乘": "*", "乘以": "*", "除以": "/"}
EQ_SYM = {"=", "＝"}
EQ_KW = re.compile(r"等于|即|就是|表示|转换成|转换为|转化为|转成|化成|化为|换算成|写成|对应")
EQ_GAP = re.compile(
    r"^\s*[，,]?\s*(?:"
    + EQ_KW.pattern
    + r")\s*(?:"
    + BASE_NAME
    + r"进制(?:数|的数)?(?:的|是|为)?)?\s*$"
)

# 路径分类（用于统计）
CAT_RULE, CAT_VERIFY, CAT_LLM, CAT_HUMAN = "规则", "等式校验", "送LLM", "送人工"


# ----------------------------------------------------------------------------
# 数据结构
# ----------------------------------------------------------------------------
@dataclass
class Token:
    start: int
    end: int
    text: str
    kind: str  # prefix / sub / pow / suf / grp / plain
    digits: str
    exp: Optional[int] = None  # 幂次（仅 pow）
    base: Optional[int] = None  # 判定的进制；None = 尚未确定
    explicit: bool = False  # 是否由显式标记/语境规则确定
    form: bool = False  # 朗读时是否带"X进制的"前缀（下标/前后缀写法）
    scope: Optional[int] = None  # 该位置的上下文进制
    route: str = ""
    category: str = ""
    flag: Optional[str] = None  # None / "llm" / "human"
    note: str = ""
    reading: str = ""
    year: bool = False  # 年份：朗读时保留原数字

    def set(self, base, route, category, explicit=True, flag=None, note=""):
        self.base, self.route, self.category = base, route, category
        self.explicit = explicit
        if flag:
            self.flag = flag
        if note:
            self.note = (self.note + "；" + note) if self.note else note


@dataclass
class SegmentResult:
    original: str
    spoken: str
    tokens: List[Token]
    mentions: List[Tuple[int, int]] = field(default_factory=list)  # (位置, 进制)

    @property
    def flagged(self) -> List[Token]:
        return [t for t in self.tokens if t.flag]


# ----------------------------------------------------------------------------
# 分词
# ----------------------------------------------------------------------------
def tokenize(text: str) -> List[Token]:
    toks = []
    for m in TOKEN_RE.finditer(text):
        s, e = m.span()
        if m.group("prefix"):
            t = Token(s, e, m.group(0), "prefix", m.group("pdig").upper())
            t.base = _PREFIX_BASE[m.group("pfx").lower()]
        elif m.group("sub"):
            b = m.group("subu").translate(SUB_TRANS) if m.group("subu") else m.group("suba")
            t = Token(s, e, m.group(0), "sub", m.group("sdig"))
            t.base = int(b)
        elif m.group("pow"):
            ex = m.group("supu").translate(SUP_TRANS) if m.group("supu") else m.group("supa")
            t = Token(s, e, m.group(0), "pow", m.group("pbase"), exp=int(ex))
        elif m.group("suf"):
            fdig, fs = m.group("fdig"), m.group("fs")
            b = _SUFFIX_BASE[fs]
            # 后缀写法只在 ≥2 位且数位合法时成立；否则（如 "2B 铅笔"、"3D"）退回普通数字
            if len(fdig) >= 2 and digits_valid(fdig, b):
                t = Token(s, e, m.group(0), "suf", fdig)
                t.base = b
            else:
                lead = re.match(r"\d+", fdig).group(0)
                t = Token(s, s + len(lead), lead, "plain", lead)
        elif m.group("dec"):
            t = Token(s, e, m.group(0), "dec", m.group(0).replace(".", ""))
        elif m.group("grp"):
            t = Token(s, e, m.group(0), "grp", m.group(0).replace(" ", ""))
        else:
            t = Token(s, e, m.group(0), "plain", m.group(0))
        toks.append(t)
    return toks


# ----------------------------------------------------------------------------
# 单个 token 的规则判定
# ----------------------------------------------------------------------------
def is_year(t: Token, text: str) -> bool:
    """2026年、公元前221年、2025-2026学年 里的年份。"""
    if t.kind != "plain" or not t.digits.isdigit():
        return False
    before = text[max(0, t.start - 12) : t.start]
    after = text[t.end : t.end + 12]
    if YEAR_ERA.search(before) and len(t.digits) <= 4 and YEAR_AFTER.match(after):
        return True
    if len(t.digits) != 4 or t.digits[0] not in "12" or YEAR_DURATION_PRE.search(before):
        return False
    return bool(YEAR_AFTER.match(after) or YEAR_RANGE_AFTER.match(after))


def classify(t: Token, text: str) -> None:
    before = text[max(0, t.start - 12) : t.start]
    after = text[t.end : t.end + 12]
    pre = PRE_MARK.search(before)
    post = POST_MARK.search(after)

    if t.kind in ("prefix", "sub", "suf"):
        t.form = not pre  # 前面已经说了"二进制"，就不再重复"二进制的"
        t.set(
            t.base,
            f"规则：{ {'prefix': '前缀', 'sub': '下标', 'suf': '后缀'}[t.kind] }写法",
            CAT_RULE,
        )
    elif t.kind == "pow":
        t.set(10, "规则：幂次（底数和指数按十进制）", CAT_RULE)
    elif t.kind == "dec":
        t.set(10, "规则：小数", CAT_RULE)
    elif pre:
        t.set(base_from_name(pre.group(1)), "规则：前置进制标记", CAT_RULE)
    elif post:
        t.set(base_from_name(post.group(1)), "规则：后置进制标记", CAT_RULE)
    elif is_year(t, text):
        t.year = True
        t.set(10, "规则：年份（保留数字原写法）", CAT_RULE)
    elif COUNT_PRE.search(before) or COUNT_POST.search(after):
        t.set(10, "规则：计数/序数语境", CAT_RULE)
    elif t.kind == "grp":
        t.set(2, "规则：4 位分组的 0/1 串", CAT_RULE)

    # 普通数字里带 A–F 字母，但不在十六进制语境：只保留数字部分
    if t.kind == "plain" and re.search(r"[A-F]", t.digits):
        hex_ctx = (t.base == 16) or (t.base is None and t.scope == 16)
        if not hex_ctx:
            lead = re.match(r"\d+", t.digits).group(0)
            t.end = t.start + len(lead)
            t.text = t.digits = lead

    # 数位合法性
    if t.base is not None and t.exp is None and not digits_valid(t.digits, t.base):
        t.set(
            t.base,
            "校验失败：数位不合法",
            CAT_HUMAN,
            flag="human",
            note=f"{t.digits} 不是合法的{int_to_zh(t.base)}进制数（原稿有误或进制判断错误）",
        )


# ----------------------------------------------------------------------------
# 等式 / 换算链校验
# ----------------------------------------------------------------------------
def gap_link(gap: str):
    core = gap.strip()
    if core in OP_SYM:
        return ("op", OP_SYM[core])
    if core in OP_WORD:
        return ("op", OP_WORD[core])
    if core in EQ_SYM:
        return ("eq", "=")
    # 只接受"连接词 + 可选的进制说明"这种干净的间隔，避免"这就是满 2 进 1"被误连
    if EQ_GAP.match(gap):
        return ("eq", "=")
    return None


def tok_value(t: Token, base: int) -> Fraction:
    if t.exp is not None:
        return Fraction(int(t.digits, 10)) ** t.exp
    if t.kind == "dec":
        return Fraction(t.text)
    return Fraction(int(t.digits, base))


def chain_holds(chain: List[Token], ops: List[str], bases: List[int]) -> bool:
    """ops[i] 是 chain[i] 与 chain[i+1] 之间的运算；可含多个 '='（连等）。"""
    env, expr = {}, []
    for i, (t, b) in enumerate(zip(chain, bases)):
        env[f"v{i}"] = tok_value(t, b)
        expr.append(f"v{i}")
        if i < len(ops):
            expr.append("==" if ops[i] == "=" else ops[i])
    try:
        return bool(eval(" ".join(expr), {"__builtins__": {}}, env))
    except (ZeroDivisionError, SyntaxError, ValueError):
        return False


def resolve_chain(chain: List[Token], ops: List[str]) -> None:
    if "=" not in ops or any(t.flag == "human" for t in chain):
        return
    unknown = [t for t in chain if t.base is None]
    if not unknown:
        bases = [t.base for t in chain]
        if chain_holds(chain, ops, bases):
            for t in chain:
                t.note = (t.note + "；" if t.note else "") + "等式校验通过"
        else:
            for t in chain:
                t.flag = "human"
                t.category = CAT_HUMAN
                t.note = (t.note + "；" if t.note else "") + "等式不成立（原稿可能有误）"
        return
    if all(len(t.digits) == 1 for t in unknown):
        return  # 单个数字在各进制下读法相同，无需判定

    scope = next((t.scope for t in unknown if t.scope), None)
    known_bases = [t.base for t in chain]

    def consistent(cands):
        ok = []
        for b in cands:
            if not all(digits_valid(t.digits, b) for t in unknown):
                continue
            bases = [kb if kb is not None else b for kb in known_bases]
            if chain_holds(chain, ops, bases):
                ok.append(b)
        return ok

    if scope:
        ok = consistent([scope, 10] if scope != 10 else [10])
        if len(ok) == 1:
            for t in unknown:
                t.set(ok[0], f"等式校验：确定为{int_to_zh(ok[0])}进制", CAT_VERIFY)
            return
        if len(ok) > 1:
            for t in unknown:
                t.set(scope, "等式在多个进制下都成立", CAT_LLM, explicit=False, flag="llm")
            return
        # 上下文进制和十进制都不成立：放开到全部进制再找
        ok = consistent(range(2, 17))
        if len(ok) == 1:
            for t in unknown:
                t.set(
                    ok[0],
                    f"等式推断为{int_to_zh(ok[0])}进制（与上下文不一致）",
                    CAT_LLM,
                    flag="llm",
                )
        else:
            for t in unknown:
                t.set(None, "等式在任何候选进制下都不成立", CAT_HUMAN, explicit=False, flag="human")
        return

    ok = consistent(range(2, 17))
    if 10 in ok:
        for t in unknown:
            t.set(10, "通用数字（等式在十进制下成立）", CAT_RULE)
    elif len(ok) == 1:
        for t in unknown:
            t.set(ok[0], f"等式校验：推断为{int_to_zh(ok[0])}进制", CAT_VERIFY)
    elif len(ok) > 1:
        for t in unknown:
            t.set(ok[0], "等式在多个进制下都成立", CAT_LLM, explicit=False, flag="llm")
    else:
        for t in unknown:
            t.set(None, "等式在任何候选进制下都不成立", CAT_HUMAN, explicit=False, flag="human")


# ----------------------------------------------------------------------------
# 收尾：仍未确定进制的数字
# ----------------------------------------------------------------------------
def finalize(t: Token) -> None:
    if t.base is not None:
        return
    if len(t.digits) == 1:
        t.set(10, "单个数字（保留原写法）", CAT_RULE)
    elif t.scope and digits_valid(t.digits, t.scope):
        t.set(
            t.scope,
            f"仅凭上下文（{int_to_zh(t.scope)}进制）",
            CAT_LLM,
            explicit=False,
            flag="llm",
            note="默认按上下文进制读，需 LLM/人工确认",
        )
    elif t.scope:
        t.set(10, f"规则：不符合{int_to_zh(t.scope)}进制数位 → 十进制", CAT_RULE)
    else:
        t.set(10, "通用数字（无进制语境）", CAT_RULE)


def make_reading(t: Token) -> str:
    if t.base is None or (t.flag == "human" and "数位不合法" in t.route):
        return t.text  # 不猜，保留原文，等人工
    if t.year:
        return t.text
    if t.kind == "plain" and len(t.digits) == 1:
        return t.text
    if t.exp is not None:
        return f"{read_integer(t.digits)}的{read_integer(str(t.exp))}次方"
    if t.kind == "dec":
        ip, fp = t.text.split(".")
        return int_to_zh(int(ip)) + "点" + "".join(ZH_DIGITS[int(c)] for c in fp)
    if t.kind == "grp":
        return "，".join(read_digits(g) for g in t.text.split(" "))
    body = read_integer(t.digits) if t.base == 10 else read_digits(t.digits)
    return f"{int_to_zh(t.base)}进制的{body}" if t.form else body


# ----------------------------------------------------------------------------
# 段落 / 课程
# ----------------------------------------------------------------------------
_CJK = r"一-鿿　-〿＀-￯"


def normalize_segment(text: str, carry_scope: Optional[int] = None) -> SegmentResult:
    text = spoken_dates(text)
    tokens = tokenize(text)

    # 本段提到的非十进制（正文提及 + 显式写法）
    mentions = [(m.start(), base_from_name(m.group(1))) for m in SCOPE_MENTION.finditer(text)]
    mentions += [(t.start, t.base) for t in tokens if t.kind in ("prefix", "sub", "suf")]
    mentions = sorted((p, b) for p, b in mentions if b != 10)

    for t in tokens:
        prev = [b for p, b in mentions if p < t.start]
        t.scope = prev[-1] if prev else carry_scope
        classify(t, text)

    # 用相邻 token 之间的连接词组成等式链
    i = 0
    while i < len(tokens):
        chain, ops = [tokens[i]], []
        j = i
        while j + 1 < len(tokens):
            link = gap_link(text[tokens[j].end : tokens[j + 1].start])
            if not link:
                break
            ops.append(link[1])
            chain.append(tokens[j + 1])
            j += 1
        if len(chain) > 1:
            resolve_chain(chain, ops)
        i = j + 1

    for t in tokens:
        finalize(t)
        t.reading = make_reading(t)

    # 拼出朗读文本；等式链里的运算符号也顺手读出来
    pieces, pos = [], 0
    for k, t in enumerate(tokens):
        gap = text[pos : t.start]
        reading = t.reading
        sign = MINUS_TAIL.search(gap)
        if sign:
            before = text[: pos + sign.start()].rstrip(" \t")
            if not before or before[-1] in OPERAND_BOUNDARIES or OPERAND_CUE.search(before):
                gap = gap[: sign.start()]
                reading = "负" + reading
            elif before.endswith("零下"):
                gap = gap[: sign.start()]
        pieces.append((gap, False))
        pieces.append((reading, True))
        pos = t.end
        if k + 1 < len(tokens):
            gap = text[t.end : tokens[k + 1].start]
            core = gap.strip()
            if t.year and tokens[k + 1].year and core and core in YEAR_RANGE_SEP:
                pieces.append(("至", True))
                pos = tokens[k + 1].start  # 2025-2026学年
            elif core in OP_SYM_READ:
                pieces.append((OP_SYM_READ[core], True))
                pos = tokens[k + 1].start
            elif core in EQ_SYM:
                pieces.append(("等于", True))
                pos = tokens[k + 1].start
    pieces.append((text[pos:], False))
    return SegmentResult(text, glue(pieces), tokens, mentions)


_CJK_OR_PUNCT = re.compile(rf"[{_CJK}]")


def glue(pieces) -> str:
    """拼接原文片段和替换结果；只去掉替换结果和汉字之间的空格，别处的空格不动
    （比如 MOSS 拼音标记前后需要保留的空格）。"""
    out = []
    for i, (s, is_rep) in enumerate(pieces):
        if not is_rep:
            # "1 2" must not become "12" when both individual digits are kept.
            if (
                s.isspace()
                and i > 0
                and i + 1 < len(pieces)
                and pieces[i - 1][0][-1:].isdecimal()
                and pieces[i + 1][0][:1].isdecimal()
            ):
                out.append(s)
                continue
            if i > 0 and pieces[i - 1][1]:
                st = s.lstrip()
                if not st or _CJK_OR_PUNCT.match(st[0]):
                    s = st
            if i + 1 < len(pieces) and pieces[i + 1][1]:
                st = s.rstrip()
                if not st or _CJK_OR_PUNCT.match(st[-1]):
                    s = st
        out.append(s)
    return "".join(out)


# ----------------------------------------------------------------------------
# 给流水线里其他模块用的辅助函数
# ----------------------------------------------------------------------------
def lesson_carry_scopes(segments: List[str], scope_ttl: int = 3) -> List[Optional[int]]:
    """每段开始时延续下来的上下文进制（和 normalize_lesson 的规则一致）。"""
    carry, ttl, out = None, 0, []
    for seg in segments:
        out.append(carry)
        mentions = [base_from_name(m.group(1)) for m in SCOPE_MENTION.finditer(seg)]
        mentions = [b for b in mentions if b != 10]
        if mentions:
            carry, ttl = mentions[-1], scope_ttl
        else:
            ttl -= 1
            if ttl <= 0:
                carry = None
    return out


def scope_at(text: str, pos: int, carry: Optional[int]) -> Optional[int]:
    prev = [base_from_name(m.group(1)) for m in SCOPE_MENTION.finditer(text) if m.start() < pos]
    prev = [b for b in prev if b != 10]
    return prev[-1] if prev else carry


def protected_spans(text: str, carry: Optional[int]) -> List[Tuple[int, int]]:
    """进制写法（1011B、0x1F、十六进制里的 1F）的位置，公式模块不要动它们。"""
    spans = []
    for t in tokenize(text):
        if t.kind in ("prefix", "suf"):
            spans.append((t.start, t.end))
        elif t.kind == "plain" and re.search(r"[A-F]", t.digits):
            pre = PRE_MARK.search(text[max(0, t.start - 12) : t.start])
            if (pre and base_from_name(pre.group(1)) == 16) or scope_at(text, t.start, carry) == 16:
                spans.append((t.start, t.end))
    return spans


def normalize_lesson(segments: List[str], scope_ttl: int = 3) -> List[SegmentResult]:
    """按课程顺序处理；某进制被提及后，在其后 scope_ttl 段内保持为上下文进制。"""
    carry, ttl, results = None, 0, []
    for seg in segments:
        r = normalize_segment(seg, carry)
        if r.mentions:
            carry, ttl = r.mentions[-1][1], scope_ttl
        else:
            ttl -= 1
            if ttl <= 0:
                carry = None
        results.append(r)
    return results
