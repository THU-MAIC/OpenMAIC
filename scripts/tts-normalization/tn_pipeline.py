# -*- coding: utf-8 -*-
"""
课程稿 → 朗读稿 的完整规范化流水线：拼音 → 公式 → 进制/数字

顺序的理由：
  1. 拼音最先：拼音语境里的单个字母（b、a）要先认成拼音，否则会被公式模块当变量；
  2. 公式其次：公式里的数字（2x、x²+1）要在公式结构里读，不能先被数字模块拆开；
     进制写法（1011B、0x1F）事先保护起来，不让公式模块误认；公式里的数字
     如果处在二进制等语境里，按该进制读并标记复核；
  3. 进制/数字最后：处理剩下的数字（进制数、等式校验、计数、小数等）。

用法
  from tn_pipeline import normalize_lesson
  for seg in normalize_lesson(["今天学习二进制数 1011。", "1011 等于十进制的 11。"], pinyin_format="marked"):
      print(seg["spoken"])
      for item in seg["items"]:            # 每个被处理的片段及其路径
          print(item)

  pinyin_format="marked"   带声调符号的拼音（bō），默认
  pinyin_format="hanzi"    同音汉字（给不支持带调拉丁拼音的引擎）
  pinyin_format="numeric"  备用：数字声调（bo1）
"""

from __future__ import annotations

from typing import Dict, List, Optional

import tn_base
import tn_formula
import tn_pinyin
from tn_base import digits_valid, int_to_zh, read_digits


def _make_num_hook_at(text: str, carry):
    def at(pos):
        scope = tn_base.scope_at(text, pos, carry)
        if not scope or scope == 10:
            return None

        def hook(s: str):
            if "." in s or len(s) < 2 or not digits_valid(s, scope):
                return None
            name = int_to_zh(scope)
            return read_digits(s), f"公式里的 {s} 处在{name}进制语境，按{name}进制逐位读，需确认"

        return hook

    return at


def normalize_lesson(
    segments: List[str],
    pinyin_format: str = "marked",
    scope_ttl: int = 3,
    pinyin_policy: str = "full",
    mode: Optional[str] = None,
) -> List[Dict]:
    # 1) 拼音（范围由课程学科决定，见 tn_pinyin.pinyin_policy）
    fmt = tn_pinyin.resolve_pinyin_format(pinyin_format, mode)
    py_results = tn_pinyin.normalize_lesson(
        segments, pinyin_format=fmt, scope_ttl=scope_ttl, policy=pinyin_policy
    )
    stage1 = [r.spoken for r in py_results]

    # 2) 公式（进制语境按原文计算）
    carries = tn_base.lesson_carry_scopes(stage1, scope_ttl)
    fm_results = []
    for text, carry in zip(stage1, carries):
        protected = tn_base.protected_spans(text, carry)
        fm_results.append(
            tn_formula.normalize_segment(
                text, protected=protected, num_hook_at=_make_num_hook_at(text, carry)
            )
        )
    stage2 = [r.spoken for r in fm_results]

    # 3) 进制 / 数字
    base_results = tn_base.normalize_lesson(stage2, scope_ttl=scope_ttl)

    out = []
    for src, py, fm, bs in zip(segments, py_results, fm_results, base_results):
        items = []
        for t in py.tokens:
            items.append(
                {
                    "module": "拼音",
                    "text": t.text,
                    "reading": t.reading,
                    "route": t.route,
                    "flag": t.flag,
                    "note": t.note,
                }
            )
        for s in fm.spans:
            items.append(
                {
                    "module": "公式",
                    "text": s.text,
                    "reading": s.reading,
                    "route": s.route,
                    "flag": s.flag,
                    "note": s.note,
                }
            )
        for t in bs.tokens:
            items.append(
                {
                    "module": "数字",
                    "text": t.text,
                    "reading": t.reading,
                    "route": t.route,
                    "flag": t.flag,
                    "note": t.note,
                }
            )
        flag = (
            "human"
            if any(i["flag"] == "human" for i in items)
            else "llm"
            if any(i["flag"] == "llm" for i in items)
            else None
        )
        out.append({"original": src, "spoken": bs.spoken, "items": items, "flag": flag})
    return out
