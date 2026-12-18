import { validateEnvelope } from './tool-bridge-provider.js';
import type { ChildProcess } from 'node:child_process';
import { createInterface } from 'node:readline';
import type { ExecuteOptions, ExecuteResult, ProviderEvent } from '@star-cliproxy/shared';
import { gracefulKill } from './base-provider.js';
import { ClaudeStreamParser } from '../utils/stream-transformer.js';
import { wantsSchemaEnforcement } from './structured-output.js';

const failures = {
  unsupported_model: [400, 'invalid_request_error'],
  authentication_failed: [401, 'authentication_error'],
  permission_denied: [403, 'permission_error'],
  rate_limited: [429, 'rate_limit_error'],
  overloaded: [529, 'overloaded_error'],
  unavailable: [503, 'api_error'],
  spawn_failed: [502, 'api_error'],
  cli_error: [502, 'api_error'],
  exit_failure: [502, 'api_error'],
  interrupted: [502, 'api_error'],
  invalid_client_tool: [502, 'api_error'],
  invalid_output: [502, 'api_error'],
  missing_structured_output: [502, 'api_error'],
  empty_response: [502, 'api_error'],
  response_limit: [502, 'api_error'],
  timeout: [504, 'timeout_error'],
  cancelled: [499, 'api_error'],
} as const;

export class ClaudeFailure extends Error {
  constructor(readonly category: keyof typeof failures, readonly exitCode?: number, detail?: string) {
    super(`Claude CLI: ${category}${exitCode == null ? '' : ' (exit ' + exitCode + ')'}${detail ? ' · ' + detail : ''}`);
  }
  get status() { return failures[this.category][0]; }
  get type() { return failures[this.category][1]; }
}

// No free-form CLI output crosses the provider boundary, including stderr.
function classify(data: Record<string, unknown>): keyof typeof failures {
  const err = data.error;
  const code = typeof err === 'object' && err
    ? (err as Record<string, unknown>).type ?? (err as Record<string, unknown>).code
    : err ?? data.code ?? data.subtype;
  switch (code) {
    case 'model_not_found': case 'unsupported_model': case 'invalid_model': return 'unsupported_model';
    case 'authentication_error': case 'authentication_failed': case 'not_logged_in': return 'authentication_failed';
    case 'permission_error': case 'permission_denied': return 'permission_denied';
    case 'rate_limit': case 'rate_limit_error': return 'rate_limited';
    case 'overloaded_error': return 'overloaded';
    case 'server_error': case 'api_error': return 'unavailable';
    default: return 'cli_error';
  }
}

function isFailure(data: Record<string, unknown>) {
  return data.type === 'error' || data.is_error || data.error || data.stop_reason === 'error'
    || (Array.isArray(data.errors) && data.errors.length > 0)
    || ((data.type === 'result' || !data.type) && data.subtype != null && data.subtype !== 'success');
}

const noText = new Set(['max_tokens', 'stop_sequence', 'pause_turn', 'refusal', 'model_context_window_exceeded']);
const parser = new ClaudeStreamParser();

function parseLine(line: string): Record<string, unknown> {
  try {
    const value = JSON.parse(line);
    if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  } catch { /* discard invalid CLI output */ }
  throw new ClaudeFailure('invalid_output');
}

function blocks(content: unknown): ProviderEvent[] {
  if (!Array.isArray(content)) return [];
  return parser.parseEvents(JSON.stringify({ type: 'assistant', message: { content } }))
    .filter(event => {
      if (event.type === 'text_delta') return typeof event.text === 'string' && !!event.text;
      if (event.type !== 'tool_use' || !event.toolCallId || !event.toolName) return false;
      parseLine(event.input);
      return true;
    });
}

// Consume both CLI formats. A result is provisional until stdout closes AND
// the process exits cleanly. In particular, EOF alone never means end_turn.
export async function* runClaude(
  spawn: () => ChildProcess, input: string, options: ExecuteOptions, timeoutMs: number,
  verifyModel = false,
): AsyncGenerator<ProviderEvent> {
  if (options.signal?.aborted) throw new ClaudeFailure('cancelled');
  let child: ChildProcess;
  try { child = spawn(); } catch { throw new ClaudeFailure('spawn_failed'); }
  let failure: ClaudeFailure['category'] | undefined;
  let closed = false;
  const exit = new Promise<number | null>(resolve => {
    child.once('error', () => { failure = 'spawn_failed'; });
    child.once('close', code => { closed = true; resolve(code); });
  });
  let lines: ReturnType<typeof createInterface> | undefined;
  const stop = () => {
    if (!closed) gracefulKill(child);
    lines?.close();
    child.stdout?.destroy();
  };
  const abort = () => { failure = 'cancelled'; stop(); };
  options.signal?.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(() => { failure = 'timeout'; stop(); }, timeoutMs);
  try {
    child.stderr?.resume();
    child.stdin?.on?.('error', () => { failure ??= 'interrupted'; });
    child.stdin?.end(input);
    let result: Record<string, unknown> | undefined;
    let hasText = false;
    let matchedModel = false;
    let tools = 0;
    let proposedCall = false;
    let output = '';
    const accept = (event: ProviderEvent) => {
      if (event.type === 'text_delta' && event.text.trim()) hasText = true;
      if (event.type === 'tool_use') event.index = tools++;
    };
    if (options.stream) {
      lines = createInterface({ input: child.stdout! });
      for await (const line of lines) {
        if (!line.trim() || failure) continue;
        const data = parseLine(line);
        if (isFailure(data)) {
          failure = classify(data);
        } else if (data.type === 'result') {
          if (result) throw new ClaudeFailure('invalid_output');
          result = data;
        } else if (data.type === 'assistant') {
          if (result) throw new ClaudeFailure('invalid_output');
          const message = data.message as Record<string, unknown> | undefined;
          if (verifyModel) {
            if (message?.model !== options.model) throw new ClaudeFailure('invalid_output');
            matchedModel = true;
          }
          // StructuredOutput is an internal CLI tool. Publish only the validated terminal turn.
          if (options.claudeMessages?.bridge) {
            if (Array.isArray(message?.content)) {
              for (const block of message.content) {
                if (block?.type !== 'tool_use') continue;
                if (block.name !== 'StructuredOutput') {
                  throw new ClaudeFailure('invalid_client_tool', undefined, '隔离模式拒绝 CLI 原生工具 ' + String(block.name).slice(0, 128));
                }
                if (block.input?.response_type === 'tool_calls') proposedCall = true;
              }
            }
            continue;
          }
          for (const event of blocks(message?.content)) {
            accept(event);
            if (hasText || tools) yield event;
          }
        }
      }
    } else {
      child.stdout!.setEncoding('utf8');
      for await (const chunk of child.stdout!) output += chunk;
    }
    const code = await exit;
    if (!options.stream && output.trim() && !failure) {
      result = parseLine(output);
      if (isFailure(result)) failure = classify(result);
    }
    if (failure || code !== 0) throw new ClaudeFailure(failure ?? 'exit_failure', code ?? undefined);
    if (!result) throw new ClaudeFailure(options.stream ? 'interrupted' : 'empty_response', code);
    if (result.type && result.type !== 'result') throw new ClaudeFailure('invalid_output', code);
    if (verifyModel && (!matchedModel || !hasText || result.subtype !== 'success')) {
      throw new ClaudeFailure('invalid_output', code);
    }
    const structured = result.structured_output;
    if (wantsSchemaEnforcement(options.chatResponseFormat) && structured == null) {
      throw new ClaudeFailure('missing_structured_output', code);
    }
    if (options.claudeMessages?.bridge) {
      try {
        const envelope = typeof structured === 'string' ? JSON.parse(structured) : structured;
        const calls = validateEnvelope(envelope as Parameters<typeof validateEnvelope>[0], options) ?? [];
        const text = (envelope as { content: string }).content;
        if (proposedCall && !calls.length) {
          throw new Error('CLI 先请求了客户端工具，随后在收到 tool_result 前返回了最终答案，本轮没有执行任何客户端工具');
        }
        if (!calls.length && !text.trim()) throw new Error('content 和 tool_calls 均为空');
        if (text) {
          hasText = true;
          yield { type: 'text_delta', text };
        }
        for (const call of calls) {
          yield { type: 'tool_use', index: tools++, toolCallId: call.id,
            toolName: call.function.name, input: call.function.arguments };
        }
      } catch (err) {
        throw new ClaudeFailure('invalid_client_tool', code, '客户端工具校验失败，' +
          (err instanceof Error ? err.message.slice(0, 500) : '无效的 structured_output'));
      }
    } else if (!hasText) {
      const text = typeof result.result === 'string' ? result.result : '';
      const value = structured != null && (wantsSchemaEnforcement(options.chatResponseFormat) || !text.trim())
        ? JSON.stringify(structured) : text;
      if (value.trim()) {
        hasText = true;
        yield { type: 'text_delta', text: value };
      }
      for (const event of blocks(tools ? undefined : result.content)) {
        if (event.type === 'text_delta' && value.trim()) continue;
        accept(event);
        yield event;
      }
    }
    const reason = options.claudeMessages?.bridge ? (tools ? 'tool_use' : 'end_turn') : String(result.stop_reason ?? '');
    if ((!hasText && !tools && !noText.has(reason)) || (reason === 'tool_use' && !tools)) {
      throw new ClaudeFailure('empty_response', code);
    }
    const u = (result.usage ?? {}) as Record<string, number>;
    const count = (n: number) => Number.isSafeInteger(n) && n >= 0 ? n : 0;
    const promptTokens = count(u.input_tokens) + count(u.cache_read_input_tokens) + count(u.cache_creation_input_tokens);
    const completionTokens = count(u.output_tokens);
    yield { type: 'usage', usage: { promptTokens, completionTokens, totalTokens: promptTokens + completionTokens } };
    yield { type: 'done', finishReason: tools && (!hasText || reason === 'tool_use') ? 'tool_use'
      : reason === 'max_tokens' ? 'length' : 'stop', stopReason: noText.has(reason) ? reason : undefined };
  } catch (err) {
    if (failure && !(err instanceof ClaudeFailure)) throw new ClaudeFailure(failure);
    throw err instanceof ClaudeFailure ? err : new ClaudeFailure('interrupted');
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', abort);
    if (!closed) stop();
  }
}

export async function collectClaude(events: AsyncIterable<ProviderEvent>): Promise<ExecuteResult> {
  const result: ExecuteResult = {
    content: '', usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 }, finishReason: 'stop',
  };
  for await (const event of events) {
    switch (event.type) {
      case 'text_delta': result.content += event.text; break;
      case 'tool_use':
        (result.toolCalls ??= []).push({ id: event.toolCallId, type: 'function',
          function: { name: event.toolName, arguments: event.input } });
        break;
      case 'usage': result.usage = event.usage; break;
      case 'done':
        result.finishReason = event.finishReason === 'tool_use' ? 'tool_calls' : event.finishReason ?? 'stop';
        result.stopReason = event.stopReason;
        return result;
    }
  }
  throw new ClaudeFailure('interrupted');
}
