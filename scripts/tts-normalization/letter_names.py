"""Letter names for MOSS narration in Chinese courses."""

import re


# American English letter names. Slashes mark IPA spans to the MOSS model.
LATIN_IPA = dict(
    zip(
        "abcdefghijklmnopqrstuvwxyz",
        (
            "eɪ",
            "biː",
            "siː",
            "diː",
            "iː",
            "ɛf",
            "dʒiː",
            "eɪtʃ",
            "aɪ",
            "dʒeɪ",
            "keɪ",
            "ɛl",
            "ɛm",
            "ɛn",
            "oʊ",
            "piː",
            "kjuː",
            "ɑːr",
            "ɛs",
            "tiː",
            "juː",
            "viː",
            "ˈdʌbəljuː",
            "ɛks",
            "waɪ",
            "ziː",
        ),
    )
)
LATIN_NAMES = {letter: letter.upper() for letter in LATIN_IPA}

# Symbol, LaTeX command, and spoken name used in Mandarin mathematics.
GREEK_ROWS = (
    ("α", "alpha", "阿尔法"),
    ("β", "beta", "贝塔"),
    ("γ", "gamma", "伽马"),
    ("δ", "delta", "德尔塔"),
    ("ε", "epsilon", "艾普西隆"),
    ("ζ", "zeta", "泽塔"),
    ("η", "eta", "伊塔"),
    ("θ", "theta", "西塔"),
    ("ι", "iota", "约塔"),
    ("κ", "kappa", "卡帕"),
    ("λ", "lambda", "兰姆达"),
    ("μ", "mu", "谬"),
    ("ν", "nu", "纽"),
    ("ξ", "xi", "克西"),
    ("ο", "omicron", "奥密克戎"),
    ("π", "pi", "派"),
    ("ρ", "rho", "柔"),
    ("σ", "sigma", "西格玛"),
    ("τ", "tau", "陶"),
    ("υ", "upsilon", "宇普西隆"),
    ("φ", "phi", "斐"),
    ("χ", "chi", "凯"),
    ("ψ", "psi", "普西"),
    ("ω", "omega", "欧米伽"),
)
GREEK_NAMES = {char: name for lower, _, name in GREEK_ROWS for char in (lower, lower.upper())}
GREEK_NAMES_EN = {char: en for lower, en, _ in GREEK_ROWS for char in (lower, lower.upper())}
GREEK_COMMANDS = {command: char for char, command, _ in GREEK_ROWS}
GREEK_COMMANDS.update({command.title(): char.upper() for char, command, _ in GREEK_ROWS})
VARIANTS = {
    "ϑ": "θ",
    "ϕ": "φ",
    "ϵ": "ε",
    "ϖ": "π",
    "ϱ": "ρ",
    "ϰ": "κ",
    "ς": "σ",
    "ϐ": "β",
    "µ": "μ",
}
GREEK_NAMES.update({variant: GREEK_NAMES[base] for variant, base in VARIANTS.items()})
GREEK_NAMES_EN.update({variant: GREEK_NAMES_EN[base] for variant, base in VARIANTS.items()})
GREEK_COMMANDS.update(
    {
        "vartheta": "ϑ",
        "varphi": "ϕ",
        "varepsilon": "ϵ",
        "varpi": "ϖ",
        "varrho": "ϱ",
        "varkappa": "ϰ",
        "varsigma": "ς",
    }
)
TEX_LETTER = re.compile(r"\\([A-Za-z]+)")

# The extended Latin and combining ranges protect pinyin, names with accents,
# and identifiers. Greek words in foreign prose are not lists of variables.
WORD = r"A-Za-z0-9_\u00c0-\u024f\u0300-\u036f"
LATIN = re.compile(rf"(?<![{WORD}’'])([A-Za-z])(?![{WORD}’'])")
GREEK = re.compile(r"(?<![\u0370-\u03ff])([" + "".join(GREEK_NAMES) + r"])(?![\u0370-\u03ff])")
PI = re.compile(rf"(?<![{WORD}])pi(?![{WORD}])")
PI_CONTEXT = re.compile(r"无理数|圆周率|希腊字母|角度|弧度")
ENGLISH_AFTER = re.compile(r"\s+[A-Za-z]{2,}\b")
PROTECTED = re.compile(
    r"https?://[A-Za-z0-9._~:/?#@!$&'()*+,;=%-]+"
    r"|[µμ](?:mol|Hz|m|s|g|L|l|F|A|V|W)(?![A-Za-z])"
    r"|(?<![A-Za-z0-9])/(?:[^/\n\u3400-\u9fff]*[\u0250-\u02ff\u0300-\u036f]"
    r"[^/\n\u3400-\u9fff]*)/"
    r"|(?<![A-Za-z0-9])/(?:" + "|".join(map(re.escape, LATIN_IPA.values())) + r")/(?![A-Za-z0-9])"
    r"|(?<![A-Za-z0-9])(?P<neutral>[aeiouü])5(?![A-Za-z0-9])"
)


def prepare_letters(text):
    """Hide existing IPA and links from the math parser, which uses / for division."""
    replacements = {}

    def mask(match):
        char = chr(0xF0000 + len(replacements))
        while char in text or char in replacements:
            char = chr(ord(char) + 1)
        replacements[char] = "A" if match[0] == "/eɪ/" else (match["neutral"] or match[0])
        return char

    masked = PROTECTED.sub(mask, text)
    masked = TEX_LETTER.sub(lambda m: GREEK_COMMANDS.get(m[1], m[0]), masked)
    return masked, str.maketrans(replacements)


def spoken_letters(text, source):
    def latin(match):
        raw = match[1]
        letter = raw.lower()
        # The English article in a mixed-language example, e.g. “a red apple”.
        if (
            letter == "a"
            and ENGLISH_AFTER.match(text, match.end())
            and not re.search(r"(?:字母|点|变量|常数|参数|坐标)\s*$", text[: match.start()])
        ):
            return raw
        return LATIN_NAMES[letter]

    def greek(match):
        ch = match[1]
        name = GREEK_NAMES[ch]
        if ch.isupper() and not re.search(r"大写\s*$", text[: match.start()]):
            return "大写" + name
        return name

    text = LATIN.sub(latin, text)
    text = GREEK.sub(greek, text)
    if PI_CONTEXT.search(source):
        text = PI.sub(GREEK_NAMES["π"], text)
    return text


_EN_GREEK_BLOCKED = re.compile(
    r"https?://\S+"
    r"|\$\$[\s\S]+?\$\$|\$[^$\n]+?\$"
    r"|[µμ](?:mol|Hz|m|s|g|L|l|F|A|V|W|Ω)(?![A-Za-z])"
)
_OHM_BEFORE = re.compile(r"(?:\d\s*|[kMGTmμµ])$")
_EN_CAPITAL_BEFORE = re.compile(r"(?:\b(?:capital|upper[\s-]?case)\s*)$", re.I)


def spoken_greek_en(text: str) -> str:
    """Expand isolated Greek symbols into English spoken names in pure-English text.

    Protects URLs, raw LaTeX spans, micro-prefixed SI units (e.g. `10 μm`), and
    resistance ohm notation (`10 Ω`, `kΩ`).
    """
    if not GREEK.search(text):
        return text

    blocked = [m.span() for m in _EN_GREEK_BLOCKED.finditer(text)]

    def in_blocked(s: int, e: int) -> bool:
        return any(bs < e and s < be for bs, be in blocked)

    def repl(match):
        s, e = match.span()
        if in_blocked(s, e):
            return match[0]
        ch = match[1]
        before = text[:s]
        after = text[e:]
        if ch == "Ω" and _OHM_BEFORE.search(before):
            return ch
        name = GREEK_NAMES_EN[ch]
        attached_left = bool(before and before[-1].isalnum())
        attached_right = bool(after and after[0].isalnum())
        if (
            ch.isupper()
            and not attached_left
            and not attached_right
            and not _EN_CAPITAL_BEFORE.search(before)
        ):
            name = "capital " + name
        if attached_left:
            name = " " + name
        if attached_right:
            name = name + " "
        return name

    return GREEK.sub(repl, text)
