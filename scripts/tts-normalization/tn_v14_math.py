"""Speech renderer over the shared formula parser. No lexical guessing of missing groups."""

import re
import unicodedata
import tn_formula as fm
from tn_base import int_to_zh

FUNCTIONS = {
    "sin": "正弦",
    "cos": "余弦",
    "tan": "正切",
    "cot": "余切",
    "ln": "自然对数",
    "log": "对数",
    "arcsin": "反正弦",
    "arccos": "反余弦",
    "arctan": "反正切",
    "sec": "正割",
    "csc": "余割",
}
NUM = r"[0-9]+(?:\.[0-9]+)?"
SCALAR = r"(?:[a-zA-Z]|[α-ω]|[零一二三四五六七八九十百千万]+|" + NUM + ")"
OP = {
    "+": "加",
    "-": "减去",
    "×": "乘以",
    "÷": "除以",
    "imul": "乘以",
    "±": "加减",
    "∪": "并",
    "∩": "交",
}
BRACKET = {"+": "的和", "-": "的差", "×": "的积", "imul": "的积", "÷": "的商"}


def num(s):
    ip, dot, fp = s.partition(".")
    if len(ip) > 14 or len(ip) > 1 and ip.startswith("0"):
        return s
    return int_to_zh(int(ip or "0")) + (
        "点" + "".join("零一二三四五六七八九"[int(d)] for d in fp) if dot else ""
    )


def unwrap(n):
    while n[0] == "paren":
        n = n[1]
    return n


def group(n):
    n = unwrap(n)
    if n[0] == "bin" and n[1] in BRACKET:
        return say(n) + BRACKET[n[1]]
    if n[0] in ("bin", "rel", "frac"):
        return "从这里开始，" + say(n) + "，到这里为止"
    return say(n)


def exponent(base, e):
    e = unwrap(e)
    if e == ("num", "2"):
        return base + "的平方"
    if e == ("num", "3"):
        return base + "的立方"
    return base + "的" + group(e) + "次方"


def say(n):
    k = n[0]
    if k == "num":
        return num(n[1])
    if k == "sym":
        return fm.GREEK_READ.get(n[1], n[1].upper())
    if k == "paren":
        return group(n[1])
    if k == "bin":
        op, a, b = n[1:]
        return say(a) + OP[op] + say(b)
    if k == "neg":
        return "负" + ("的，" if n[1][0] == "pow" else "") + say(n[1])
    if k == "frac":
        a, b = n[1:]
        if fm._is_d(unwrap(a)) and fm._is_d(unwrap(b)):
            return fm.say(n)
        return group(b) + "分之" + group(a)
    if k == "sqrt":
        return (group(n[2]) + "次" if n[2] else "") + "根号下" + group(n[1])
    if k == "abs":
        return group(n[1]) + "的绝对值"
    if k == "sub":
        return say(n[1]) + "下标" + group(n[2]) + "，"
    if k == "pow":
        return exponent(say(n[1]), n[2])
    if k == "call":
        name, x = n[1:]
        if name[0] == "prime":
            return say(name[1]) + "在" + group(x) + "处的" + num(str(name[2])) + "阶导数"
        return "函数" + say(name) + "在" + group(x) + "处的值"
    if k == "func":
        name, power, arg = n[1:4]
        base = n[4] if len(n) > 4 else None
        if base is not None and name != "log":
            return fm.say(n)
        value = (
            ("以" + group(base) + "为底，" if base else "") + group(arg) + "的" + FUNCTIONS[name]
        )
        return exponent(value, power) if power is not None else value
    if k == "rel":
        return say(n[1][0]) + "".join(
            fm.REL_READ[op] + say(item) for op, item in zip(n[2], n[1][1:])
        )
    if k == "deg":
        return say(n[1]) + "度"
    return fm.say(n)


def vulgar(m):
    fraction = unicodedata.normalize("NFKC", m[0][-1])
    top, bottom = fraction.split("⁄")
    return (num(m[0][:-1]) + "又" if len(m[0]) > 1 else "") + num(bottom) + "分之" + num(top)


def formulas(text, flags, calculus=False):
    # Make Unicode powers visible even when the old span finder excludes
    # standalone arithmetic with no variables.
    if not re.search(r"[a-zA-Z$^_\\]", text):
        text = re.sub(
            r"(?<![.0-9])([0-9]{1,12}[²³](?:\s*[-−+×÷]\s*[0-9]{1,12}[²³])*)(?![.0-9⁰¹²³⁴⁵⁶⁷⁸⁹])",
            lambda m: "$" + m[0] + "$",
            text,
        )
    text = re.sub(r"[0-9]*[¼½¾⅐⅑⅒⅓⅔⅕⅖⅗⅘⅙⅚⅛⅜⅝⅞]", vulgar, text)
    for a, b, body, kind in reversed(fm.find_spans(text)):
        try:
            if not calculus and re.search("[′″']", body):
                flags.append("check-prime")
                continue
            parser = fm.Parser(fm.lex(body))
            tree = parser.parse()
            if parser.warnings:
                flags.append("syntax-review")
                continue
            value = say(tree)
        except (fm.FormulaError, RecursionError, ValueError, IndexError, KeyError, OverflowError):
            flags.append("unparsed-formula")
            continue
        text = text[:a] + value + text[b:]
    return text


def spoken_math(text, flags, calculus=False, algebra=False):
    # Parentheses in already verbalized two-operand calls. Don't infer
    # unspoken grouping from an ambiguous flat string.
    funcs = "|".join(FUNCTIONS)

    def call(m):
        f, x, op, y = m.groups()
        body = x + op + y + {"加": "的和", "减": "的差"}[op]
        return (
            body + "的" + FUNCTIONS[f]
            if f in FUNCTIONS
            else "函数" + f.upper() + "在" + body + "处的值"
        )

    text = re.sub(
        rf"(?<![a-zA-Z])({funcs}|[fghFGH])\s*括号\s*({SCALAR})\s*(加|减)\s*({SCALAR})\s*括号",
        call,
        text,
    )
    text = re.sub(rf"(?<![a-zA-Z])({funcs})(?![a-zA-Z])", lambda m: FUNCTIONS[m[1]], text)
    if calculus:
        text = re.sub(
            rf"(?<![a-zA-Z])([a-zA-Z])\s*(撇{{1,3}})\s*({SCALAR})(?![a-zA-Z]|\s*下标)",
            lambda m: m[1].upper() + "在" + m[3] + "处的" + num(str(len(m[2]))) + "阶导数",
            text,
        )
    text = re.sub(r"第\s*([0-9]{1,12})(?![0-9.])", lambda m: "第" + num(m[1]), text)
    if algebra and not re.search(
        r"测量|重力|质量|面积|拉力|温度|压强|电流|电压|阻力|长度|速度|浓度|单位", text
    ):
        text = re.sub(
            r"(?<![.0-9a-zA-Z])([0-9]{1,12})\s+([a-zA-Z])(?![a-zA-Z0-9])",
            lambda m: num(m[1]) + "乘以" + m[2].upper(),
            text,
        )
    text = re.sub(
        rf"((?:等于|加|减|乘以|除以|分之|下标|为底|负|正)\s*)({NUM})(?![.0-9])",
        lambda m: m[1] + num(m[2]),
        text,
    )
    if re.search(rf"{SCALAR}\s*[加减]\s*{SCALAR}\s*(?:除以|乘以)", text):
        flags.append("check-scope")
    return text
