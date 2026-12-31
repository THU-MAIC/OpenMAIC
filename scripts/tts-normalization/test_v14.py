import unittest
import concurrent.futures
from tn_v14 import prepare, CARRIERS


class Normalization(unittest.TestCase):
    def test_dictionary(self):
        self.assertGreater(len(CARRIERS), 900)
        for key, char in CARRIERS.items():
            self.assertEqual(len(char), 1)
            self.assertNotEqual(key, char)

    def test_syllables(self):
        for tone in ("lǐ", "chē", "fēi", "tóng", "quán", "měi", "dà", "yù", "bīng", "huā"):
            x = prepare("读拼音 " + tone + "。")
            self.assertNotIn(tone, x.text)
            self.assertFalse(x.run_native_tn)

    def test_decomposed(self):
        self.assertEqual(prepare("声调 fe\u0304i。"), prepare("声调 fēi。"))

    def test_pinyin_boundaries(self):
        s = prepare("接着拼读 sh-ū-shū。")
        self.assertEqual(s.text.count("，"), 2)
        self.assertIn("no-carrier:ì", prepare("韵母 ì。").flags)
        self.assertEqual(prepare("A cat in an alley.", domain="pinyin").text, "A cat in an alley.")
        self.assertEqual(prepare("Café on the plaza.").text, "Café on the plaza.")

    def test_senses(self):
        for sentence, w in [
            ("An alloy contains lead.", "led"),
            ("We should wind these reels.", "wined"),
            ("Have you already read it?", "red"),
            ("I want to read this.", "reed"),
            ("The bass drum sounded deep.", "base"),
            ("The crew took a bow before us.", "bough"),
            ("They live abroad.", "liv"),
            ("We use both.", "yooz"),
            ("You can close both.", "cloze"),
            ("They will sow barley.", "sew"),
            ("A tear rolled along her cheek.", "teer"),
        ]:
            with self.subTest(sentence=sentence):
                self.assertIn(w, prepare(sentence).text)

    def test_abstain(self):
        for s in (
            "We saw the bass.",
            "The lead singer laughed.",
            "The wind shook the trees.",
            "A close relative visited.",
            "Lead us home.",
            "Turn to https://site.test/read.",
            "Readiness is important.",
            "The row of seats is empty.",
        ):
            self.assertEqual(prepare(s).text, s)
        self.assertIn("ambiguous:read", prepare("I will read what I read yesterday.").flags)

    def test_guards(self):
        for s in (
            "地址 http://test.org/3m",
            "代码 `v=77`。",
            "二进制数 1010。",
            "时间是 13:20。",
            "版本号 3.7.2。",
        ):
            self.assertEqual(prepare(s, domain="math").text, s)
        self.assertNotIn("乘以", prepare("质量为 6 g。", domain="algebra").text)
        self.assertNotIn("乘以", prepare("测得 3 N。", domain="physics").text)

    def test_structure(self):
        for s, expected in [
            (r"$\frac{u-v}{a+b}$", "的和分之"),
            (r"$\sqrt{u+v}$", "的和"),
            ("已知 ⅝。", "八分之五"),
            ("算出 7²−6²。", "七的平方减去六的平方"),
            ("令 4z=8。", "四乘以Z等于八"),
            ("考虑 (s+q)³。", "的和的立方"),
            ("这里是 ln(u+v)。", "的自然对数"),
            ("几何符号 α+γ。", "阿尔法加伽马"),
        ]:
            with self.subTest(s=s):
                self.assertIn(expected, prepare(s, domain="math").text)
        self.assertIn("二阶导数", prepare("计算 g''(u)。", domain="calculus").text)
        self.assertNotIn("阶导数", prepare("几何点 P′。", domain="math").text)
        self.assertIn("check-scope", prepare("计算三加四除以五。", domain="math").flags)

    def test_no_double_normalization(self):
        self.assertFalse(prepare("Speed is measured in feet per second.").run_native_tn)
        self.assertTrue(prepare("Read 12 chapters.").run_native_tn)
        self.assertTrue(prepare("单价为 3 元。").run_native_tn)

    def test_parallel(self):
        data = ["拼音 nǐ。", "公式 $a^3$。", "We can read today."] * 12
        with concurrent.futures.ThreadPoolExecutor(6) as pool:
            self.assertEqual(list(pool.map(prepare, data)), list(map(prepare, data)))
