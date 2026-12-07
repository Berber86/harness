import { readFile, writeFile } from 'node:fs/promises';
import type { ContextOptions } from '../session/context.js';
import { compactIfNeeded } from '../session/context.js';
import { CheckpointTracker } from '../session/checkpoint.js';
import type { Session } from '../session/session.js';
import type {
  AgentEvent,
  AgentResult,
  Message,
  ModelConfig,
  ModelProvider,
  StopReason,
  Tool,
  ToolCall,
  ToolContext,
  ToolResult,
  Usage,
} from '../types.js';
import { newId, toError, validateArguments } from '../utils.js';

export type AuthorizeHandler = (call: ToolCall) => boolean | Promise<boolean>;

export interface LoopDetectionOptions {
  /** Disable automatic loop protection when set to false. Default: true. */
  enabled?: boolean;
  /** Stop if the same tool call signature repeats this many consecutive turns. Default: 3. */
  maxRepeatedCalls?: number;
  /** Stop if a failing tool call signature repeats this many consecutive turns. Default: 2. */
  maxRepeatedFailures?: number;
  /** Stop after this many consecutive turns where every tool call failed. Default: 3. */
  maxConsecutiveErrors?: number;
}

export interface AgentLoopOptions {
  session: Session;
  prompt: string;
  provider: ModelProvider;
  model: ModelConfig;
  tools: Tool[];
  cwd: string;
  /** Stable prefix system prompt kept immutable for KV/prompt caching. */
  systemPrompt?: string;
  /** Changing per-turn context (mode, active skill, rules, team roster) appended only when changed. */
  dynamicSystemPrompt?: string;
  maxTurns?: number;
  context?: ContextOptions;
  loopDetection?: LoopDetectionOptions;
  /**
   * Builds the one-line meter appended after every turn (Freehand's idea: the
   * model sees context size, tokens, cost and elapsed time but is told no rules).
   * Omit to append nothing.
   */
  statusLine?: (ctx: { turn: number; messages: Message[]; usage: Usage; elapsedMs: number }) => string;
  /**
   * A file the model may edit to remove or shorten context it has already seen.
   * After every turn the loop writes the transcript there; if the model changed
   * it, the edited version replaces the session before the next call, the way
   * Freehand's `transcript.json` works. Omit to disable context self-management.
   */
  transcriptFile?: string;
  signal?: AbortSignal;
  authorize?: AuthorizeHandler;
  /** Optional shared file-tracking hook (used by subagents so parent checkpoints capture their writes). */
  trackFile?: (filePath: string) => Promise<void> | void;
  /** Whether to finalize a checkpoint on this session at the end of the run. Default: true. */
  checkpoint?: boolean;
}

interface PendingCall {
  index: number;
  id?: string;
  name?: string;
  arguments: string;
}

function failedResult(call: ToolCall, content: string): ToolResult {
  return { toolCallId: call.id, name: call.name, content, isError: true };
}

function canonicalValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (value && typeof value === 'object') {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      sorted[key] = canonicalValue((value as Record<string, unknown>)[key]);
    }
    return sorted;
  }
  return value;
}

function callSignature(calls: ToolCall[], rawByCallId?: Map<string, string>): string {
  return JSON.stringify(
    calls.map((call) => {
      const raw = rawByCallId?.get(call.id);
      return raw !== undefined
        ? { name: call.name, invalidRawLength: raw.length, invalidRawTail: raw.slice(-80) }
        : { name: call.name, arguments: canonicalValue(call.arguments) };
    }),
  );
}

/**
 * Drops orphaned tool calls and tool results so an edited transcript stays a
 * request the provider accepts (a call without its result is a 400).
 */
function repairPairing(messages: Message[]): Message[] {
  const callIds = new Set<string>();
  for (const message of messages) for (const call of message.toolCalls ?? []) callIds.add(call.id);
  const resultIds = new Set<string>();
  for (const message of messages) for (const result of message.toolResults ?? []) resultIds.add(result.toolCallId);
  const out: Message[] = [];
  for (const message of messages) {
    const calls = (message.toolCalls ?? []).filter((call) => resultIds.has(call.id));
    const results = (message.toolResults ?? []).filter((result) => callIds.has(result.toolCallId));
    const next: Message = { ...message, ...(message.toolCalls ? { toolCalls: calls } : {}), ...(message.toolResults ? { toolResults: results } : {}) };
    const empty =
      (!next.content || !next.content.trim()) &&
      (next.toolCalls ? next.toolCalls.length === 0 : true) &&
      (next.toolResults ? next.toolResults.length === 0 : true) &&
      (message.toolCalls !== undefined || message.toolResults !== undefined);
    if (empty) continue;
    out.push(next);
  }
  return out;
}

/**
 * Low-level agent loop: one `AgentEvent` stream per user prompt.
 * UI/CLI layers can render these events however they like.
 */
export async function* runAgentLoop(options: AgentLoopOptions): AsyncGenerator<AgentEvent> {
  const {
    session,
    prompt,
    provider,
    model,
    tools,
    cwd,
    maxTurns = 20,
    context,
    loopDetection,
    statusLine,
    transcriptFile,
    signal,
    authorize,
  } = options;
  const loopEnabled = loopDetection?.enabled !== false;
  const maxRepeatedCalls = Math.max(2, loopDetection?.maxRepeatedCalls ?? 3);
  const maxRepeatedFailures = Math.max(2, loopDetection?.maxRepeatedFailures ?? 2);
  const maxConsecutiveErrors = Math.max(2, loopDetection?.maxConsecutiveErrors ?? 3);
  let previousSignature: string | null = null;
  let repeatedCount = 0;
  let previousTurnFailed = false;
  let consecutiveErrorTurns = 0;
  const tracker = options.checkpoint === false ? undefined : new CheckpointTracker(cwd, session);
  const trackFile = options.trackFile ?? ((filePath: string) => tracker?.track(filePath));
  const toolByName = new Map(tools.map((tool) => [tool.name, tool]));
  const toolDefinitions = tools.map(({ name, description, parameters }) => ({ name, description, parameters }));
  const usage: Usage = {};
  const systemPrompt = options.systemPrompt;

  const existingSystem = session.messages.find((message) => message.meta?.kind === 'system_prompt');
  if (systemPrompt) {
    if (!existingSystem) {
      session.addMessage({
        id: newId(),
        role: 'system',
        content: systemPrompt,
        createdAt: Date.now(),
        meta: { kind: 'system_prompt' },
      });
      await session.save();
    } else if (options.dynamicSystemPrompt === undefined && existingSystem.content !== systemPrompt) {
      // Legacy callers without dynamicSystemPrompt keep mutating system_prompt on explicit change.
      existingSystem.content = systemPrompt;
      await session.save();
    }
  }
  const dynamicPrompt = options.dynamicSystemPrompt?.trim();
  if (dynamicPrompt) {
    const lastUpdate = [...session.messages].reverse().find((m) => m.meta?.kind === 'system_update');
    if (lastUpdate?.content !== dynamicPrompt) {
      session.addMessage({
        id: newId(),
        role: 'system',
        content: dynamicPrompt,
        createdAt: Date.now(),
        meta: { kind: 'system_update' },
      });
      await session.save();
    }
  }
  session.addMessage({ id: newId(), role: 'user', content: prompt, createdAt: Date.now() });
  await session.save();
  yield { type: 'run_start', sessionId: session.id, prompt };

  const startedAt = Date.now();
  const messagesChars = () =>
    session.messages.reduce(
      (total, message) =>
        total +
        message.content.length +
        (message.toolCalls ? JSON.stringify(message.toolCalls).length : 0) +
        (message.toolResults ? JSON.stringify(message.toolResults).length : 0),
      0,
    );
  /** Appends the meter as a user turn the model sees next turn. */
  const appendMeter = (turn: number): void => {
    if (!statusLine) return;
    const line = statusLine({ turn, messages: session.messages, usage, elapsedMs: Date.now() - startedAt });
    if (line) {
      session.addMessage({
        id: newId(),
        role: 'user',
        content: line,
        createdAt: Date.now(),
        meta: { kind: 'status_line' },
      });
    }
  };

  let turns = 0;
  let lastText = '';
  let stopReason: StopReason = 'end_turn';
  let failed = false;
  let hasMoreTools = false;

  /** The transcript as the file shows it: without system prompts and the meter. */
  const transcriptSnapshot = (): string => {
    const body = session.messages
      .filter((m) => m.role !== 'system' && m.meta?.kind !== 'status_line')
      .map((m) => ({
        role: m.role,
        ...(m.content ? { content: m.content } : {}),
        ...(m.toolCalls ? { toolCalls: m.toolCalls } : {}),
        ...(m.toolResults ? { toolResults: m.toolResults } : {}),
      }));
    return JSON.stringify({ messages: body }, null, 2);
  };

  /** Writes the transcript for the model to edit. */
  const writeTranscript = async (): Promise<void> => {
    if (!transcriptFile) return;
    await writeFile(transcriptFile, transcriptSnapshot(), 'utf8');
  };

  /**
   * Adopts the model's edits to the transcript before the next request. The
   * system prompt and the meter stay out of the file, so an edit can only
   * remove or rewrite what the model itself already saw. A broken file is
   * reported to the model and the previous context is kept.
   */
  const adoptTranscriptEdits = async (ours: string): Promise<string | undefined> => {
    if (!transcriptFile) return undefined;
    let raw: string;
    try {
      raw = await readFile(transcriptFile, 'utf8');
    } catch {
      return undefined;
    }
    if (raw === ours) return undefined;
    let parsed: { messages?: unknown };
    try {
      parsed = JSON.parse(raw) as { messages?: unknown };
      if (!Array.isArray(parsed.messages)) throw new Error('"messages" must be an array');
    } catch (error) {
      await writeFile(transcriptFile, ours, 'utf8');
      return `[harness] transcript.json edit rejected (${toError(error).message}); the previous transcript was kept`;
    }
    const adopted: Message[] = [];
    for (const entry of parsed.messages) {
      if (!entry || typeof entry !== 'object') continue;
      const e = entry as Partial<Message>;
      if (e.role !== 'user' && e.role !== 'assistant' && e.role !== 'tool') continue;
      adopted.push({
        id: newId(),
        role: e.role,
        content: typeof e.content === 'string' ? e.content : '',
        ...(Array.isArray(e.toolCalls) ? { toolCalls: e.toolCalls } : {}),
        ...(Array.isArray(e.toolResults) ? { toolResults: e.toolResults } : {}),
        createdAt: Date.now(),
      });
    }
    const repaired = repairPairing(adopted);
    if (!repaired.length) {
      await writeFile(transcriptFile, ours, 'utf8');
      return '[harness] transcript.json edit left no messages; the previous transcript was kept';
    }
    const system = session.messages.filter((m) => m.role === 'system');
    const before = session.messages.length;
    session.setMessages([...system, ...repaired]);
    await session.save();
    // Canonical form on disk, so a later write does not revert the edit.
    await writeFile(transcriptFile, transcriptSnapshot(), 'utf8');
    return `[harness] context self-edit adopted: ${before} -> ${system.length + repaired.length} messages`;
  };

  for (let turn = 0; turn < maxTurns; turn++) {
    if (signal?.aborted) {
      stopReason = 'error';
      failed = true;
      yield { type: 'error', error: new Error('Run aborted') };
      break;
    }
    turns = turn + 1;

    // Context self-management (Freehand's transcript.json): the file was written
    // at the end of the last turn, so anything different in it now is the model's
    // edit. Adopt it before this request.
    try {
      const ours = transcriptSnapshot();
      const note = await adoptTranscriptEdits(ours);
      if (note) {
        session.addMessage({ id: newId(), role: 'user', content: note, createdAt: Date.now(), meta: { kind: 'status_line' } });
      }
    } catch (error) {
      session.addMessage({
        id: newId(),
        role: 'user',
        content: `[harness] transcript file error: ${toError(error).message}`,
        createdAt: Date.now(),
        meta: { kind: 'status_line' },
      });
    }

    try {
      const compaction = await compactIfNeeded(session, provider, model, context);
      if (compaction) {
        yield {
          type: 'compacted',
          summary: compaction.summary,
          removedMessages: compaction.removedMessages,
        };
      }
    } catch (error) {
      failed = true;
      stopReason = 'error';
      yield { type: 'error', error: toError(error) };
      break;
    }

    const messageId = newId();
    const pending = new Map<number, PendingCall>();
    let text = '';
    let streamError: Error | undefined;
    let streamStop: StopReason = 'end_turn';

    try {
      for await (const event of provider.chat({ model, messages: session.messages, tools: toolDefinitions, signal })) {
        switch (event.type) {
          case 'text_delta':
            text += event.text;
            yield { type: 'text_delta', text: event.text, messageId };
            break;
          case 'tool_call': {
            let call = pending.get(event.index);
            if (!call) {
              call = { index: event.index, arguments: '' };
              pending.set(event.index, call);
            }
            if (event.id) call.id = event.id;
            if (event.name) call.name = event.name;
            if (event.argumentsDelta) call.arguments += event.argumentsDelta;
            break;
          }
          case 'done':
            streamStop = event.stopReason;
            if (event.usage?.inputTokens !== undefined) {
              usage.inputTokens = (usage.inputTokens ?? 0) + event.usage.inputTokens;
            }
            if (event.usage?.outputTokens !== undefined) {
              usage.outputTokens = (usage.outputTokens ?? 0) + event.usage.outputTokens;
            }
            break;
          case 'error':
            streamError = event.error;
            break;
        }
      }
    } catch (error) {
      streamError = toError(error);
    }

    if (streamError) {
      failed = true;
      stopReason = 'error';
      yield { type: 'error', error: streamError };
    } else {
      stopReason = streamStop;
    }
    lastText = text;

    const invalidArguments = new Map<string, string>();
    const rawInvalidArgs = new Map<string, string>();
    const calls: ToolCall[] = [...pending.values()]
      .sort((a, b) => a.index - b.index)
      .map((entry) => {
        const id = entry.id ?? `tool-${newId()}`;
        let args: Record<string, unknown> = {};
        try {
          const parsed: unknown = entry.arguments ? JSON.parse(entry.arguments) : {};
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            throw new Error('tool arguments must be a JSON object');
          }
          args = parsed as Record<string, unknown>;
        } catch (error) {
          invalidArguments.set(id, toError(error).message);
          rawInvalidArgs.set(id, entry.arguments);
        }
        return { id, name: entry.name ?? 'unknown', arguments: args };
      });

    const assistantMessage: Message = {
      id: messageId,
      role: 'assistant',
      content: text,
      ...(calls.length ? { toolCalls: calls } : {}),
      createdAt: Date.now(),
      meta: { stopReason },
    };
    session.addMessage(assistantMessage);
    await session.save();
    yield { type: 'message', message: assistantMessage };

    hasMoreTools = calls.length > 0 && !failed;
    if (!hasMoreTools) break;

    const signature = callSignature(calls, rawInvalidArgs);
    repeatedCount = signature === previousSignature ? repeatedCount + 1 : 1;
    previousSignature = signature;

    let loopReason: string | undefined;
    if (loopEnabled) {
      if (previousTurnFailed && repeatedCount >= maxRepeatedFailures) {
        loopReason = `Repeated failing tool call (${calls.map((c) => c.name).join(', ')}) ${repeatedCount} times in a row`;
      } else if (repeatedCount >= maxRepeatedCalls) {
        loopReason = `Repeated identical tool call (${calls.map((c) => c.name).join(', ')}) ${repeatedCount} times in a row`;
      }
    }
    if (loopReason) {
      for (const call of calls) {
        const skipped = failedResult(call, `Stopped by loop protection: ${loopReason}`);
        const toolMessage: Message = {
          id: newId(),
          role: 'tool',
          content: skipped.content,
          toolResults: [skipped],
          createdAt: Date.now(),
        };
        session.addMessage(toolMessage);
        await session.save();
        yield { type: 'message', message: toolMessage };
      }
      stopReason = 'loop_detected';
      hasMoreTools = false;
      yield { type: 'loop_detected', reason: loopReason };
      break;
    }

    let turnAllErrors = true;
    for (const call of calls) {
      yield { type: 'tool_start', call };
      let result: ToolResult;
      const tool = toolByName.get(call.name);
      const parseError = invalidArguments.get(call.id);
      try {
        if (parseError) {
          const truncatedHint =
            streamStop === 'max_tokens' || streamStop === 'length'
              ? ' Ответ модели обрезался по лимиту длины (max_tokens), поэтому JSON не закрылся. Не отправляй большой файл целиком в одном write: сначала запиши короткий каркас через write (до ~150 строк), а остальные блоки добавляй через edit, или разбей код на отдельные файлы.'
              : '';
          result = failedResult(call, `Invalid tool arguments: ${parseError}.${truncatedHint}`);
        } else if (!tool) {
          result = failedResult(call, `Unknown tool: ${call.name}`);
        } else if (authorize && !(await authorize(call))) {
          result = failedResult(call, `Tool ${call.name} was rejected by policy`);
        } else {
          const validationErrors = validateArguments(tool.parameters, call.arguments);
          if (validationErrors.length) {
            result = failedResult(call, `Invalid arguments: ${validationErrors.join('; ')}`);
          } else {
            const context: ToolContext = {
              cwd,
              signal,
              trackFile,
            };
            const output = await tool.execute(call.arguments as Record<string, never>, context);
            result =
              typeof output === 'string'
                ? { toolCallId: call.id, name: call.name, content: output }
                : {
                    toolCallId: call.id,
                    name: call.name,
                    content: output.content,
                    ...(output.isError ? { isError: true } : {}),
                  };
          }
        }
      } catch (error) {
        result = failedResult(call, `Tool ${call.name} failed: ${toError(error).message}`);
      }
      if (!result.isError) turnAllErrors = false;

      const toolMessage: Message = {
        id: newId(),
        role: 'tool',
        content: result.content,
        toolResults: [result],
        createdAt: Date.now(),
      };
      session.addMessage(toolMessage);
      await session.save();
      yield { type: 'tool_end', result };
      yield { type: 'message', message: toolMessage };
    }

    // The model may have edited the transcript from one of these tools: adopt that
    // before the canonical write, or the write would silently revert it.
    try {
      const note = await adoptTranscriptEdits(transcriptSnapshot());
      if (note) {
        session.addMessage({ id: newId(), role: 'user', content: note, createdAt: Date.now(), meta: { kind: 'status_line' } });
      }
    } catch (error) {
      session.addMessage({
        id: newId(),
        role: 'user',
        content: `[harness] transcript file error: ${toError(error).message}`,
        createdAt: Date.now(),
        meta: { kind: 'status_line' },
      });
    }
    await writeTranscript();

    appendMeter(turns);
    await session.save();

    previousTurnFailed = turnAllErrors;
    consecutiveErrorTurns = turnAllErrors ? consecutiveErrorTurns + 1 : 0;
    if (loopEnabled && consecutiveErrorTurns >= maxConsecutiveErrors) {
      loopReason = `Tools failed ${consecutiveErrorTurns} turns in a row`;
      stopReason = 'loop_detected';
      hasMoreTools = false;
      yield { type: 'loop_detected', reason: loopReason };
      break;
    }
  }

  if (hasMoreTools && turns >= maxTurns) stopReason = 'max_turns';
  // The meter is for the model's next turn, not permanent history: one per turn
  // would pile up in sessions that outlive the run.
  const historyWithoutMeter = session.messages.filter(
    (m) => m.meta?.kind !== 'status_line' && !String(m.content).startsWith('[harness] context self-edit adopted'),
  );
  if (historyWithoutMeter.length !== session.messages.length) {
    session.setMessages(historyWithoutMeter);
    await session.save();
  }
  let checkpointId: string | undefined;
  if (tracker) {
    const checkpoint = await tracker.finalize(session, prompt.slice(0, 120));
    checkpointId = checkpoint.id;
    yield { type: 'checkpoint', checkpointId };
  }
  yield {
    type: 'done',
    result: {
      sessionId: session.id,
      text: lastText,
      messages: session.messages,
      turns,
      usage,
      stopReason,
      ...(checkpointId ? { checkpointId } : {}),
    },
  };
}
