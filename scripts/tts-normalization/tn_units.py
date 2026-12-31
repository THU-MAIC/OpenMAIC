# -*- coding: utf-8 -*-
"""Compositional SI / scientific compound unit normalizer (runs BEFORE tn_formula).

Prevents compound physical/chemical units like `9.8 m/s^2`, `kg·m/s^2`, `J/(kg·K)`,
`mol/L`, `km/h`, `cm^-3`, `kW·h` from falling through to the algebraic formula parser
(which would misread `m/s^2` as the algebraic fraction `S 的平方分之 M`).

Design principles:
- Compositional grammar (prefix × base unit × exponent × multiply/divide), NOT a
  hardcoded per-case lookup table.
- Strict disambiguation guardrails so bare algebraic variables (e.g. `m/s` in a math
  equation without a numeric value or unit cue) are never corrupted.
"""

from __future__ import annotations

import re
from typing import List, Optional, Tuple

# Metric prefixes (longest match first where needed, single-letter carefully gated)
PREFIX_ZH = {
    "T": "太",
    "G": "吉",
    "M": "兆",
    "k": "千",
    "d": "分",
    "c": "厘",
    "m": "毫",
    "μ": "微",
    "µ": "微",
    "n": "纳",
    "p": "皮",
}
PREFIX_EN = {
    "T": "tera",
    "G": "giga",
    "M": "mega",
    "k": "kilo",
    "d": "deci",
    "c": "centi",
    "m": "milli",
    "μ": "micro",
    "µ": "micro",
    "n": "nano",
    "p": "pico",
}

# Base and derived SI / classroom scientific units
# (zh_name, en_singular, en_plural, allow_prefix, is_length)
UNIT_TABLE = {
    "m": ("米", "meter", "meters", True, True),
    "s": ("秒", "second", "seconds", True, False),
    "g": ("克", "gram", "grams", True, False),
    "L": ("升", "liter", "liters", True, False),
    "N": ("牛", "newton", "newtons", True, False),
    "J": ("焦耳", "joule", "joules", True, False),
    "W": ("瓦", "watt", "watts", True, False),
    "Pa": ("帕斯卡", "pascal", "pascals", True, False),
    "Hz": ("赫兹", "hertz", "hertz", True, False),
    "A": ("安培", "ampere", "amperes", True, False),
    "V": ("伏特", "volt", "volts", True, False),
    "Ω": ("欧姆", "ohm", "ohms", True, False),
    "mol": ("摩尔", "mole", "moles", True, False),
    "K": ("开尔文", "kelvin", "kelvin", False, False),
    "h": ("小时", "hour", "hours", False, False),
    "min": ("分钟", "minute", "minutes", False, False),
    "eV": ("电子伏特", "electronvolt", "electronvolts", True, False),
    "C": ("库仑", "coulomb", "coulombs", True, False),
    "F": ("法拉", "farad", "farads", True, False),
    "T": ("特斯拉", "tesla", "teslas", True, False),
    "bar": ("巴", "bar", "bars", True, False),
    "atm": ("标准大气压", "atmosphere", "atmospheres", False, False),
}

# Special idiomatic combinations when paired with product/time
SPECIAL_PAIR_ZH = {
    ("kW", "h"): "千瓦时",
    ("W", "h"): "瓦时",
    ("N", "m"): "牛米",
}
SPECIAL_PAIR_EN = {
    ("kW", "h"): ("kilowatt-hour", "kilowatt-hours"),
    ("W", "h"): ("watt-hour", "watt-hours"),
    ("N", "m"): ("newton-meter", "newton-meters"),
}

_SUP_MAP = str.maketrans("⁰¹²³⁴⁵⁶⁷⁸⁹⁻⁺", "0123456789-+")
_ZH_EXP = {2: "二次方", 3: "三次方", 4: "四次方"}
_ZH_AREA_VOL = {2: "平方", 3: "立方"}
_EN_AREA_VOL = {2: "square", 3: "cubic"}

# Build sorted atomic unit tokens: prefix+base or bare base (longest first)
_ATOM_INFO = {}
for base, info in UNIT_TABLE.items():
    _ATOM_INFO[base] = ("", base)
    if info[3]:
        for pfx in PREFIX_ZH:
            # Avoid ambiguous single-letter collisions like "mA" ok, "ms" ok, "kg" ok, "cm" ok,
            # skip "dA", "mN" etc.? Actually all SI prefix+base combinations are valid except
            # skip "min" collision ("m"+"in" not in table) and skip "PA"/"dT" noise if not standard
            if pfx == "d" and base not in ("m", "L", "B"):
                continue
            if pfx == "c" and base not in ("m", "L", "g"):
                continue
            token = pfx + base
            if token not in _ATOM_INFO:
                _ATOM_INFO[token] = (pfx, base)

_ATOM_TOKENS = sorted(_ATOM_INFO.keys(), key=len, reverse=True)
_ATOM_ALT = "|".join(re.escape(t) for t in _ATOM_TOKENS)

# Exponent grammar: ^2, ^-2, ^{-2}, ², ⁻², etc.
_EXP_PAT = r"(?:\^\{?[+\-−]?\d+\}?|[⁺⁻]?[⁰¹²³⁴⁵⁶⁷⁸⁹]+)"
_FACTOR_PAT = rf"(?:{_ATOM_ALT})(?:{_EXP_PAT})?"
_PROD_PAT = rf"{_FACTOR_PAT}(?:\s*[·⋅*]\s*{_FACTOR_PAT})*"
_GROUP_PAT = rf"(?:\(\s*{_PROD_PAT}\s*\)|{_PROD_PAT})"
# A compound unit must either have `/`, `·`/`⋅`/`*`, or an exponent (so bare `μm` or `m` is NOT touched unless compound/exponent)
_COMPOUND_UNIT_RE = re.compile(
    rf"(?<![A-Za-z0-9_\\])"
    rf"(?P<expr>{_PROD_PAT}(?:\s*/\s*{_GROUP_PAT})?)"
    rf"(?![A-Za-z0-9_])"
)

_NUM_BEFORE_RE = re.compile(r"(?:\d+(?:\.\d+)?|[零一二两三四五六七八九十百千万亿点]+)\s*$")
_UNIT_CUE_BEFORE_RE = re.compile(r"(?:单位(?:是|为|用)?|读作|unit(?:s)?\s+(?:is|are|of))\s*$", re.I)
_MATH_NEIGHBOR_BEFORE_RE = re.compile(r"(?:[+−\-×÷=<>≤≥(]|\\frac)\s*$")
_MATH_NEIGHBOR_AFTER_RE = re.compile(r"^\s*[+−\-×÷=<>≤≥)]")
_URL_RE = re.compile(r"https?://\S+")
_LATEX_SPAN_RE = re.compile(r"\$\$[\s\S]+?\$\$|\$[^$\n]+?\$")

# Single-letter bases that commonly appear as algebraic variables when bare without number
_AMBIGUOUS_SINGLE = set("msghAVNTKCFLW")


def _parse_exp(exp_str: str) -> int:
    s = exp_str.strip()
    if s.startswith("^"):
        s = s[1:].strip("{}")
    s = s.replace("−", "-").translate(_SUP_MAP)
    return int(s)


def _split_factors(prod: str) -> List[Tuple[str, int]]:
    prod = prod.strip()
    if prod.startswith("(") and prod.endswith(")"):
        prod = prod[1:-1].strip()
    parts = re.split(r"\s*[·⋅*]\s*", prod)
    out: List[Tuple[str, int]] = []
    for part in parts:
        m = re.fullmatch(rf"(?P<unit>{_ATOM_ALT})(?P<exp>{_EXP_PAT})?", part.strip())
        if not m:
            return []
        unit = m.group("unit")
        exp = _parse_exp(m.group("exp")) if m.group("exp") else 1
        out.append((unit, exp))
    return out


def _parse_unit_expr(
    expr: str,
) -> Optional[Tuple[List[Tuple[str, int]], List[Tuple[str, int]], bool, bool]]:
    """Return (numer_factors, denom_factors, has_slash, has_exp_or_dot) or None."""
    has_slash = "/" in expr
    if expr.count("/") > 1:
        return None
    if has_slash:
        left, right = expr.split("/", 1)
        num_raw = _split_factors(left)
        den_raw = _split_factors(right)
        if not num_raw or not den_raw:
            return None
    else:
        num_raw = _split_factors(expr)
        den_raw = []
        if not num_raw:
            return None

    has_dot = any(ch in expr for ch in "·⋅*")
    has_exp = any(e != 1 for _, e in num_raw + den_raw)
    if not (has_slash or has_dot or has_exp):
        # Single atomic unit without exponent or slash (e.g. "m", "μm", "kg", "Hz"):
        # leave to existing rules / protect bare single letters.
        return None

    # Move negative exponents in numerator to denominator (e.g. m·s^-2 -> m / s^2)
    numer: List[Tuple[str, int]] = []
    denom: List[Tuple[str, int]] = []
    for u, e in num_raw:
        if e < 0:
            denom.append((u, -e))
        else:
            numer.append((u, e))
    for u, e in den_raw:
        if e < 0:
            numer.append((u, -e))
        else:
            denom.append((u, e))
    return numer, denom, has_slash, (has_exp or has_dot)


def _is_safe_unit_match(
    text: str,
    start: int,
    end: int,
    expr: str,
    numer: List[Tuple[str, int]],
    denom: List[Tuple[str, int]],
) -> bool:
    before = text[:start]
    after = text[end:]
    has_num = bool(_NUM_BEFORE_RE.search(before))
    has_cue = bool(_UNIT_CUE_BEFORE_RE.search(before))

    if has_num or has_cue:
        return True

    # Never touch inside clear algebraic expressions like `a + m/s^2 = b` without a number
    if _MATH_NEIGHBOR_BEFORE_RE.search(before) or _MATH_NEIGHBOR_AFTER_RE.search(after):
        return False

    all_units = [u for u, _ in numer + denom]
    has_multi_char = any(len(u) >= 2 for u in all_units)
    if has_multi_char:
        # e.g. km/h, mol/L, kg/m^3, kW·h, cm^2, cm^-3, J/(kg·K), kg·m/s^2
        return True

    # All single-letter tokens (e.g. m/s^2, m/s, N·m):
    # Protect bare `m/s` or `A/V` without exponent/number (could be math variable division),
    # allow `m/s^2`, `m/s²`, `m·s^-2`, `N·m` where SI unit syntax is distinctive.
    if len(numer) == 1 and len(denom) == 1:
        (u1, e1), (u2, e2) = numer[0], denom[0]
        if (u1, u2) == ("m", "s") and e1 == 1 and e2 >= 2:
            return True
    if len(numer) == 2 and not denom:
        pair = (numer[0][0], numer[1][0])
        if pair in SPECIAL_PAIR_ZH and numer[0][1] == 1 and numer[1][1] == 1:
            return True
    return False


def _render_factor_zh(unit: str, exp: int, in_denom: bool = False) -> str:
    pfx, base = _ATOM_INFO[unit]
    base_zh, _, _, _, is_len = UNIT_TABLE[base]
    name = PREFIX_ZH.get(pfx, "") + base_zh
    if exp == 1:
        return name
    if is_len and exp in _ZH_AREA_VOL:
        return _ZH_AREA_VOL[exp] + name
    if exp in _ZH_EXP:
        return _ZH_EXP[exp] + name
    return f"{exp}次方{name}"


def _render_prod_zh(factors: List[Tuple[str, int]], in_denom: bool = False) -> str:
    if len(factors) == 2 and factors[0][1] == 1 and factors[1][1] == 1:
        sp = SPECIAL_PAIR_ZH.get((factors[0][0], factors[1][0]))
        if sp:
            return sp
    return "".join(_render_factor_zh(u, e, in_denom) for u, e in factors)


def render_unit_zh(numer: List[Tuple[str, int]], denom: List[Tuple[str, int]]) -> str:
    if numer and not denom:
        return _render_prod_zh(numer, False)
    if not numer and denom:
        return "每" + _render_prod_zh(denom, True)
    return _render_prod_zh(numer, False) + "每" + _render_prod_zh(denom, True)


def _render_factor_en(unit: str, exp: int, plural: bool) -> str:
    pfx, base = _ATOM_INFO[unit]
    _, sg, pl, _, is_len = UNIT_TABLE[base]
    word = PREFIX_EN.get(pfx, "") + (pl if plural else sg)
    if exp == 1:
        return word
    if is_len and exp in _EN_AREA_VOL:
        return f"{_EN_AREA_VOL[exp]} {word}"
    if exp == 2:
        return f"{word} squared"
    if exp == 3:
        return f"{word} cubed"
    return f"{word} to the power of {exp}"


def _render_prod_en(factors: List[Tuple[str, int]], plural: bool) -> str:
    if len(factors) == 2 and factors[0][1] == 1 and factors[1][1] == 1:
        sp = SPECIAL_PAIR_EN.get((factors[0][0], factors[1][0]))
        if sp:
            return sp[1] if plural else sp[0]
    out = []
    for idx, (u, e) in enumerate(factors):
        use_plural = plural and idx == len(factors) - 1
        out.append(_render_factor_en(u, e, use_plural))
    return " ".join(out)


def render_unit_en(
    numer: List[Tuple[str, int]], denom: List[Tuple[str, int]], plural: bool = True
) -> str:
    if numer and not denom:
        return _render_prod_en(numer, plural)
    if not numer and denom:
        return "per " + _render_prod_en(denom, False)
    return _render_prod_en(numer, plural) + " per " + _render_prod_en(denom, False)


def normalize_units(text: str, lang: str = "zh") -> str:
    """Expand safe compound/exponent SI units while protecting URLs and raw LaTeX."""
    if not any(ch in text for ch in "/·⋅*^²³⁴⁻"):
        return text

    blocked: List[Tuple[int, int]] = []
    for rx in (_URL_RE, _LATEX_SPAN_RE):
        for m in rx.finditer(text):
            blocked.append(m.span())

    def in_blocked(s: int, e: int) -> bool:
        return any(bs < e and s < be for bs, be in blocked)

    out, pos = [], 0
    for m in _COMPOUND_UNIT_RE.finditer(text):
        s, e = m.span()
        if in_blocked(s, e):
            continue
        expr = m.group("expr")
        parsed = _parse_unit_expr(expr)
        if not parsed:
            continue
        numer, denom, _, _ = parsed
        if not _is_safe_unit_match(text, s, e, expr, numer, denom):
            continue
        spoken = render_unit_zh(numer, denom) if lang == "zh" else render_unit_en(numer, denom)
        out.append(text[pos:s])
        out.append(spoken)
        pos = e
    out.append(text[pos:])
    return "".join(out)
