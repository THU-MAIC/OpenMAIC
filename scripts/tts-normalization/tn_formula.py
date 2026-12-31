# -*- coding: utf-8 -*-
"""
公式规范化（课程 TTS 前置文本规范化的一部分）

流程：在课程稿里找出公式片段 → 解析成语法树 → 按读法规范念出来。
必须先解析结构再朗读，因为"根号管到哪里、平方属于谁、分数线上下是什么"
光靠字符替换搞不对：
    √(1−x²)  → 根号下一减x的平方
    (x+1)²   → x加一的和的平方      （不是 x加一的平方，那会被听成 x + 1²）
    \frac{x+1}{x-1} → x减一分之x加一

支持三种写法：LaTeX（$...$）、Unicode（x² √ ∫ ≤ ′ Δ）、ASCII（x^2, sqrt, dy/dx）。

判断不了的不硬猜：
    - 解析失败的片段原样保留，送 LLM；
    - 写法本身有歧义的（√1−x² 根号管到哪、1/2x 是 x/2 还是 1/(2x)），
      按数学惯例读，同时标记送 LLM/人工确认原稿意图。

读法规范（READ_*、FUNC_READ 等）集中放在文件开头，和教研确认后改表即可。
"""

from __future__ import annotations

import re
from contextvars import ContextVar
from dataclasses import dataclass, field
from typing import List, Optional

from letter_names import GREEK_NAMES
from tn_base import MINUS_SIGNS, ZH_DIGITS, glue, int_to_zh, read_integer

# ----------------------------------------------------------------------------
# 读法规范（可配置）
# ----------------------------------------------------------------------------
REL_READ = {
    "=": "等于",
    "≠": "不等于",
    "<": "小于",
    ">": "大于",
    "≤": "小于等于",
    "≥": "大于等于",
    "≈": "约等于",
    "→": "趋近于",
    "∈": "属于",
    "∉": "不属于",
    "⊂": "真包含于",
    "⊆": "包含于",
    "⊥": "垂直于",
    "∥": "平行于",
    "≌": "全等于",
    "∽": "相似于",
    "⇒": "推出",
    "⇔": "等价于",
}
GREEK_READ = {**GREEK_NAMES, "∞": "无穷大", "∅": "空集", "∂": "偏", "∵": "因为", "∴": "所以"}
# 函数名怎么读：默认保留英文（老师通常直接念 sin、cos），也可改成"正弦"等
FUNC_READ = {
    "sin": "sin",
    "cos": "cos",
    "tan": "tan",
    "cot": "cot",
    "sec": "sec",
    "csc": "csc",
    "ln": "ln",
    "log": "log",
    "lg": "lg",
    "exp": "exp",
    "arcsin": "arcsin",
    "arccos": "arccos",
    "arctan": "arctan",
    "max": "max",
    "min": "min",
    "det": "det",
}
PRIME_READ = "撇"  # f′(x) → f撇x；也可改成"导"
CALL_COMPOUND = "{f}括号{x}括号"  # f(x+1) 的读法
FUNC_LETTERS = set("fghFGHφ")  # 这些字母后面紧跟括号时当函数调用，其他字母当乘法

FUNC_NAMES = set(FUNC_READ)
GREEK = "".join(GREEK_READ)

# ----------------------------------------------------------------------------
# 词法
# ----------------------------------------------------------------------------
_SUP = {
    "⁰": "0",
    "¹": "1",
    "²": "2",
    "³": "3",
    "⁴": "4",
    "⁵": "5",
    "⁶": "6",
    "⁷": "7",
    "⁸": "8",
    "⁹": "9",
    "ⁿ": "n",
    "⁻": "-",
    "⁺": "+",
}
_SUB = {
    "₀": "0",
    "₁": "1",
    "₂": "2",
    "₃": "3",
    "₄": "4",
    "₅": "5",
    "₆": "6",
    "₇": "7",
    "₈": "8",
    "₉": "9",
    "ₙ": "n",
    "ᵢ": "i",
}
_LATEX_CMD = {
    "frac": ("FRAC", None),
    "dfrac": ("FRAC", None),
    "tfrac": ("FRAC", None),
    "binom": ("BINOM", None),
    "sqrt": ("SQRT", None),
    "int": ("INT", None),
    "iint": ("INT", "二重"),
    "oint": ("INT", "环路"),
    "sum": ("SUM", None),
    "prod": ("PROD", None),
    "lim": ("LIM", None),
    "vec": ("MOD", "vec"),
    "overrightarrow": ("MOD", "vec"),
    "bar": ("MOD", "bar"),
    "overline": ("MOD", "overline"),
    "hat": ("MOD", "hat"),
    "widehat": ("MOD", "hat"),
    "tilde": ("MOD", "tilde"),
    "widetilde": ("MOD", "tilde"),
    "angle": ("GEOM", "角"),
    "triangle": ("GEOM", "三角形"),
    "circ": ("DEG", None),
    "degree": ("DEG", None),
    "cdot": ("OP", "×"),
    "times": ("OP", "×"),
    "div": ("OP", "÷"),
    "pm": ("OP", "±"),
    "cup": ("OP", "∪"),
    "cap": ("OP", "∩"),
    "le": ("REL", "≤"),
    "leq": ("REL", "≤"),
    "ge": ("REL", "≥"),
    "geq": ("REL", "≥"),
    "ne": ("REL", "≠"),
    "neq": ("REL", "≠"),
    "approx": ("REL", "≈"),
    "to": ("REL", "→"),
    "rightarrow": ("REL", "→"),
    "Rightarrow": ("REL", "⇒"),
    "implies": ("REL", "⇒"),
    "Leftrightarrow": ("REL", "⇔"),
    "iff": ("REL", "⇔"),
    "in": ("REL", "∈"),
    "notin": ("REL", "∉"),
    "subset": ("REL", "⊂"),
    "subseteq": ("REL", "⊆"),
    "perp": ("REL", "⊥"),
    "parallel": ("REL", "∥"),
    "cong": ("REL", "≌"),
    "sim": ("REL", "∽"),
    "infty": ("ID", "∞"),
    "emptyset": ("ID", "∅"),
    "varnothing": ("ID", "∅"),
    "partial": ("ID", "∂"),
    "because": ("ID", "∵"),
    "therefore": ("ID", "∴"),
    "pi": ("ID", "π"),
    "alpha": ("ID", "α"),
    "beta": ("ID", "β"),
    "gamma": ("ID", "γ"),
    "theta": ("ID", "θ"),
    "lambda": ("ID", "λ"),
    "mu": ("ID", "μ"),
    "sigma": ("ID", "σ"),
    "omega": ("ID", "ω"),
    "varphi": ("ID", "φ"),
    "phi": ("ID", "φ"),
    "delta": ("ID", "δ"),
    "Delta": ("ID", "Δ"),
    "varepsilon": ("ID", "ε"),
    "epsilon": ("ID", "ε"),
}
_LATEX_IGNORE = {
    "left",
    "right",
    "mathrm",
    "mathit",
    "mathbf",
    "mathbb",
    "mathcal",
    "mathsf",
    "textbf",
    "textit",
    "boxed",
    "displaystyle",
    "limits",
    "nolimits",
    ",",
    ";",
    "!",
    " ",
    "quad",
    "qquad",
}
_LATEX_TEXT = {"text", "mbox", "textrm"}


class FormulaError(Exception):
    pass


@dataclass
class Tok:
    type: str
    val: Optional[str] = None


def lex(s: str) -> List[Tok]:
    out: List[Tok] = []
    i, n = 0, len(s)
    while i < n:
        c = s[i]
        if c.isspace():
            i += 1
        elif c == "\\":
            m = re.match(r"\\([A-Za-z]+|.)", s[i:])
            name = m.group(1)
            i += len(m.group(0))
            if name in _LATEX_IGNORE:
                continue
            if name in _LATEX_TEXT:
                while i < n and s[i].isspace():
                    i += 1
                if i < n and s[i] == "{":
                    depth, start = 1, i + 1
                    i += 1
                    while i < n and depth > 0:
                        if s[i] == "{" and s[i - 1] != "\\":
                            depth += 1
                        elif s[i] == "}" and s[i - 1] != "\\":
                            depth -= 1
                        i += 1
                    txt = s[start : i - 1].strip()
                    if txt:
                        out.append(Tok("TEXT", txt))
                continue
            if name in ("{", "}"):
                continue
            if name in FUNC_NAMES:
                out.append(Tok("FUNC", name))
            elif name in _LATEX_CMD:
                t, v = _LATEX_CMD[name]
                out.append(Tok(t, v))
            else:
                raise FormulaError(f"不认识的 LaTeX 命令 \\{name}")
        elif c in "0123456789" or (c == "." and i + 1 < n and s[i + 1] in "0123456789"):
            m = re.match(r"\d*\.?\d+", s[i:])
            out.append(Tok("NUM", m.group(0)))
            i += len(m.group(0))
        elif c.isalpha() and c.isascii():
            m = re.match(r"[A-Za-z]+", s[i:])
            w = m.group(0)
            i += len(w)
            if w in FUNC_NAMES:
                out.append(Tok("FUNC", w))
            elif w == "lim":
                out.append(Tok("LIM"))
            elif w == "sqrt":
                out.append(Tok("SQRT"))
            else:
                out.extend(Tok("ID", ch) for ch in w)  # xy → x·y
        elif c in GREEK:
            out.append(Tok("ID", c))
            i += 1
        elif c in _SUP:
            j = i
            while j < n and s[j] in _SUP:
                j += 1
            inner = "".join(_SUP[ch] for ch in s[i:j])
            out.append(Tok("CARET"))
            out.append(Tok("LB"))
            out.extend(lex(inner))
            out.append(Tok("RB"))
            i = j
        elif c in _SUB:
            j = i
            while j < n and s[j] in _SUB:
                j += 1
            inner = "".join(_SUB[ch] for ch in s[i:j])
            out.append(Tok("UNDER"))
            out.append(Tok("LB"))
            out.extend(lex(inner))
            out.append(Tok("RB"))
            i = j
        else:
            i += 1
            if c in MINUS_SIGNS or c in "+±∪∩":
                out.append(Tok("OP", "-" if c in MINUS_SIGNS else c))
            elif c in "×·*":
                out.append(Tok("OP", "×"))
            elif c == "/":
                out.append(Tok("OP", "/"))
            elif c == "÷":
                out.append(Tok("OP", "÷"))
            elif c in "=≠<>≤≥≈→∈∉⊂⊆⊥∥≌∽⇒⇔":
                out.append(Tok("REL", c))
            elif c == "°":
                out.append(Tok("DEG"))
            elif c in "∠△":
                out.append(Tok("GEOM", "角" if c == "∠" else "三角形"))
            elif c == "√":
                out.append(Tok("SQRT"))
            elif c in "∛∜":
                out.append(Tok("SQRT", "3" if c == "∛" else "4"))
            elif c == "∫":
                out.append(Tok("INT"))
            elif c == "∑":
                out.append(Tok("SUM"))
            elif c in "′'":
                out.append(Tok("PRIME"))
            elif c == "″":
                out.append(Tok("PRIME"))
                out.append(Tok("PRIME"))
            elif c == "^":
                out.append(Tok("CARET"))
            elif c == "_":
                out.append(Tok("UNDER"))
            elif c in "([":
                out.append(Tok("LP"))
            elif c in ")]":
                out.append(Tok("RP"))
            elif c == "{":
                out.append(Tok("LB"))
            elif c == "}":
                out.append(Tok("RB"))
            elif c == "|":
                out.append(Tok("BAR"))
            elif c == "!":
                out.append(Tok("BANG"))
            else:
                raise FormulaError(f"不认识的符号 {c!r}")
    return out


# ----------------------------------------------------------------------------
# 语法分析（递归下降）；节点用元组表示
# ----------------------------------------------------------------------------
_PRIMARY_START = {
    "NUM",
    "ID",
    "TEXT",
    "LP",
    "FUNC",
    "SQRT",
    "FRAC",
    "BINOM",
    "MOD",
    "GEOM",
    "LB",
    "LIM",
    "INT",
    "SUM",
    "PROD",
}


class Parser:
    def __init__(self, toks: List[Tok]):
        self.toks, self.i = toks, 0
        self.abs_depth = 0
        self.stop_d = False
        self.warnings: List[str] = []

    # -- 工具 --
    def peek(self, k=0) -> Optional[Tok]:
        j = self.i + k
        return self.toks[j] if j < len(self.toks) else None

    def take(self, type_=None, val=None) -> Tok:
        t = self.peek()
        if t is None or (type_ and t.type != type_) or (val and t.val != val):
            raise FormulaError(f"期望 {type_ or ''}{val or ''}，实际 {t.type if t else '结尾'}")
        self.i += 1
        return t

    def at(self, type_, val=None) -> bool:
        t = self.peek()
        return t is not None and t.type == type_ and (val is None or t.val == val)

    def parse(self):
        node = self.relation()
        if self.peek() is not None:
            raise FormulaError(f"有多余内容：{self.peek().type}")
        return node

    # -- 文法 --
    def relation(self):
        items, ops = [self.additive()], []
        while self.at("REL"):
            ops.append(self.take().val)
            items.append(self.additive())
        return items[0] if not ops else ("rel", items, ops)

    def additive(self):
        node = self.term()
        while self.at("OP") and self.peek().val in "+-±∪∩":
            op = self.take().val
            node = ("bin", op, node, self.term())
        return node

    def _starts_implicit(self) -> bool:
        t = self.peek()
        if t is None:
            return False
        if t.type == "BAR":
            return self.abs_depth == 0
        if t.type == "ID" and t.val == "d" and self.stop_d:
            nxt = self.peek(1)
            if nxt is not None and nxt.type == "ID":
                return False  # 积分末尾的 dx
        return t.type in _PRIMARY_START

    def term(self):
        node = self.unary()
        while True:
            if self.at("OP") and self.peek().val in "×/÷":
                op = self.take().val
                right = self.unary()
                # dy/dx：分母的 d 和后面的变量是一个整体
                if op == "/" and right == ("sym", "d") and self.at("ID"):
                    right = ("bin", "imul", right, ("sym", self.take().val))
                elif op == "/" and self._starts_implicit():
                    self.warnings.append(
                        "“a/bc”写法有歧义（可能是 (a/b)·c，也可能是 a/(bc)），按 (a/b)·c 读"
                    )
                node = ("frac", node, right) if op == "/" else ("bin", op, node, right)
            elif self._starts_implicit():
                node = ("bin", "imul", node, self.unary())
            else:
                return node

    def unary(self):
        if self.at("OP") and self.peek().val in "+-±":
            op = self.take().val
            inner = self.unary()
            return ("neg", inner) if op == "-" else ("pm", inner) if op == "±" else inner
        return self.power()

    def _group_or_atom(self):
        if self.at("LB"):
            self.take("LB")
            node = self.relation()
            self.take("RB")
            return node
        if self.at("LP"):
            return self.primary()
        if self.at("OP", "-"):
            self.take()
            return ("neg", self._group_or_atom())
        t = self.take()
        if t.type == "NUM":
            return ("num", t.val)
        if t.type == "ID":
            return ("sym", t.val)
        raise FormulaError("上下标内容无法解析")

    def power(self):
        node = self.postfix()
        if self.at("CARET"):
            self.take()
            # 30^\circ 或 30^{\circ} → 三十度
            if self.at("DEG"):
                self.take()
                return ("deg", node)
            if (
                self.at("LB")
                and self.peek(1) is not None
                and self.peek(1).type == "DEG"
                and self.peek(2) is not None
                and self.peek(2).type == "RB"
            ):
                self.take("LB")
                self.take("DEG")
                self.take("RB")
                return ("deg", node)
            node = ("pow", node, self._group_or_atom())
        return node

    def postfix(self):
        node = self.primary()
        while True:
            if self.at("PRIME"):
                n = 0
                while self.at("PRIME"):
                    self.take()
                    n += 1
                node = ("prime", node, n)
            elif self.at("DEG"):
                self.take()
                node = ("deg", node)
            elif self.at("UNDER"):
                self.take()
                node = ("sub", node, self._group_or_atom())
            elif self.at("BANG"):
                self.take()
                node = ("fact", node)
            elif self.at("LP") and self._callable(node):
                self.take("LP")
                arg = self.relation()
                self.take("RP")
                node = ("call", node, arg)
            else:
                return node

    @staticmethod
    def _callable(node) -> bool:
        while node[0] in ("prime", "sub"):
            node = node[1]
        return node[0] == "sym" and node[1] in FUNC_LETTERS

    def primary(self):
        t = self.peek()
        if t is None:
            raise FormulaError("公式不完整")
        if t.type == "NUM":
            self.take()
            return ("num", t.val)
        if t.type == "TEXT":
            self.take()
            return ("text", t.val)
        if t.type == "ID":
            self.take()
            if t.val in "Δδ" and self.peek() is not None and self.peek().type == "ID":
                return ("delta", ("sym", self.take().val))
            return ("sym", t.val)
        if t.type == "MOD":
            self.take()
            return ("mod", t.val, self._group_or_atom())
        if t.type == "GEOM":
            self.take()
            if self.at("LB"):
                target = self._group_or_atom()
            elif self.at("ID"):
                target = ("sym", self.take().val)
                while self.at("ID") and self.peek().val.isascii() and self.peek().val.isupper():
                    target = ("bin", "imul", target, ("sym", self.take().val))
            else:
                target = self._group_or_atom()
            return ("geom", t.val, target)
        if t.type == "BINOM":
            self.take()
            return ("binom", self._group_or_atom(), self._group_or_atom())
        if t.type == "LP":
            self.take()
            inner = self.relation()
            self.take("RP")
            return ("paren", inner)
        if t.type == "LB":
            self.take()
            inner = self.relation()
            self.take("RB")
            return inner
        if t.type == "BAR" and self.abs_depth == 0:
            self.take()
            self.abs_depth += 1
            inner = self.relation()
            self.abs_depth -= 1
            self.take("BAR")
            return ("abs", inner)
        if t.type == "FRAC":
            self.take()
            return ("frac", self._group_or_atom(), self._group_or_atom())
        if t.type == "SQRT":
            self.take()
            n = ("num", t.val) if t.val else None
            # LaTeX 的 \sqrt[n]{x}
            if n is None and self.at("LP") and self._is_latex_index():
                self.take("LP")
                n = self._group_or_atom()
                self.take("RP")
            if self.at("LB") or self.at("LP"):
                arg = self.primary()
                grouped = True
            else:
                arg = self.postfix()
                grouped = False
            if not grouped and self.at("OP") and self.peek().val in "+-":
                self.warnings.append(
                    "根号后没有括号，辖域有歧义：按“根号只管紧跟的一项”读，请确认原意"
                )
            return ("sqrt", arg, n)
        if t.type == "FUNC":
            self.take()
            pw = base = None
            for _ in range(2):
                if self.at("CARET") and pw is None:
                    self.take()
                    pw = self._group_or_atom()
                elif self.at("UNDER") and base is None:
                    self.take()
                    base = self._group_or_atom()
            if self.at("LP"):
                arg = self.primary()
            else:
                arg = self.power()
                while self._starts_implicit() and not self.at("FUNC"):
                    arg = ("bin", "imul", arg, self.power())
            return ("func", t.val, pw, arg, base)
        if t.type == "LIM":
            self.take()
            self.take("UNDER")
            cond = self._group_or_atom()
            return ("lim", cond, self.term())
        if t.type in ("INT", "SUM", "PROD"):
            self.take()
            lo = hi = None
            for _ in range(2):
                if self.at("UNDER"):
                    self.take()
                    lo = self._group_or_atom()
                elif self.at("CARET"):
                    self.take()
                    hi = self._group_or_atom()
            if t.type == "SUM":
                return ("sum", lo, hi, self.term())
            if t.type == "PROD":
                return ("prod", lo, hi, self.term())
            saved, self.stop_d = self.stop_d, True
            body = self.additive()
            self.stop_d = saved
            var = None
            if self.at("ID", "d") and self.peek(1) is not None and self.peek(1).type == "ID":
                self.take()
                var = ("sym", self.take().val)
            return ("int", lo, hi, body, var, t.val)
        raise FormulaError(f"这里不应出现 {t.type}{' ' + t.val if t.val else ''}")

    def _is_latex_index(self) -> bool:
        # LaTeX 源里的 \sqrt[3]{x} 或 \sqrt[n]{x}（lex 把 [ 当 LP）：形如 [数字/字母]{...}
        return (
            self.peek(1) is not None
            and self.peek(1).type in ("NUM", "ID")
            and self.peek(2) is not None
            and self.peek(2).type == "RP"
            and self.peek(3) is not None
            and self.peek(3).type == "LB"
        )


# ----------------------------------------------------------------------------
# 朗读
# ----------------------------------------------------------------------------
_NUM_HOOK = ContextVar("formula_num_hook", default=None)


def say_num(s: str) -> str:
    num_hook = _NUM_HOOK.get()
    if num_hook is not None:
        r = num_hook(s)
        if r is not None:
            return r
    if "." in s:
        ip, fp = s.split(".")
        return (int_to_zh(int(ip)) if ip else "零") + "点" + "".join(ZH_DIGITS[int(c)] for c in fp)
    return read_integer(s)


def _unparen(n):
    while n[0] == "paren":
        n = n[1]
    return n


def _is_atom(n) -> bool:
    n = _unparen(n)
    if n[0] in ("num", "sym"):
        return True
    if n[0] in ("sub", "prime"):
        return _is_atom(n[1])
    return False


def _sum_word(n) -> Optional[str]:
    n = _unparen(n)
    if n[0] == "bin" and n[1] == "+":
        return "的和"
    if n[0] == "bin" and n[1] == "-":
        return "的差"
    return None


def _join(a: str, b: str) -> str:
    # 保留字母与数字的词界，例如 2 x、x 1、x y。
    if a and b and a[-1].isascii() and a[-1].isalnum() and b[0].isascii() and b[0].isalnum():
        return a + " " + b
    return a + b


def say(n) -> str:
    k = n[0]
    if k == "num":
        return say_num(n[1])
    if k == "text":
        return n[1]
    if k == "sym":
        return GREEK_READ.get(n[1], n[1])
    if k == "deg":
        return say(n[1]) + "度"
    if k == "geom":
        return _join(n[1], say(n[2]))
    if k == "mod":
        kind, inner = n[1], _unparen(n[2])
        s_in = say(inner)
        if kind == "vec":
            return _join("向量", s_in)
        if kind == "bar":
            return s_in + "拔"
        if kind == "overline":
            if inner[0] == "bin" and inner[1] == "imul":
                return _join("线段", s_in)
            return s_in + "上划线"
        if kind == "hat":
            return s_in + "帽"
        if kind == "tilde":
            return s_in + "波浪"
        return s_in
    if k == "binom":
        return f"从{say(n[1])}中选{say(n[2])}的组合数"
    if k == "paren":
        return say(n[1])
    if k == "neg":
        return "负" + say(n[1])
    if k == "pm":
        return "正负" + say(n[1])
    if k == "bin":
        op, a, b = n[1], n[2], n[3]
        if op == "imul":
            right = say(b) + (_sum_word(b) or "") if _sum_word(b) else say(b)
            if _sum_word(b) or _sum_word(a):
                left = say(a) + (_sum_word(a) or "")
                return left + "乘" + right
            return _join(say(a), right)
        word = {"+": "加", "-": "减", "±": "正负", "×": "乘", "÷": "除以", "∪": "并", "∩": "交"}[op]
        # 乘除两边是带括号的和/差时，说"…的和"避免歧义
        sa = say(a) + (_sum_word(a) or "") if op in "×÷" else say(a)
        sb = say(b) + (_sum_word(b) or "") if op in "×÷-" and n[3][0] == "paren" else say(b)
        return sa + word + sb
    if k == "frac":
        a, b = _unparen(n[1]), _unparen(n[2])
        # dy/dx、Δy/Δx 读作"比"
        if _is_d(a) and _is_d(b):
            return f"d{say(a[3])}比d{say(b[3])}"
        if a[0] == "delta" and b[0] == "delta":
            return f"{say(a)}比{say(b)}"
        if a[0] == "neg":
            return f"负{say(b)}分之{say(a[1])}"
        return f"{say(b)}分之{say(a)}"
    if k == "pow":
        base, e = n[1], _unparen(n[2])
        if base[0] == "paren":
            sb = say(base) + (_sum_word(base) or "")
        else:
            sb = say(base)
        if e == ("num", "2"):
            return sb + "的平方"
        if e == ("num", "3"):
            return sb + "的立方"
        return f"{sb}的{say(e)}次方"
    if k == "sub":
        s = _unparen(n[2])
        return _join(say(n[1]), say(s)) if _is_atom(s) else f"{say(n[1])}下标{say(s)}"
    if k == "prime":
        return say(n[1]) + PRIME_READ * n[2]
    if k == "call":
        arg = _unparen(n[2])
        if _is_atom(arg):
            return _join(say(n[1]), say(arg))
        return CALL_COMPOUND.format(f=say(n[1]), x=say(arg))
    if k == "func":
        name = FUNC_READ.get(n[1], n[1])
        base = n[4] if len(n) > 4 else None
        arg = n[3]
        if base is not None and n[1] == "log":
            core = f"以{say(base)}为底{say(arg)}的对数"
            if n[2] is not None:
                pw = _unparen(n[2])
                core += (
                    "的平方"
                    if pw == ("num", "2")
                    else "的立方"
                    if pw == ("num", "3")
                    else f"的{say(pw)}次方"
                )
            return core
        if base is not None:
            name = f"{name}下标{say(base)}"
        if n[2] is not None:
            pw = _unparen(n[2])
            name += (
                "平方" if pw == ("num", "2") else "立方" if pw == ("num", "3") else f"{say(pw)}次方"
            )
        if arg[0] == "paren" and _sum_word(arg):
            return f"{name}括号{say(arg)}括号"
        return _join(name, say(arg))
    if k == "sqrt":
        arg, idx = _unparen(n[1]), n[2]
        head = "根号" if idx is None else f"{say(idx)}次根号"
        return head + say(arg) if (_is_atom(arg) and idx is None) else head + "下" + say(arg)
    if k == "abs":
        return say(n[1]) + "的绝对值"
    if k == "fact":
        return say(n[1]) + "的阶乘"
    if k == "delta":
        return "德尔塔" + say(n[1])
    if k == "lim":
        cond, body = _unparen(n[1]), n[2]
        body_s = say(body) + (_sum_word(body) or "") if body[0] == "paren" else say(body)
        if cond[0] == "rel" and cond[2] == ["→"]:
            return f"当{say(cond[1][0])}趋近于{say(cond[1][1])}时，{body_s}的极限"
        return f"{say(cond)}时，{body_s}的极限"
    if k == "int":
        lo, hi, body, var = n[1], n[2], n[3], n[4]
        prefix = (n[5] or "") if len(n) > 5 else ""
        head = (
            f"从{say(lo)}到{say(hi)}{prefix}积分"
            if lo is not None and hi is not None
            else f"{prefix}积分"
        )
        tail = "d" + say(var) if var is not None else ""
        return _join(head + say(body), tail)
    if k == "sum":
        lo, hi, body = n[1], n[2], n[3]
        if lo is not None and lo[0] == "rel" and hi is not None:
            return f"{say(lo[1][0])}从{say(lo[1][1])}到{say(hi)}，{say(body)}求和"
        return f"{say(body)}求和"
    if k == "prod":
        lo, hi, body = n[1], n[2], n[3]
        if lo is not None and lo[0] == "rel" and hi is not None:
            return f"{say(lo[1][0])}从{say(lo[1][1])}到{say(hi)}，{say(body)}连乘"
        return f"{say(body)}连乘"
    if k == "rel":
        out = say(n[1][0])
        for op, item in zip(n[2], n[1][1:]):
            out += REL_READ[op] + say(item)
        return out
    raise FormulaError(f"未知节点 {k}")


def _is_d(n) -> bool:
    return n[0] == "bin" and n[1] == "imul" and n[2] == ("sym", "d") and _is_atom(n[3])


def read_formula(src: str, num_hook=None):
    """返回 (读法, 警告列表)。解析失败抛 FormulaError。
    num_hook(数字串) -> (读法, 警告) 或 None，用于让公式里的数字服从进制语境。"""
    p = Parser(lex(src))
    tree = p.parse()
    extra: List[str] = []

    def hook(s):
        if num_hook is None:
            return None
        r = num_hook(s)
        if r is None:
            return None
        extra.append(r[1])
        return r[0]

    token = _NUM_HOOK.set(hook)
    try:
        text = say(tree)
    finally:
        _NUM_HOOK.reset(token)
    return text, p.warnings + extra


# ----------------------------------------------------------------------------
# 在课程稿里找公式片段
# ----------------------------------------------------------------------------
_MINUS = re.escape(MINUS_SIGNS)
_MATH_CHARS = (
    GREEK + _MINUS + r"A-Za-z0-9\.\+×÷\*/=≠≤≥<>≈→∈∉⊂⊆∪∩⊥∥≌∽⇒⇔°∠△√∛∜∫∑′'″"
    r"⁰¹²³⁴⁵⁶⁷⁸⁹ⁿ⁻⁺₀-₉ₙᵢ\(\)\[\]\{\}\|\^_!·± \t"
)
RUN_RE = re.compile(rf"[{_MATH_CHARS}]+")
LATEX_RE = re.compile(r"\$\$?(.+?)\$\$?|\\\((.+?)\\\)")
_SIGNAL_RE = re.compile(
    r"[=≠≤≥<>≈→∈∉⊂⊆∪∩⊥∥≌∽⇒⇔°∠△√∛∜∫∑′'″²³¹⁰⁴⁵⁶⁷⁸⁹ⁿ⁻\^_|!·±+−×÷*/]|"
    r"[A-Za-z]\(|\d[A-Za-zπ]|"
    rf"[A-Za-z0-9)]\s*[{_MINUS}]\s*[A-Za-z0-9(]|Δ[A-Za-z]|lim"
)
# 连续两个符号交给公式语法拆解，例如 2 - -1 或 2 - (-1)。
_SIGNED_RHS = re.compile(
    rf"[A-Za-z0-9)\]]\s*[{_MINUS}+×÷*/=<>≤≥]\s*[(\[]?\s*[{_MINUS}]\s*[A-Za-z0-9.(\[]"
)
_ALLOWED_WORDS = FUNC_NAMES | {"lim", "sqrt"}
_GEOM_PIECE_RE = re.compile(r"[∠△⊥∥≌∽]")
_CJK = "一-鿿"


@dataclass
class FormulaSpan:
    start: int
    end: int
    text: str
    reading: str = ""
    route: str = ""
    flag: Optional[str] = None
    note: str = ""


@dataclass
class FormulaResult:
    original: str
    spoken: str
    spans: List[FormulaSpan] = field(default_factory=list)


def _bad_word(piece: str) -> Optional[re.Match]:
    for m in re.finditer(r"[A-Za-z]{2,}", piece):
        w = m.group(0)
        if w in _ALLOWED_WORDS:
            continue
        if len(w) == 2 and w.islower():
            continue  # dx、xy 这类
        if len(w) == 2 and w[0] == "d":
            continue
        if w.isupper() and len(w) <= 3 and _GEOM_PIECE_RE.search(piece):
            continue  # ∠ABC、△DEF、AB ⊥ CD 里的几何顶点名
        return m
    return None


def find_spans(text: str, protected=()) -> List[tuple]:
    spans = []
    taken = [False] * len(text)
    for m in LATEX_RE.finditer(text):
        body = m.group(1) or m.group(2)
        spans.append((m.start(), m.end(), body, "latex"))
        for i in range(m.start(), m.end()):
            taken[i] = True
    # 受保护的位置（如进制写法 1011B、0x1F）当作分隔符
    masked = list(text)
    for ps, pe in protected:
        for i in range(ps, pe):
            masked[i] = "\u0000"
    masked = "".join(masked)
    for m in RUN_RE.finditer(masked):
        s, e = m.span()
        if any(taken[s:e]):
            continue
        # 先按"不像公式的英文单词"（GPT、Python）切开
        pieces, pos = [], s
        while True:
            bw = _bad_word(text[pos:e])
            if not bw:
                pieces.append((pos, e))
                break
            pieces.append((pos, pos + bw.start()))
            pos = pos + bw.end()
        for ps, pe in pieces:
            seg = text[ps:pe]
            lstrip = len(seg) - len(seg.lstrip(" ."))
            rstrip = len(seg) - len(seg.rstrip(" ."))
            ps, pe = ps + lstrip, pe - rstrip
            seg = text[ps:pe]
            if not seg:
                continue
            if not _SIGNED_RHS.search(seg):
                if not re.search(rf"[A-Za-z{GREEK}√∛∜∫∑]", seg):
                    continue  # 普通数字算式继续走进制/等式校验
                if not _SIGNAL_RE.search(seg):
                    continue  # 单独的字母（x 轴、图 b）不当公式
            spans.append((ps, pe, seg, "plain"))
    return sorted(spans)


def normalize_segment(text: str, protected=(), num_hook_at=None) -> FormulaResult:
    """num_hook_at(位置) -> num_hook，用于按位置取进制语境（由流水线提供）。"""
    pieces, pos, spans = [], 0, []
    for s, e, body, kind in find_spans(text, protected):
        sp = FormulaSpan(s, e, text[s:e])
        try:
            reading, warns = read_formula(body, num_hook_at(s) if num_hook_at else None)
            sp.reading = reading
            sp.route = "LaTeX 公式" if kind == "latex" else "公式"
            if warns:
                sp.flag, sp.note = "llm", "；".join(warns)
        except (FormulaError, RecursionError, IndexError) as ex:
            sp.reading, sp.route = sp.text, "解析失败，原样保留"
            sp.flag, sp.note = "llm", str(ex)
        spans.append(sp)
        pieces.append((text[pos:s], False))
        pieces.append((sp.reading, True))
        pos = e
    pieces.append((text[pos:], False))
    return FormulaResult(text, glue(pieces), spans)
