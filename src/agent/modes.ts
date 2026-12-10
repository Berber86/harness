/**
 * Two prompt/tool profiles, so the A/B in `ab/` can compare them with everything
 * else (loop, checkpoints, provider) held constant.
 *
 * `guided` is the product as shipped: the prescriptive prompt in the web app,
 * eight purpose-built tools and threshold compaction.
 * `freehand` follows arXiv:2612.02442 — a descriptive ~200-word prompt, one
 * `bash` tool, and a one-line meter after every turn instead of rules.
 */
import type { ModelConfig, ModelProvider, Tool, Usage } from '../types.js';
import { openaiCompatibleProvider } from '../providers/openai.js';
import { createBashTool, createDefaultTools } from '../tools/builtin.js';

export type AgentMode = 'guided' | 'freehand';

/** One model call, as the A/B pages count it. */
export interface TurnSample {
  call: number;
  contextTokens: number;
  inputTokens: number;
  outputTokens: number;
  toolCalls: string[];
}

export interface Meter {
  turn: number;
  /** Characters and estimated tokens of the context actually sent to the model. */
  contextChars: number;
  contextTokens: number;
  /** Cumulative usage reported by the provider (summed per call, as Freehand does). */
  inputTokens: number;
  outputTokens: number;
  costUsd?: number;
  elapsedMs: number;
}

export interface ModeProfile {
  systemPrompt: string;
  tools: Tool[];
  /** Context compaction: `guided` uses a threshold, `freehand` leaves it to the model. */
  context?: { maxTokens: number; keepRecent: number };
  /** One-line status appended after every turn. */
  meter(ctx: { turn: number; messagesChars: number; usage: Usage; elapsedMs: number }): string;
  /** Turn cap: the shipped app uses 20; Freehand gives the model a long leash. */
  maxTurns: number;
}

/**
 * Adapted from Freehand's `prompt.md` (MIT, microsoft/FreeHand). Kept at 202
 * words like the original; the transcript path is passed in because our loop
 * keeps history in memory rather than in an editable file (see README "A/B").
 */
export function freehandPrompt(transcriptPath: string): string {
  return `You are a coding agent. You run inside a minimal framework: one loop that sends this conversation to you, executes the tools you call, and appends their results. Nothing else is decided for you. How you approach the task, how you use your context, and so on are all yours to manage. We do not restrict how you complete the task; your goal is to complete it as efficiently and accurately as possible, giving it your best effort.

Tool: bash.

Your editable context is stored in ${transcriptPath}. The framework writes it after every turn. You can edit it to remove, shorten or reorganize anything; if the file changes, your version is what gets sent next. Good context management should reduce overhead and remove irrelevant information from the context so you can stay more focused and do better work.

After each turn the framework appends one line with the turn number, the current context size, tokens and cost so far, and elapsed time. When the task is done, reply without calling a tool: that reply ends the task, so say what was produced and where.`;
}

/**
 * The freehand tool keeps the article's single-tool shape, but says which shell
 * it actually drives: on Windows without Git Bash that is cmd.exe, and a model
 * that keeps writing bash into it fails every turn (this is what produced
 * 100 turns / 0.5% success in a real run on Windows).
 */
export function freehandBashDescription(shellNote: string): string {
  return (
    'Run a shell command in the workspace. Returns combined stdout+stderr and the exit code. ' +
    'The command must finish on its own: everything it started is killed when it returns (and the ' +
    'whole tree is killed after timeout_s seconds), so long-running background jobs are not supported ' +
    'and stdin is closed — commands that wait for input exit at once. ' +
    shellNote
  );
}

/** Kept for callers that do not have the shell note yet (macOS/Linux wording). */
export const FREEHAND_BASH_DESCRIPTION = freehandBashDescription(
  'Shell: bash -lc; Python is `python3`.',
);

export function createFreehandBashTool(shellNote?: string): Tool<{ command: string; timeout_s?: number }> {
  const bash = createBashTool({ allowUnsafe: true });
  return {
    name: 'bash',
    description: shellNote ? freehandBashDescription(shellNote) : FREEHAND_BASH_DESCRIPTION,
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'Shell command to run' },
        timeout_s: { type: 'integer', description: 'Seconds before the command is killed' },
      },
      required: ['command'],
    },
    execute(args, context) {
      // Our bash tool only takes string/number args, so `timeout_s` is mapped to its `timeout` (ms).
      const timeoutMs = typeof args.timeout_s === 'number' ? Math.round(args.timeout_s * 1000) : undefined;
      return bash.execute(
        { command: args.command, ...(timeoutMs !== undefined ? { timeout: timeoutMs } : {}) },
        context,
      );
    },
  };
}

/** `$ / 1e6` rates, the way `ab/config.example.json` writes them. */
export interface PricePerMillion {
  input?: number;
  output?: number;
}

export function estimateCost(usage: Usage, price?: PricePerMillion): number | undefined {
  if (!price || (price.input === undefined && price.output === undefined)) return undefined;
  const inUsd = ((usage.inputTokens ?? 0) * (price.input ?? 0)) / 1e6;
  const outUsd = ((usage.outputTokens ?? 0) * (price.output ?? 0)) / 1e6;
  return inUsd + outUsd;
}

export function formatMeter(turn: number, messagesChars: number, usage: Usage, elapsedMs: number, price?: PricePerMillion): string {
  // ~4 chars per token, the same estimate the loop's compaction uses.
  const tokens = Math.ceil(messagesChars / 4);
  const cost = estimateCost(usage, price);
  const costPart = cost === undefined ? '' : ` | $${cost.toFixed(4)}`;
  const minutes = (elapsedMs / 60_000).toFixed(1);
  return (
    `[harness] turn ${turn} | context ${tokens.toLocaleString('en-US')} tokens | ` +
    `total in ${(usage.inputTokens ?? 0).toLocaleString('en-US')} out ${(usage.outputTokens ?? 0).toLocaleString('en-US')}` +
    `${costPart} | ${minutes} min elapsed`
  );
}

export interface ModeProfileOptions {
  /** Shell note shown to the model (see `src/shell.ts`). */
  shellNote?: string;
  mode: AgentMode;
  /** Absolute path the prompt names as the editable transcript. */
  transcriptPath: string;
  /** Rates for the meter and the A/B report. Omit for no cost line. */
  price?: PricePerMillion;
}

export function createModeProfile(options: ModeProfileOptions): ModeProfile {
  const { mode, transcriptPath, price } = options;
  if (mode === 'freehand') {
    return {
      systemPrompt: freehandPrompt(transcriptPath),
      tools: [createFreehandBashTool(options.shellNote)],
      // No threshold compaction: the prompt says the model manages its own context.
      maxTurns: 100,
      meter: ({ turn, messagesChars, usage, elapsedMs }) =>
        formatMeter(turn, messagesChars, usage, elapsedMs, price),
    };
  }
  return {
    systemPrompt: '', // callers pass the product's own prompt
    tools: createDefaultTools(),
    context: { maxTokens: 32_000, keepRecent: 6 },
    maxTurns: 20,
    // Guided sessions get the meter too, so token/cost accounting is comparable on both sides.
    meter: ({ turn, messagesChars, usage, elapsedMs }) =>
      formatMeter(turn, messagesChars, usage, elapsedMs, price),
  };
}

/** Provider for the A/B runner: Hydra or any OpenAI-compatible endpoint. */
export function providerForModel(model: ModelConfig): ModelProvider {
  return openaiCompatibleProvider({ apiKey: model.apiKey, baseURL: model.baseURL });
}
