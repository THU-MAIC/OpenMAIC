"""Optional pre-synthesis check for case-sensitive variable names."""

import re
import unicodedata

from tn_v14 import MATH, PIN, Prepared, prepare
from narration import unwrap_paired_formulas


class AmbiguousVariable(ValueError):
    """Request an explicit spoken version instead of merging variable names."""


_NAMES = re.compile(r"\\[A-Za-z]+|[A-Za-z]+")


def prepare_checked(text, previous=(), subject=None, *, domain="auto") -> Prepared:
    """For mathematics, reject colliding Latin letters before normalization.

    Check the spoken side of teacher-supplied formula pairs. Two-letter tokens
    may denote products, except the operator ln. Longer words and TeX commands
    are excluded. This is a local check, not a full symbol table.
    """
    if isinstance(text, str):
        source = unicodedata.normalize("NFC", unwrap_paired_formulas(text))
        math_auto = (
            domain == "auto"
            and not PIN.search(source)
            and MATH.search((subject or "") + " " + source)
        )
        if domain in {"algebra", "math", "calculus"} or math_auto:
            letters = set()
            for token in _NAMES.findall(source):
                if not token.startswith("\\") and len(token) <= 2 and token != "ln":
                    letters.update(token)
            conflicts = sorted(c for c in letters if c.islower() and c.upper() in letters)
            if conflicts:
                names = ", ".join(c + "/" + c.upper() for c in conflicts)
                raise AmbiguousVariable("请提供区分大小写的公式口播稿，涉及 " + names)
    return prepare(text, previous, subject, domain=domain)
