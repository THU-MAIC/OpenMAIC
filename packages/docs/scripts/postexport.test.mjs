import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { DEFAULT_LANGUAGE, DOCS_BASE_PATH, LANGUAGES } from '../lib/locales.mjs';

test('postexport writes redirects in a checkout path containing spaces', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'openmaic docs '));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const dir of ['scripts', 'lib', 'out']) {
    await mkdir(join(root, dir));
  }
  await copyFile(
    new URL('./postexport.mjs', import.meta.url),
    join(root, 'scripts', 'postexport.mjs'),
  );
  await copyFile(new URL('../lib/locales.mjs', import.meta.url), join(root, 'lib', 'locales.mjs'));

  const out = join(root, 'out');
  await writeFile(join(out, 'index.html'), 'default index');
  await writeFile(join(out, 'getting-started.html'), 'default guide');
  await writeFile(join(out, 'static.json'), '{}');
  for (const lang of LANGUAGES.filter((lang) => lang !== DEFAULT_LANGUAGE)) {
    await mkdir(join(out, lang));
    await writeFile(join(out, lang, 'getting-started.html'), 'localized guide');
  }

  execFileSync(process.execPath, [join(root, 'scripts', 'postexport.mjs')], { cwd: root });

  assert.equal(await readFile(join(out, 'index.html'), 'utf8'), 'default index');
  const redirect = (lang, file) => readFile(join(out, lang, file), 'utf8');
  assert.ok((await redirect(DEFAULT_LANGUAGE, 'index.html')).includes(`url=${DOCS_BASE_PATH}/"`));
  assert.ok(
    (await redirect(DEFAULT_LANGUAGE, 'getting-started.html')).includes(
      `url=${DOCS_BASE_PATH}/getting-started"`,
    ),
  );
  for (const lang of LANGUAGES.filter((lang) => lang !== DEFAULT_LANGUAGE)) {
    assert.ok(
      (await redirect(lang, 'index.html')).includes(
        `url=${DOCS_BASE_PATH}/${lang}/getting-started"`,
      ),
    );
  }
});
