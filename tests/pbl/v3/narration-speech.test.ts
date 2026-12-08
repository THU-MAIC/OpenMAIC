import { expect, it } from 'vitest';
import { splitNarrationText } from '@/lib/audio/tts-utils';
import { fileReferenceHref } from '@/lib/pbl/v3/file-reference';
import { renderedNarrationText } from '@/lib/pbl/v3/narration-speech';
import { narrationSteps, synthesisText } from '@/lib/pbl/v3/narration';

const reference = (path: string, line: number, end?: number, label?: string) =>
  `[${label ?? `${path}:${line}${end ? '–' + end : ''}`}](${fileReferenceHref(path, line, end)})`;

it('keeps a clickable source range while speaking its directory, name and lines', () => {
  const path = 'engine/chart.py';
  const markdown = `先看 ${reference(path, 8, 12)}，再看 ${reference(path, 19)}。`;
  const [step] = narrationSteps({
    id: 'explanation',
    speaker: 'discussion',
    parts: [{ kind: 'text', id: 'prose', text: markdown }],
  });
  expect(step).toMatchObject({ kind: 'say', markdown });
  expect(synthesisText(markdown, { files: [path] })).toBe(
    '先看 engine 目录下的 chart 点 py 第 8 到 12 行，再看 chart 点 py 第 19 行。',
  );
  expect(synthesisText(`再看 ${reference(path, 19)}。`, { files: [path] })).toBe(
    '再看 engine 目录下的 chart 点 py 第 19 行。',
  );
});

it('keeps same-named files distinct even when the visible link labels are basenames', () => {
  const files = ['engine/chart.py', 'preview/chart.py'];
  const source = `先打开 \`engine/chart.py\`，比较 ${reference(files[1], 7, undefined, 'chart.py:7')} 和 ${reference(files[0], 4)}。`;
  expect(synthesisText(source, { files: [files[0]] })).toBe(synthesisText(source, { files }));
  expect(synthesisText(source, { files })).toBe(
    '先打开 engine 目录下的 chart 点 py，比较 preview 目录下的 chart 点 py 第 7 行 和 engine 目录下的 chart 点 py 第 4 行。',
  );
  expect(synthesisText('请看 `engine/chart.py:11–14`。', { files })).toBe(
    '请看 engine 目录下的 chart 点 py 第 11 到 14 行。',
  );
});

it('retains all the words of similar identifiers, numbers and call arguments', () => {
  expect(
    synthesisText(
      '现在比较 `group_rows`、`group_rows_v2(records, limit)`，比例为 3.5%，阈值是 12！',
    ),
  ).toBe('现在比较 group rows、group rows v2(records, limit)，比例为 3.5%，阈值是 12！');
  expect(synthesisText('注意 `group_rows` 和 `groupRows` 的区别。')).toBe(
    '注意 group 下划线 rows 和 groupRows 的区别。',
  );
});

it('keeps literal spelling lessons, commands and code examples distinct from spoken names', () => {
  expect(synthesisText('拼写 `apply_rate` 时，中间的符号是 `_`。')).toBe(
    '拼写 apply 下划线 rate 时，中间的符号是 下划线。',
  );
  expect(synthesisText('请拼出 `__index__`。')).toBe('请拼出 下划线 下划线 index 下划线 下划线。');
  expect(synthesisText('在终端运行 `check_row`，然后看 `scan_row` 的结果。')).toBe(
    '在终端运行 check_row，然后看 scan row 的结果。',
  );
  const command = 'tool check_row --input samples/a.csv';
  const code = 'if row_count > 1:\n    run_check(row_count, "路径")';
  expect(synthesisText(`在终端运行 \`${command}\`。\n\n\`\`\`python\n${code}\n\`\`\``)).toBe(
    `在终端运行 ${command}。\n\n${code}`,
  );
});

it('reads descriptive link labels, table cells and diagram descriptions in authored order', () => {
  const markdown = [
    '读下面这张表。',
    '| 位置 | 内容 |\n| --- | --- |\n| [保存设置](#section) | `write_value` |',
    '点击 ' + reference('guide.md', 3, 4, '说明文档') + ' 查询。',
    '如果标签不匹配，就保留 ' + reference('guide.md', 3, 4, 'guide.md:40–43') + '。',
    '```mermaid\nflowchart TD\naccDescr: 温度升高。\nA --> B\n```',
  ].join('\n\n');
  expect(synthesisText(markdown)).toBe(
    '读下面这张表。\n\n位置, 内容\n保存设置, write value\n\n点击 说明文档 查询。\n\n如果标签不匹配，就保留 guide.md:40–43。\n\n温度升高。',
  );
});

it('uses the explanation language independently of interface labels and example code', () => {
  const files = ['config/spec.md'];
  expect(synthesisText('比较 `mark_ready` 和 `mark_dirty`。', { files, locale: 'en-US' })).toBe(
    '比较 mark ready 和 mark dirty。',
  );
  expect(synthesisText('请比较 `mark_ready` 和 `mark_dirty`。', { locale: 'ja-JP' })).toBe(
    '请比较 mark ready 和 mark dirty。',
  );
  for (const [locale, source] of [
    ['zh-CN', 'Check `config/spec.md` for the label `温度`.'],
    ['zh-CN', '手順は `config/spec.md` の通りです。'],
    ['ja-JP', '仕様一覧 `config/spec.md`'],
    ['zh-TW', '열기: `config/spec.md`'],
    ['zh-CN', '`tool_check --input config/spec.md`'],
  ]) {
    expect(synthesisText(source, { files, locale })).toBe(source.replaceAll('`', ''));
  }
});

it('leaves a usable file name and range in the chunk that resumes after a failure', () => {
  const path = 'docs/guide.md';
  const files = [path];
  const markdown = `先看 ${reference(path, 3)}。${'在画布上观察结果。'.repeat(15)}再看 ${reference(path, 8, 9)}。`;
  const chunks = splitNarrationText(synthesisText(markdown, { files }));
  expect(chunks.length).toBeGreaterThan(1);
  expect(chunks.at(-1)).toContain('guide 点 md 第 8 到 9 行');
});

it('speaks known workbench file links and references and retains other labels', () => {
  const files = ['lib/curve.py', 'guide/axis.md'];
  const markdown = [
    '先读 [lib/curve.py](lib/curve.py) 和 [**axis.md**][axis]。',
    '然后看 [curve.py:4–7][range] 和 [使用说明][axis]。',
    '其余标签照读：[unknown/path.py](unknown/path.py)、[`lib/curve.py`](https://example.org)、[other.py](lib/curve.py)。',
    '[axis]: guide/axis.md\n[range]: #pbl-file=lib%2Fcurve.py&line=4&end=7',
  ].join('\n\n');
  expect(synthesisText(markdown, { files })).toBe(
    '先读 lib 目录下的 curve 点 py 和 guide 目录下的 axis 点 md。\n\n然后看 curve 点 py 第 4 到 7 行 和 使用说明。\n\n其余标签照读：unknown/path.py、lib/curve.py、other.py。',
  );
});

it('includes linked identifiers in name comparisons without letting labels select the language', () => {
  expect(synthesisText('请比较 `parse_row` 和 [`parseRow`](#example)。')).toBe(
    '请比较 parse 下划线 row 和 parseRow。',
  );
  const source = 'Use `parse_row` with [这里的表格包含中文数据和中文标签](#table).';
  expect(synthesisText(source, { locale: 'zh-CN' })).toBe(
    'Use parse_row with 这里的表格包含中文数据和中文标签.',
  );
});

it('paces silent reading from the original rendered locations, identifiers, tables and diagrams', () => {
  const source = [
    '看 [引导](lib/guide.md) 和 ' + reference('lib/guide.md', 5, 7) + '。',
    '| 列 | 名称 |\n| --- | --- |\n| 1 | `read_value` |',
    '```mermaid\nflowchart TD\naccDescr: 展开。\nA --> B\n```',
  ].join('\n\n');
  expect(renderedNarrationText(source)).toBe(
    '看 引导 和 lib/guide.md:5–7。\n\n列, 名称\n1, read_value\n\n展开。',
  );
});

it('recognizes command introductions in the visible words across inline Markdown formatting', () => {
  for (const code of ['`sync_db`', '**`sync_db`**']) {
    expect(synthesisText(`在终端运行 ${code}。`)).toBe('在终端运行 sync_db。');
    expect(synthesisText(`再看函数 ${code}。`)).toBe('再看函数 sync db。');
  }
  const source = [
    '在**终端运行** `check_row`，再看 **`count_rows`**。',
    '请在 **终端** 中*运行* ***`check_all`***。',
    '参考[命令](#shell)：**`check_one`**。',
  ].join('\n\n');
  expect(synthesisText(source)).toBe(
    '在终端运行 check_row，再看 count rows。\n\n请在 终端 中运行 check_all。\n\n参考命令：check_one。',
  );
  expect(renderedNarrationText(source)).toContain('再看 count_rows');
  expect(
    narrationSteps({
      id: 'intro',
      speaker: 'planner',
      parts: [{ kind: 'text', id: 'words', text: source }],
    })[0],
  ).toMatchObject({ markdown: source });
});

it.each([
  ['请拼出 `sync_db`。', '请拼出 sync 下划线 db。'],
  ['逐字读出这个命令：`sync_db`。', '逐字读出这个命令：sync 下划线 db。'],
  ['请把函数名逐字念出来：**`sync_db`**。', '请把函数名逐字念出来：sync 下划线 db。'],
  ['`sync_db` 是由哪些字符组成的？', 'sync 下划线 db 是由哪些字符组成的？'],
  ['`sync_db` 中间的符号是什么？', 'sync 下划线 db 中间的符号是什么？'],
  ['`sync_db` 要怎麼拼寫？', 'sync 下划线 db 要怎麼拼寫？'],
])('preserves the separator when the learner needs the spelling: %s', (markdown, expected) => {
  expect(synthesisText(markdown)).toBe(expected);
  expect(renderedNarrationText(markdown)).toContain('sync_db');
});

it.each([
  ['请看 `load_rows`。然后拼写 `sync_db`。', '请看 load rows。然后拼写 sync 下划线 db。'],
  [
    '先拼出 `sync_db` 和 `load_rows`，再调用 `save_row`。',
    '先拼出 sync 下划线 db 和 load 下划线 rows，再调用 save row。',
  ],
  [
    '比較 `sync_db` 的作用和 `load_rows` 中的底線。',
    '比較 sync db 的作用和 load 下划线 rows 中的底線。',
  ],
  [
    '请不要逐字拼写 `sync_db`，照常调用 `load_rows`。',
    '请不要逐字拼写 sync db，照常调用 load rows。',
  ],
  [
    '先讲下划线。\n\n在终端运行 **`sync_db`**，再看函数 `load_rows`。',
    '先讲下划线。\n\n在终端运行 sync_db，再看函数 load rows。',
  ],
  ['Spell out `sync_db`.', 'Spell out sync_db.'],
  ['函数名是 `load_rows`，它返回行数。', '函数名是 load rows，它返回行数。'],
  ['名称 `sync_db` 中间写作 `_`。', '名称 sync db 中间写作 下划线。'],
])('limits spelling intent to its own name or explicit list: %s', (markdown, expected) => {
  expect(synthesisText(markdown)).toBe(expected);
});

it('retains each command in an explicit list until prose introduces another use', () => {
  const source = [
    '在终端运行 `sync_db` 和 **`run_tests`**，再看函数 `count_rows`。',
    '同时看看 `load_rows` 和 `save_rows`。输入命令：`check_row`、`run_check`。',
    '运行结束。**`next_row`** 返回结果。',
  ].join('\n\n');
  expect(synthesisText(source)).toBe(
    '在终端运行 sync_db 和 run_tests，再看函数 count rows。\n\n同时看看 load rows 和 save rows。输入命令：check_row、run_check。\n\n运行结束。next row 返回结果。',
  );
});

it('recognizes a direct run instruction without treating ordinary function usage as a command', () => {
  expect(synthesisText('运行 `sync_db`，再看函数 `count_rows` 的运行结果。')).toBe(
    '运行 sync_db，再看函数 count rows 的运行结果。',
  );
  expect(synthesisText('输入 `row_count`，然后调用 `count_rows`。')).toBe(
    '输入 row count，然后调用 count rows。',
  );
  expect(synthesisText('由 `each_row` 运行 `count_rows`。')).toBe('由 each row 运行 count rows。');
});

it('keeps a command introduction local to its sentence and Markdown block', () => {
  const source = [
    '上面是命令。',
    '`group_rows` 负责合并，`count_rows` 负责计数。',
    '命令\n\n`read_rows` 用于读取。',
    '输入命令：`check_row`。**`write_row`** 返回结果。',
    '| 命令 | 函数 |\n| --- | --- |\n| 命令 | `test_row` |',
  ].join('\n\n');
  expect(synthesisText(source)).toBe(
    '上面是命令。\n\ngroup rows 负责合并，count rows 负责计数。\n\n命令\n\nread rows 用于读取。\n\n输入命令：check_row。write row 返回结果。\n\n命令, 函数\n命令, test row',
  );
});
