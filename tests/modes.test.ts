import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  Agent,
  createFreehandBashTool,
  createModeProfile,
  estimateCost,
  formatMeter,
  freehandPrompt,
} from '../src/index.js';
import {
  modelPlatformNote,
  POSIX_NOTE,
  WINDOWS_BASH_NOTE,
  WINDOWS_CMD_NOTE,
} from '../src/runtime.js';
import { MemoryStore, ScriptedProvider } from './helpers.js';

/**
 * `ScriptedProvider` hands the live message array to each request, so a test that
 * inspects an earlier request would see later mutations. This keeps a deep copy.
 */
function recording(provider: ScriptedProvider): ScriptedProvider & { snapshots: Array<Array<{ role: string; content: string }>> } {
  const snapshots: Array<Array<{ role: string; content: string }>> = [];
  const wrapped = {
    name: provider.name,
    snapshots,
    async *chat(request: Parameters<ScriptedProvider['chat']>[0]) {
      snapshots.push(structuredClone(request.messages) as Array<{ role: string; content: string }>);
      yield* provider.chat(request);
    },
    get requests() {
      return provider.requests;
    },
  };
  return wrapped as ScriptedProvider & { snapshots: typeof snapshots };
}

const tool = (id: string, name: string, args: unknown): { type: 'tool_call'; index: number; id: string; name: string; argumentsDelta: string } => ({
  type: 'tool_call',
  index: 0,
  id,
  name,
  argumentsDelta: JSON.stringify(args),
});

test('freehand prompt stays near 200 words and names the transcript path', () => {
  const prompt = freehandPrompt('/tmp/ws/transcript.json');
  assert.match(prompt, /transcript\.json/);
  assert.match(prompt, /You are a coding agent/);
  assert.match(prompt, /Nothing else is decided for you/);
  const words = prompt.trim().split(/\s+/).length;
  assert.ok(words >= 180 && words <= 230, `expected ~200 words, got ${words}`);
});

test('freehand profile exposes one bash tool that accepts a model-set timeout', async () => {
  const profile = createModeProfile({ mode: 'freehand', transcriptPath: '/tmp/x/transcript.json' });
  assert.equal(profile.tools.length, 1);
  assert.equal(profile.tools[0]!.name, 'bash');
  assert.ok(profile.tools[0]!.parameters.properties?.timeout_s, 'timeout_s must be offered');
  const bash = createFreehandBashTool();
  const dir = await mkdtemp(path.join(tmpdir(), 'harness-bash-'));
  try {
    const output = await bash.execute(
      { command: 'printf ok', timeout_s: 5 },
      { cwd: dir, trackFile: () => undefined },
    );
    assert.match(String(output), /ok/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('guided profile keeps the shipped tool set and threshold compaction', () => {
  const profile = createModeProfile({ mode: 'guided', transcriptPath: '/tmp/x/transcript.json' });
  assert.equal(profile.tools.length, 8);
  assert.deepEqual(profile.context, { maxTokens: 32_000, keepRecent: 6 });
  assert.match(profile.meter({ turn: 1, messagesChars: 4, usage: {}, elapsedMs: 0 }), /\[harness\] turn 1/);
});

test('meter and cost helpers produce Freehand-shaped line and per-million pricing', () => {
  const line = formatMeter(3, 8_000, { inputTokens: 12_000, outputTokens: 300 }, 90_000, { input: 1, output: 3 });
  assert.equal(
    line,
    '[harness] turn 3 | context 2,000 tokens | total in 12,000 out 300 | $0.0129 | 1.5 min elapsed',
  );
  assert.equal(estimateCost({ inputTokens: 1_000_000, outputTokens: 0 }, { input: 2 }), 2);
  assert.equal(estimateCost({ inputTokens: 1 }, undefined), undefined);
});

test('the meter is appended after each turn and is what the next call sees', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'harness-meter-'));
  try {
    const provider = recording(new ScriptedProvider(
      [tool('c1', 'bash', { command: 'true' }), { type: 'done', stopReason: 'tool_use', usage: { inputTokens: 10, outputTokens: 2 } }],
      [{ type: 'text_delta', text: 'done' }, { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 20, outputTokens: 3 } }],
    ));
    const profile = createModeProfile({ mode: 'freehand', transcriptPath: path.join(dir, 'transcript.json') });
    const agent = new Agent({
      model: { provider: 'scripted', model: 'mock' },
      provider,
      store: new MemoryStore(),
      cwd: dir,
      systemPrompt: profile.systemPrompt,
      tools: profile.tools,
      loopDetection: { enabled: false },
      statusLine: ({ turn, messages, usage, elapsedMs }) =>
        profile.meter({ turn, messagesChars: messages.reduce((n, m) => n + m.content.length, 0), usage, elapsedMs }),
      transcriptFile: path.join(dir, 'transcript.json'),
    });
    const result = await agent.run('do it');
    assert.equal(result.turns, 2);
    const firstMessages = provider.snapshots[0]!;
    const secondMessages = provider.snapshots[1]!;
    assert.ok(!firstMessages.some((m) => m.content.startsWith('[harness] turn')), 'no meter before the first turn');
    assert.ok(secondMessages.some((m) => m.content.startsWith('[harness] turn 1')), 'meter follows turn 1');
    // The meter reaches the model but is dropped from the saved history: one per turn
    // would accumulate in sessions that outlive the run.
    assert.equal(result.messages.filter((m) => m.content.startsWith('[harness] turn')).length, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('the model can delete context by editing transcript.json, and orphaned tool calls are dropped', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'harness-transcript-'));
  const transcript = path.join(dir, 'transcript.json');
  try {
    const provider = recording(new ScriptedProvider(
      // Turn 1: a tool call, then the model rewrites the transcript from bash.
      [tool('c1', 'bash', { command: 'true' }), { type: 'done', stopReason: 'tool_use' }],
      // Turn 2: shrink context: keep only the user task, drop the tool exchange.
      [
        tool('c2', 'bash', {
          command: `python3 -c "import json;p='${transcript}';d=json.load(open(p));d['messages']=[d['messages'][0]];json.dump(d,open(p,'w'))"`,
        }),
        { type: 'done', stopReason: 'tool_use' },
      ],
      [{ type: 'text_delta', text: 'done' }, { type: 'done', stopReason: 'end_turn' }],
    ));
    const profile = createModeProfile({ mode: 'freehand', transcriptPath: transcript });
    const agent = new Agent({
      model: { provider: 'scripted', model: 'mock' },
      provider,
      store: new MemoryStore(),
      cwd: dir,
      systemPrompt: profile.systemPrompt,
      tools: profile.tools,
      loopDetection: { enabled: false },
      statusLine: () => '',
      transcriptFile: transcript,
    });
    const result = await agent.run(`do it; your context file is ${transcript}`);
    assert.equal(result.turns, 3);
    const third = provider.snapshots[2]!;
    const after = third.length;
    assert.ok(after <= 4, `expected a shortened context, got ${after} messages`);
    // The note reached the model on the next request, then left the history.
    assert.ok(provider.snapshots[2]!.some((m) => m.content.includes('context self-edit adopted')));
    const written = JSON.parse(await readFile(transcript, 'utf8')) as { messages: unknown[] };
    assert.ok(Array.isArray(written.messages));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a broken transcript edit is reported to the model and the previous context is kept', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'harness-transcript-bad-'));
  const transcript = path.join(dir, 'transcript.json');
  try {
    const provider = recording(new ScriptedProvider(
      [tool('c1', 'bash', { command: `printf 'not json' > ${transcript}` }), { type: 'done', stopReason: 'tool_use' }],
      [{ type: 'text_delta', text: 'ok' }, { type: 'done', stopReason: 'end_turn' }],
    ));
    const profile = createModeProfile({ mode: 'freehand', transcriptPath: transcript });
    const agent = new Agent({
      model: { provider: 'scripted', model: 'mock' },
      provider,
      store: new MemoryStore(),
      cwd: dir,
      systemPrompt: profile.systemPrompt,
      tools: profile.tools,
      loopDetection: { enabled: false },
      statusLine: () => '',
      transcriptFile: transcript,
    });
    const result = await agent.run(`do it; your context file is ${transcript}`);
    assert.ok(
      provider.snapshots[1]!.some((m) => m.content.includes('edit rejected')),
      'the model must be told its edit was rejected',
    );
    assert.equal(result.turns, 2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('the platform note matches the shell that actually runs the command', () => {
  // Тексты проверяем напрямую: на Linux ветка cmd.exe иначе недостижима.
  assert.match(WINDOWS_CMD_NOTE, /cmd\.exe/);
  assert.match(WINDOWS_CMD_NOTE, /find/, 'bare `find` in cmd.exe reads stdin — the model must be told');
  assert.match(WINDOWS_BASH_NOTE, /Git Bash/);
  assert.doesNotMatch(WINDOWS_BASH_NOTE, /cmd\.exe/, 'Git Bash must not be described as cmd.exe');
  assert.match(POSIX_NOTE, /Linux\/macOS/);
  // И то, что выбор идёт по реальному шеллу, а не по одной платформе.
  assert.equal(modelPlatformNote({ kind: 'bash', label: 'Git Bash' }), process.platform === 'win32' ? WINDOWS_BASH_NOTE : POSIX_NOTE);
});
