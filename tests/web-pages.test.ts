import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';

/**
 * Thin guards for browser code that no unit test can execute without a DOM.
 * They encode the bugs we actually hit, so the fixes do not silently regress.
 */

const read = (file: string) => readFile(file, 'utf8');

for (const page of ['simple', 'exp']) {
  test(`${page}.js passes its abort signal into readSse`, async () => {
    const script = await read(`web/${page}.js`);
    // Без этого «Стоп» оставлял страницу навсегда в «Останавливаю…».
    assert.match(script, /await readSse\([\s\S]*?signal\);/);
    assert.match(script, /reader\.cancel\(\)/);
  });

  test(`${page}.js guards scrollIntoView (old browsers do not have it)`, async () => {
    const script = await read(`web/${page}.js`);
    assert.match(script, /typeof el\.scrollIntoView !== 'function'/);
  });
}

test('experiment page offers the live model list plus a manual name', async () => {
  const html = await read('web/exp.html');
  const script = await read('web/exp.js');
  assert.match(html, /id="modelList"/);
  assert.match(html, /id="modelCustom"/);
  assert.match(html, /id="modelAdd"/);
  assert.match(html, /models\.js/);
  // Порядок инициализации: список моделей рендерится до сетевого refresh,
  // иначе сохранённый выбор затирается пустым состоянием.
  const renderAt = script.indexOf('renderModels(state.models);');
  const refreshAt = script.indexOf('if (saved.key) refreshModels();');
  assert.ok(renderAt > 0 && refreshAt > renderAt, 'refreshModels должен идти после renderModels');
});

test('simple page can run any model name, not only the two baked ones', async () => {
  const html = await read('web/simple.html');
  const script = await read('web/simple.js');
  assert.match(html, /id="modelCustom"/);
  assert.match(html, /id="modelRefresh"/);
  assert.match(script, /currentModel\(\)/);
  assert.match(script, /model,\n/); // в теле /api/chat уходит выбранное имя, а не значение select
});

test('models.js exposes HarnessModels as a global for plain <script> pages', async () => {
  const script = await read('web/models.js');
  assert.match(script, /window\.HarnessModels = HarnessModels/);
});

test('server serves the shared model script', async () => {
  const app = await read('src/server/app.ts');
  assert.match(app, /'\/models\.js': 'models\.js'/);
});

test('experiment status is set before aborting, not after', async () => {
  const script = await read('web/exp.js');
  const stop = script.slice(script.indexOf('async function stop()'));
  const statusAt = stop.indexOf("setStatus('stop', 'Останавливаю…')");
  const abortAt = stop.indexOf('state.controller.abort()');
  assert.ok(statusAt > 0 && abortAt > statusAt, 'abort должен идти после статуса');
});

test('experiment explains a run that never called a tool, instead of blaming the mode', async () => {
  const script = await read('web/exp.js');
  // Ноль вызовов инструментов = модель не умеет tool calling через этот API.
  assert.match(script, /не умеет вызывать инструменты/);
  assert.match(script, /toolCalls === 0/);
});

test('experiment shows why a run ended and how many tools it called', async () => {
  const html = await read('web/exp.html');
  const script = await read('web/exp.js');
  assert.match(html, /Почему закончил/);
  assert.match(html, /Вызовов/);
  assert.match(script, /max_turns/);
  assert.match(script, /упёрлась в лимит/);
});

test('experiment warns before the run when the shell is cmd.exe', async () => {
  const html = await read('web/exp.html');
  const script = await read('web/exp.js');
  assert.match(html, /id="shellNote"/);
  assert.match(script, /kind === 'cmd'/);
  assert.match(script, /Git for Windows/);
});
