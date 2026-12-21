import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Harness, Run } from './contracts.js';

export type TranscriptKind =
  | 'status'
  | 'thought'
  | 'message'
  | 'tool_call'
  | 'tool_result'
  | 'file_diff'
  | 'error';

export interface TranscriptEvent {
  seq: number;
  at: string;
  kind: TranscriptKind;
  title?: string;
  text?: string;
  tool?: string;
  args?: string;
  path?: string;
  error?: string;
}

export type TranscriptEventDraft = Omit<TranscriptEvent, 'seq' | 'at'>;

export interface TranscriptPage {
  runId: string;
  harness: Harness;
  state: Run['state'];
  providerSessionId: string | null;
  events: TranscriptEvent[];
  total: number;
  nextOffset: number | null;
  truncated: boolean;
  source: 'transcript' | 'agy-steps' | 'summary' | 'empty';
}

const MAX_FIELD_CHARS = 4000;
const MAX_ARGS_CHARS = 1200;
const MAX_TRANSCRIPT_BYTES = 2 * 1024 * 1024;

function clip(value: unknown, redact: (text: string) => string, max = MAX_FIELD_CHARS): string | undefined {
  if (value === undefined || value === null) return undefined;
  const raw = typeof value === 'string' ? value : safeJson(value);
  const cleaned = redact(raw).trim();
  if (!cleaned) return undefined;
  return cleaned.length > max ? `${cleaned.slice(0, max)}…` : cleaned;
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

export function extractTranscriptEvents(
  harness: Harness,
  event: any,
  redact: (text: string) => string = text => text,
): TranscriptEventDraft[] {
  if (!event || typeof event !== 'object') return [];
  const out: TranscriptEventDraft[] = [];

  if (harness === 'codex') {
    if (event.type === 'thread.started') {
      out.push({ kind: 'status', title: 'Session started', text: clip(event.thread_id, redact, 200) });
    } else if (event.type === 'turn.completed') {
      out.push({ kind: 'status', title: 'Turn completed' });
    } else if (event.type === 'turn.failed') {
      out.push({ kind: 'error', title: 'Turn failed', error: clip(event.error?.message ?? 'Codex turn failed', redact) });
    } else if (event.type === 'item.completed' && event.item && typeof event.item === 'object') {
      const item = event.item;
      if (item.type === 'reasoning') {
        const text = clip(item.text ?? item.summary, redact);
        if (text) out.push({ kind: 'thought', text });
      } else if (item.type === 'agent_message') {
        const text = clip(item.text, redact);
        if (text) out.push({ kind: 'message', text });
      } else if (item.type === 'command_execution') {
        out.push({
          kind: 'tool_call',
          tool: 'shell',
          args: clip(item.command, redact, MAX_ARGS_CHARS),
        });
        const output = clip(item.aggregated_output ?? item.output, redact);
        const exitCode = typeof item.exit_code === 'number' ? item.exit_code : null;
        if (output || exitCode !== null) {
          out.push({
            kind: 'tool_result',
            tool: 'shell',
            title: exitCode !== null ? `exit ${exitCode}` : undefined,
            text: output,
            error: exitCode !== null && exitCode !== 0 ? `Exit code ${exitCode}` : undefined,
          });
        }
      } else if (item.type === 'mcp_tool_call') {
        const toolName = [item.server, item.tool].filter(Boolean).join('.') || 'mcp';
        out.push({
          kind: 'tool_call',
          tool: clip(toolName, redact, 200),
          args: clip(item.arguments, redact, MAX_ARGS_CHARS),
        });
        if (item.result !== undefined || item.error) {
          out.push({
            kind: 'tool_result',
            tool: clip(toolName, redact, 200),
            text: clip(item.result, redact),
            error: clip(item.error?.message ?? item.error, redact),
          });
        }
      } else if (item.type === 'file_change' && Array.isArray(item.changes)) {
        for (const change of item.changes) {
          const path = clip(change?.path, redact, 400);
          if (path) out.push({ kind: 'file_diff', path, title: clip(change?.kind, redact, 40) });
        }
      }
    }
    return out;
  }

  if (harness === 'claude-code') {
    if (event.type === 'system' && event.subtype === 'init') {
      const details = [event.model, event.session_id].filter(Boolean).join(' · ');
      out.push({ kind: 'status', title: 'Session started', text: clip(details, redact, 300) });
    } else if (event.type === 'assistant' && Array.isArray(event.message?.content)) {
      for (const block of event.message.content) {
        if (!block || typeof block !== 'object') continue;
        if (block.type === 'thinking') {
          const text = clip(block.thinking ?? block.text, redact);
          if (text) out.push({ kind: 'thought', text });
        } else if (block.type === 'text') {
          const text = clip(block.text, redact);
          if (text) out.push({ kind: 'message', text });
        } else if (block.type === 'tool_use') {
          out.push({
            kind: 'tool_call',
            tool: clip(block.name, redact, 200),
            args: clip(block.input, redact, MAX_ARGS_CHARS),
          });
        }
      }
    } else if (event.type === 'user' && Array.isArray(event.message?.content)) {
      for (const block of event.message.content) {
        if (block?.type === 'tool_result') {
          const text = clip(block.content, redact);
          out.push({
            kind: 'tool_result',
            tool: clip(block.tool_use_id, redact, 120),
            text,
            error: block.is_error ? (text ?? 'Tool error') : undefined,
          });
        }
      }
    } else if (event.type === 'result') {
      const failed = Boolean(event.is_error || event.subtype !== 'success');
      out.push(failed
        ? { kind: 'error', title: 'Run failed', error: clip(event.result ?? event.errors?.join('\n') ?? 'Failed', redact) }
        : { kind: 'status', title: 'Run completed', text: clip(event.result, redact) });
    }
    return out;
  }

  if (harness === 'agy') {
    if (event.event === 'init') {
      const details = [event.init?.model, event.conversation_id].filter(Boolean).join(' · ');
      out.push({ kind: 'status', title: 'Session started', text: clip(details, redact, 300) });
    } else if (event.event === 'step_update') {
      const step = event.step_update && typeof event.step_update === 'object' ? event.step_update : event;
      if (step.step_type === 'thought' && (step.state === 'DONE' || step.state === undefined)) {
        const text = clip(step.thought ?? step.text ?? step.content, redact);
        if (text) out.push({ kind: 'thought', text });
      } else if (step.step_type === 'tool' && step.state === 'DONE') {
        const tool = clip(step.tool_name, redact, 200) ?? 'tool';
        const args = clip(step.tool_info?.parameters, redact, MAX_ARGS_CHARS);
        const error = clip(step.tool_info?.error?.message ?? step.tool_info?.error?.type, redact);
        out.push({ kind: 'tool_call', tool, args });
        if (error || step.tool_info?.result !== undefined) {
          out.push({ kind: 'tool_result', tool, text: clip(step.tool_info?.result, redact), error });
        }
      } else if ((step.step_type === 'text' || step.step_type === 'message') && step.state === 'DONE') {
        const text = clip(step.text ?? step.content ?? step.message, redact);
        if (text) out.push({ kind: 'message', text });
      }
    } else if (event.event === 'result') {
      const ok = event.result?.status === 'SUCCESS';
      if (ok) {
        const text = clip(event.result?.response, redact);
        if (text) out.push({ kind: 'message', text });
        out.push({ kind: 'status', title: 'Run completed' });
      } else {
        out.push({ kind: 'error', title: 'Run failed', error: clip(event.result?.error ?? event.result?.response ?? 'Failed', redact) });
      }
    }
    return out;
  }

  if (harness === 'dsh') {
    if (event.type === 'session') {
      out.push({ kind: 'status', title: 'Session started', text: clip(event.sessionId, redact, 200) });
    } else if (event.type === 'final') {
      const ok = event.reason?.kind === 'completed';
      const text = clip(event.text, redact);
      if (ok) {
        if (text) out.push({ kind: 'message', text });
        out.push({ kind: 'status', title: 'Run completed' });
      } else {
        out.push({ kind: 'error', title: 'Run failed', error: text ?? clip(event.reason?.kind ?? 'Failed', redact) });
      }
    } else if (event.method === 'session.event') {
      const item = event.params?.event;
      if (item?.type === 'turn/end') {
        const ok = item.data?.reason?.kind === 'completed';
        out.push(ok
          ? { kind: 'status', title: 'Turn completed' }
          : { kind: 'error', title: 'Turn ended', error: clip(item.data?.reason?.kind ?? 'Failed', redact) });
      } else if (item?.type === 'assistant/message' && Array.isArray(item.data?.message?.content)) {
        for (const block of item.data.message.content) {
          if (!block || typeof block !== 'object') continue;
          if (block.type === 'thinking' || block.type === 'reasoning') {
            const text = clip(block.thinking ?? block.text, redact);
            if (text) out.push({ kind: 'thought', text });
          } else if (block.type === 'text') {
            const text = clip(block.text, redact);
            if (text) out.push({ kind: 'message', text });
          } else if (block.type === 'tool_use' || block.type === 'tool_call') {
            out.push({
              kind: 'tool_call',
              tool: clip(block.name ?? block.tool, redact, 200),
              args: clip(block.input ?? block.arguments, redact, MAX_ARGS_CHARS),
            });
          }
        }
      } else if (item?.type === 'tool/call') {
        out.push({
          kind: 'tool_call',
          tool: clip(item.data?.name ?? item.data?.tool, redact, 200),
          args: clip(item.data?.input ?? item.data?.arguments, redact, MAX_ARGS_CHARS),
        });
      } else if (item?.type === 'tool/result') {
        out.push({
          kind: 'tool_result',
          tool: clip(item.data?.name ?? item.data?.tool, redact, 200),
          text: clip(item.data?.output ?? item.data?.result, redact),
          error: clip(item.data?.error, redact),
        });
      }
    }
    return out;
  }

  return out;
}

export class TranscriptWriter {
  private seq = 0;
  private bytes = 0;
  private capped = false;
  private dirReady = false;

  constructor(
    private readonly filePath: string,
    private readonly redact: (text: string) => string,
    private readonly now: () => number = Date.now,
  ) {}

  write(drafts: readonly TranscriptEventDraft[]) {
    for (const draft of drafts) {
      this.append(draft);
    }
  }

  append(draft: TranscriptEventDraft) {
    if (this.capped) return;
    try {
      if (!this.dirReady) {
        mkdirSync(dirname(this.filePath), { recursive: true });
        this.dirReady = true;
      }
      const event: TranscriptEvent = {
        seq: ++this.seq,
        at: new Date(this.now()).toISOString(),
        ...draft,
      };
      const line = `${this.redact(JSON.stringify(event))}\n`;
      const size = Buffer.byteLength(line);
      if (this.bytes + size > MAX_TRANSCRIPT_BYTES) {
        this.capped = true;
        const notice: TranscriptEvent = {
          seq: this.seq,
          at: event.at,
          kind: 'status',
          title: 'Transcript truncated',
          text: 'Session transcript reached the 2 MiB retention limit.',
        };
        appendFileSync(this.filePath, `${JSON.stringify(notice)}\n`, { mode: 0o600 });
        return;
      }
      this.bytes += size;
      appendFileSync(this.filePath, line, { mode: 0o600 });
    } catch {
      // Observability logging must never break managed run execution.
    }
  }
}

function resolveRunDirectory(run: Run, runsDir?: string): string | null {
  if (runsDir && /^[A-Za-z0-9._-]+$/.test(run.id)) {
    const candidate = join(runsDir, run.id);
    if (existsSync(candidate)) return candidate;
  }
  if (run.executionRoot) {
    const parent = dirname(run.executionRoot);
    if (existsSync(parent)) return parent;
  }
  if (runsDir && /^[A-Za-z0-9._-]+$/.test(run.id)) {
    return join(runsDir, run.id);
  }
  return null;
}

export function readRunTranscript(
  run: Run,
  options: { runsDir?: string; offset?: number; limit?: number } = {},
): TranscriptPage {
  const offset = Math.max(0, options.offset ?? 0);
  const limit = Math.min(200, Math.max(1, options.limit ?? 100));
  const runDir = resolveRunDirectory(run, options.runsDir);
  let events: TranscriptEvent[] = [];
  let source: TranscriptPage['source'] = 'empty';
  let truncated = false;

  const transcriptFile = runDir ? join(runDir, 'transcript.jsonl') : null;
  if (transcriptFile && existsSync(transcriptFile)) {
    source = 'transcript';
    const raw = readFileSync(transcriptFile, 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const parsed = JSON.parse(line) as TranscriptEvent;
        if (parsed && typeof parsed.kind === 'string') {
          if (parsed.title === 'Transcript truncated') truncated = true;
          events.push(parsed);
        }
      } catch {
        // Ignore partial trailing line while a live run is still flushing.
      }
    }
  } else {
    const agyStepsFile = runDir ? join(runDir, 'agy-steps.jsonl') : null;
    if (agyStepsFile && existsSync(agyStepsFile)) {
      source = 'agy-steps';
      const raw = readFileSync(agyStepsFile, 'utf8');
      let seq = 0;
      for (const line of raw.split(/\r?\n/)) {
        if (!line.trim()) continue;
        try {
          const parsed = JSON.parse(line) as { tool?: string; parameters?: string; error?: string | null };
          events.push({
            seq: ++seq,
            at: run.startedAt ?? run.createdAt,
            kind: parsed.error ? 'error' : 'tool_call',
            tool: parsed.tool || 'tool',
            args: parsed.parameters || undefined,
            error: parsed.error || undefined,
          });
        } catch {}
      }
    }
    if (run.summary?.trim()) {
      if (source === 'empty') source = 'summary';
      events.push({
        seq: events.length + 1,
        at: run.finishedAt ?? run.startedAt ?? run.createdAt,
        kind: run.state === 'FAILED' ? 'error' : 'message',
        title: run.state === 'FAILED' ? (run.errorCode ?? 'Run failed') : 'Final output',
        text: run.summary,
        ...(run.state === 'FAILED' && run.errorCode ? { error: run.errorCode } : {}),
      });
    }
  }

  const total = events.length;
  const page = events.slice(offset, offset + limit);
  return {
    runId: run.id,
    harness: run.harness,
    state: run.state,
    providerSessionId: run.providerSessionId ?? null,
    events: page,
    total,
    nextOffset: offset + page.length < total ? offset + page.length : null,
    truncated,
    source,
  };
}
