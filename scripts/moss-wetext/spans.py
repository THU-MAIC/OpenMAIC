"""Select complete written spans before the MOSS narration frontend runs."""

import re
from collections.abc import Callable, Iterator
from itertools import chain

DELIMITER = re.compile(r"`+|\[\[|\]\]|\\[()[\]]|(?<!\\)\$\$?")
PAIRED = {"[[": "]]", r"\(": r"\)", r"\[": r"\]"}
DIGIT_LED = re.compile(r"[ \t]*\d")
PRICE_BREAK = re.compile(r"[$，。；！？、\n]")
NEXT_PRICE = re.compile(r"[\dA-Za-z\\]")
CURRENCY = {"￥": "元", "¥": "元", "$": "美元", "€": "欧元", "£": "英镑"}
# Consume the whole number, *then* validate grouping to avoid accepting only
# the first part of a malformed value.
NUMBER = r"[0-9]+(?:[,.]+[0-9]+)*"
VALID_NUMBER = re.compile(r"(?:[1-9][0-9]{0,2}(?:,[0-9]{3})+|0|[1-9][0-9]*)(?:\.[0-9]+)?")
TOKENS = re.compile(
    rf"(?P<money>(?<![\\$])[$￥¥€£](?P<amount>{NUMBER})(?P<suffix>美元|欧元|英镑|元)?)|"
    rf"(?P<unit>(?<![A-Za-z0-9_./+−-])(?<![0-9],)(?P<quantity>{NUMBER}) ?"
    r"(?:km/h|kg|cm|mm|km|mg|ml)(?![A-Za-z0-9_/·^²³]))|"
    r"(?P<time>(?<![0-9:：])(?:[01]?[0-9]|2[0-3])[:：][0-5][0-9](?![0-9:：]))",
)
CLAUSE = re.compile(r"[，。！？；,;!?\n]")
CLOCK_LEFT = re.compile(r"(?:时间|时刻)(?:为|是)?$|(?:上午|下午|晚上|中午|早上|凌晨|定于|将于|请在)$")
CLOCK_RIGHT = re.compile(r"^(?:准时|正式)?(?:开场|开会|开课|开讲|出发|抵达|举行|开播)")
EVENT_LEFT = re.compile(r"(?:会议|讲座|课程|活动|实验|演出|直播|考试|可以|于|在)$")
EVENT_BOUNDARY = re.compile(r"^(?:准时|正式)?(?:开始|结束)")
SCORE_LEFT = re.compile(
    r"(?:比分|配比|比例|比值|打成|战成|扳成|追至|领先|落后)"
    r"(?:已经|暂时|最终|变成|扩大到|缩小到|为|是|至|到)?$"
)
SCORE_RIGHT = re.compile(r"^(?:获胜|领先|落后|战胜|击败|扳平|平局|稀释|混合)")
RATIO_PREFIX = re.compile(r"(?:按照?|(?<![可所])以)$")


def protected_spans(text: str) -> Iterator[tuple[int, int]]:
    # Index the next matching delimiter in one backward pass. An unmatched
    # opener never causes the rest of the line to be searched again.
    delimiters = list(DELIMITER.finditer(text))
    following = {}
    spans = []
    for mark in reversed(delimiters):
        token = mark[0]
        closer = PAIRED.get(token, token)
        if closer != token or token.startswith(("$", "`")):
            close = following.get(closer)
            if close is not None and (token != "$" or is_math_dollar(text, mark.end(), close)):
                spans.append((mark.start(), close.end()))
        if token == "$$":
            following.pop("$", None)
        following[token] = mark

    end = 0
    for start, close in reversed(spans):
        if start >= end:
            yield start, close
            end = close


def is_math_dollar(text: str, start: int, close: re.Match) -> bool:
    end = close.start()
    if start == end or "\n" in text[start:end]:
        return False
    if DIGIT_LED.match(text, start, end):
        # A second price (as in "$5、$10") cannot close a math span.
        return not (PRICE_BREAK.search(text, start, end) or NEXT_PRICE.match(text, close.end()))
    return True


def is_clock(text: str, start: int, end: int) -> bool:
    left = CLAUSE.split(text[max(0, start - 24):start])[-1].rstrip()
    right = CLAUSE.split(text[end:end + 16])[0].lstrip()
    if SCORE_LEFT.search(left) or SCORE_RIGHT.search(right) or RATIO_PREFIX.search(left):
        return False
    if CLOCK_LEFT.search(left) or CLOCK_RIGHT.search(right):
        return True
    # Bare start/end verbs can describe the result of a match or a mixing step.
    # Require a scheduled event; a timetable entry can also start with the time.
    return bool(EVENT_BOUNDARY.search(right) and (not left or EVENT_LEFT.search(left)))


def normalize_spans(text: str, normalize: Callable[[str], str]) -> str:
    def replace(match: re.Match) -> str:
        raw = match[0]
        if match["time"] is not None:
            return normalize(raw.replace("：", ":")) if is_clock(text, *match.span()) else raw
        if match["unit"] is not None:
            if VALID_NUMBER.fullmatch(match["quantity"]):
                return normalize(raw.replace(",", ""))
            return raw

        amount = match["amount"]
        suffix = match["suffix"]
        if (
            not VALID_NUMBER.fullmatch(amount)
            or (suffix and suffix != CURRENCY[raw[0]])
            or re.match(r"[A-Za-z_$万亿]", text[match.end():match.end() + 1])
        ):
            return raw
        return normalize(raw[0] + amount.replace(",", ""))

    parts = []
    cursor = 0
    # The final empty span flushes any prose after the last piece of markup.
    for start, end in chain(protected_spans(text), [(len(text), len(text))]):
        for match in TOKENS.finditer(text, cursor, start):
            parts.extend((text[cursor:match.start()], replace(match)))
            cursor = match.end()
        parts.append(text[cursor:end])
        cursor = end
    return "".join(parts)
