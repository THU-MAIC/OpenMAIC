"""Run with python -m unittest discover -s scripts/moss-wetext."""

import csv
import unittest
from pathlib import Path

from tn.chinese.normalizer import Normalizer

from spans import normalize_spans


class NarrationTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.model = Normalizer(remove_interjections=False, remove_erhua=False,
                               remove_puncts=False, traditional_to_simple=False)

    def rows(self, name):
        with Path(__file__).with_name(name).open(encoding="utf-8") as stream:
            yield from csv.reader(stream, delimiter="\t")

    def test_edge_cases(self):
        for case, _, text, expected in self.rows("edge_cases.tsv"):
            with self.subTest(case=case):
                self.assertEqual(normalize_spans(text, self.model.normalize),
                                 text if expected == "=" else expected)

    def test_reading_cases(self):
        for case, _, _, text, expected in self.rows("reading_cases.tsv"):
            with self.subTest(case=case):
                result = normalize_spans(text, self.model.normalize)
                if expected == "=":
                    self.assertEqual(result, text)
                else:
                    self.assertTrue(any(all(part in result for part in option.split("&"))
                                        for option in expected.split("|")), result)

    def test_compound_and_malformed_quantities(self):
        for text in [
            "截面积为3cm²。", "记录1,20kg。", "密度2kg/m³。",
            "总价￥1,299万元。", "偏差-1,200kg。", "记录符号￥0012。",
        ]:
            with self.subTest(text=text):
                self.assertEqual(normalize_spans(text, self.model.normalize), text)
        self.assertEqual(normalize_spans("称量1,200kg。", self.model.normalize),
                         "称量一千二百千克。")

    def test_markup_boundaries(self):
        for text, expected in [
            ("``用 ` 记录 2kg``，再称2kg。", "``用 ` 记录 2kg``，再称<2kg>。"),
            ("```python\nmass = '2kg'\n```，再称2kg。", "```python\nmass = '2kg'\n```，再称<2kg>。"),
            (r"[[$2kg$ | 两千克]]，再看 \[3kg\] 和 \(4kg\)。",
             r"[[$2kg$ | 两千克]]，再看 \[3kg\] 和 \(4kg\)。"),
            ("`未闭合；称2kg，再看 $x+2kg$。", "`未闭合；称<2kg>，再看 $x+2kg$。"),
            (r"单价 \$5，公式 $x+\$5$，总价￥12。", r"单价 \$5，公式 $x+\$5$，总价<￥12>。"),
            ("$5、$10 和 $$x+2kg$$，再看 $5$。", "<$5>、<$10> 和 $$x+2kg$$，再看 $5$。"),
        ]:
            with self.subTest(text=text):
                self.assertEqual(normalize_spans(text, lambda raw: f"<{raw}>"), expected)
