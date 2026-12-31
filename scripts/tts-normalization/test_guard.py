import string
import unittest

from tn_v14 import prepare
from tn_v14_guard import AmbiguousVariable, prepare_checked


class GuardTests(unittest.TestCase):
    def test_latin_pairs(self):
        for name in string.ascii_lowercase:
            with self.subTest(name=name), self.assertRaises(AmbiguousVariable):
                prepare_checked(f"比较 {name} 与 {name.upper()}。", domain="math")

    def test_products_and_commands(self):
        for source in ("$qQ$", r"$\frac{a}{A}$", "计算 k+2K。"):
            with self.subTest(source=source), self.assertRaises(AmbiguousVariable):
                prepare_checked(source, subject="代数")

    def test_single_case(self):
        for source in (r"求 $\ln N$。", "写出 ln(N)。", "求 $U+V$。"):
            self.assertEqual(prepare_checked(source, domain="math"), prepare(source, domain="math"))

    def test_explicit_reading_and_plain_text(self):
        source = "读出 [[$q-Q$ | 小写字母扣减去大写字母扣]]。"
        self.assertEqual(prepare_checked(source, domain="math"), prepare(source, domain="math"))
        self.assertEqual(prepare_checked("A a", domain="plain").text, "A a")
