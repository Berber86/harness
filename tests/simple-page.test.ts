import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';

/**
 * A beginner page breaks silently: the browser logs a console error and the user
 * sees an empty form. These checks are cheap and catch the two realistic mistakes:
 * a missing script and an id the script needs but the HTML does not have.
 */
const pages = [
  { html: 'web/simple.html', script: 'web/simple.js' },
  { html: 'web/exp.html', script: 'web/exp.js' },
  { html: 'web/simple.html', script: 'web/models.js' },
  { html: 'web/exp.html', script: 'web/models.js' },
];

for (const page of pages) {
  test(`${page.html} loads its own script and every id the script uses exists`, async () => {
    const html = await readFile(page.html, 'utf8');
    const script = await readFile(page.script, 'utf8');

    const scriptName = page.script.replace(/^web\//, '');
    assert.ok(html.includes(`<script src="/${scriptName}"></script>`));

    const ids = [...script.matchAll(/\$\('([^']+)'\)/g)].map((m) => m[1]);
    const missing = [...new Set(ids)].filter((id) => !html.includes(`id="${id}"`));
    assert.deepEqual(missing, []);
  });
}

test('simple page links to the other two pages and starts on the cheap model', async () => {
  const html = await readFile('web/simple.html', 'utf8');
  assert.match(html, /href="\/exp"/);
  assert.match(html, /href="\/"/);
  assert.match(html, /id="model"[\s\S]*?hydra-gpt-mini[\s\S]*?gidra-code-auto/);
});

test('experiment page offers runs 1..3 and both modes', async () => {
  const html = await readFile('web/exp.html', 'utf8');
  for (const runs of [1, 2, 3]) assert.match(html, new RegExp(`data-runs="${runs}"`));
  const script = await readFile('web/exp.js', 'utf8');
  assert.match(script, /guided:/);
  assert.match(script, /freehand:/);
});
