"""High precision English heteronym cues for speech only. Leave ties unresolved."""

import re
from dataclasses import dataclass


@dataclass(frozen=True)
class Cue:
    carrier: str
    before: str = ""
    after: str = ""
    context: str = ""

    def fits(self, left, right):
        # An immediate dependency or a semantic cue inside the same short clause.
        return bool(
            (self.before and re.search(r"\b(?:" + self.before + r")$", left))
            or (self.after and re.match(r"(?:" + self.after + r")\b", right))
            or (self.context and re.search(r"\b(?:" + self.context + r")\b", left + " " + right))
        )


# Standard homophones where possible. Other carriers are experimental spellings.
# KEEP also records strong evidence for the unmodified reading and blocks conflicts.
KEEP = ""
MODAL = r"to|will|could|can|would|must|should|might|shall|please|let us|let's"
HAVE = r"have|has|had|having|was|were|been|already|just"
MATERIAL = r"metal|metals|toxic|poisoning|toxicity|alloy|atomic|element|ore|chemical|contamination|contaminated|mineral|smelting"
CUES = {
    "lead": (
        Cue(
            "led",
            after=r"pipes?|paint|batter(?:y|ies)|poisoning|ore|oxide|solder|dust|ions?|sheet|levels?|metal|ingots?|exposure|compounds?",
            context=MATERIAL,
        ),
        Cue(
            KEEP,
            MODAL,
            r"to|us|them|him|her|you|me|our|this|your|a|an|the|by|in|from|role|singer|author|actor|engineer|team|researcher",
        ),
    ),
    "read": (
        Cue("red", HAVE, context=r"yesterday|last (?:night|week|year|month)|ago|previously"),
        Cue("reed", MODAL, context=r"tomorrow|next (?:week|month|year)"),
    ),
    "wind": (
        Cue("wined", MODAL, r"up|down|around|back|the|a|your|it|through|into"),
        Cue(
            KEEP,
            after=r"speed|turbine[s]?|direction|blew|power|energy|farm|blows|chill",
            context=r"weather|breeze|storm|gusts?",
        ),
    ),
    "live": (
        Cue("liv", MODAL, r"in|on|near|with|abroad|together|alone|there|here|inside|for"),
        Cue(
            "lyve",
            after=r"music|audience|stream|concert|show|broadcast|performance|wire|coverage|animals?|cells?|events?",
        ),
    ),
    "tear": (
        Cue("tare", MODAL, r"up|down|off|apart|open|the|it|a|this"),
        Cue("teer", after=r"drops?|duct|ran|rolled|fell", context=r"cheeks?|eyes?|crying|wept"),
    ),
    "bow": (
        Cue("bough", MODAL, r"down|before|to|of (?:the |a )?(?:boat|ship)|deeply|politely"),
        Cue(KEEP, after=r"and arrow|tie|string", context=r"ribbon|arrow|violin|archer"),
    ),
    "bass": (
        Cue(
            "base",
            after=r"drum|clef|guitar|line|player|notes?|voice|singer|frequencies|strings?",
            context=r"music|choir|orchestra",
        ),
        Cue(KEEP, before=r"sea|striped|largemouth|smallmouth", context=r"fish|fishing|lake|caught"),
    ),
    "close": (
        Cue("cloze", MODAL, r"it|the|a|your|our|my|this|that|both|all|these|those"),
        Cue(
            KEEP,
            before=r"very|too|so|quite|stay|keep|come",
            after=r"to|by|friends?|relative|enough|attention",
        ),
    ),
    "use": (
        Cue("yooz", MODAL, r"it|a|an|this|these|that|those|the|both|your|our"),
        Cue(KEEP, before=r"in|of|its|everyday|common|proper|frequent", after=r"of"),
    ),
    "row": (
        Cue("rau", after=r"about|over|broke out", context=r"argument|quarrel|dispute"),
        Cue(KEEP, MODAL, r"of|boat|by|vector|number|index"),
    ),
    "wound": (
        Cue("wownd", before=r"tightly|loosely", after=r"up|down|around|it|the|a|through"),
        Cue(KEEP, after=r"care|healing|dressing|healed|infection", context=r"blood|injury|bandage"),
    ),
    "sow": (
        Cue("sew", MODAL, r"seeds?|the|wild|these|a|crops?|wheat"),
        Cue(KEEP, context=r"pigs?|piglets?|boar"),
    ),
    "minute": (
        Cue(
            "my noot",
            after=r"amounts?|differences?|details?|quantit(?:y|ies)|particles?|traces?|changes?|fractions?",
        ),
        Cue(KEEP, before=r"one|a|each|per|every|another", after=r"later|ago|hand"),
    ),
}
WORD = re.compile(r"(?<![\w'’-])([a-zA-Z]+)(?![\w'’-])")
PROTECT = re.compile(r"https?://\S+|\S+@\S+|`[^`]*`|\$[^$]*\$|/[^/\n]{1,35}/")


def disambiguate(text):
    flags = []
    blocked = [m.span() for m in PROTECT.finditer(text)]

    def replace(m):
        word = m[0].lower()
        if word not in CUES or m[0].isupper() or any(a <= m.start() < b for a, b in blocked):
            return m[0]
        left = re.split(r"[,;:.!?\n]", text[: m.start()])[-1].lower().strip()
        right = re.split(r"[,;:.!?\n]", text[m.end() :])[0].lower().strip()
        left = " ".join(left.split()[-7:])
        right = " ".join(right.split()[:7])
        choices = {c.carrier for c in CUES[word] if c.fits(left, right)}
        if len(choices) != 1:
            flags.append("ambiguous:" + word)
            return m[0]
        carrier = choices.pop()
        if not carrier:
            return m[0]
        return carrier.capitalize() if m[0][0].isupper() else carrier

    return WORD.sub(replace, text), tuple(flags)
