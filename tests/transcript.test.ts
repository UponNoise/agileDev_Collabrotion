import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Actor, Run, Workspace } from '../src/contracts.js';
import { Store } from '../src/store.js';
import { extractTranscriptEvents, readRunTranscript, TranscriptWriter } from '../src/transcript.js';
import { Workflow } from '../src/workflow.js';

test('extractTranscriptEvents normalizes codex, claude-code, agy, and dsh events and redacts secrets', () => {
  const redact = (text: string) => text.replaceAll('SECRET-TOKEN', '[redacted]');

  const codexEvents = [
    ...extractTranscriptEvents('codex', { type: 'thread.started', thread_id: 'th-1' }, redact),
    ...extractTranscriptEvents('codex', { type: 'item.completed', item: { type: 'reasoning', text: 'Plan with SECRET-TOKEN' } }, redact),
    ...extractTranscriptEvents('codex', { type: 'item.completed', item: { type: 'command_execution', command: 'npm test', exit_code: 0, aggregated_output: 'ok' } }, redact),
    ...extractTranscriptEvents('codex', { type: 'item.completed', item: { type: 'file_change', changes: [{ path: 'src/a.ts', kind: 'update' }] } }, redact),
    ...extractTranscriptEvents('codex', { type: 'item.completed', item: { type: 'agent_message', text: 'Done!' } }, redact),
  ];
  assert.deepEqual(codexEvents.map(e => e.kind), ['status', 'thought', 'tool_call', 'tool_result', 'file_diff', 'message']);
  assert.equal(codexEvents[1]?.text, 'Plan with [redacted]');
  assert.equal(codexEvents[4]?.path, 'src/a.ts');

  const claudeEvents = [
    ...extractTranscriptEvents('claude-code', {
      type: 'assistant',
      message: {
        content: [
          { type: 'thinking', thinking: 'Analyze' },
          { type: 'tool_use', name: 'mcp__agiledev__issue_get', input: { token: 'SECRET-TOKEN' } },
          { type: 'text', text: 'Checked.' },
        ],
      },
    }, redact),
  ];
  assert.deepEqual(claudeEvents.map(e => e.kind), ['thought', 'tool_call', 'message']);
  assert.doesNotMatch(claudeEvents[1]?.args ?? '', /SECRET-TOKEN/);

  const agyEvents = [
    ...extractTranscriptEvents('agy', { event: 'init', conversation_id: 'conv-1', init: { model: 'gemini-helium-high' } }, redact),
    ...extractTranscriptEvents('agy', { event: 'step_update', step_update: { step_type: 'tool', state: 'DONE', tool_name: 'mcp_agiledev_issue_get', tool_info: { parameters: { id: '1' } } } }, redact),
    ...extractTranscriptEvents('agy', { event: 'result', result: { status: 'SUCCESS', response: 'Completed' } }, redact),
  ];
  assert.deepEqual(agyEvents.map(e => e.kind), ['status', 'tool_call', 'message', 'status']);

  const dshEvents = [
    ...extractTranscriptEvents('dsh', { method: 'session.event', params: { event: { type: 'tool/call', data: { name: 'read', arguments: { path: 'a.ts' } } } } }, redact),
    ...extractTranscriptEvents('dsh', { method: 'session.event', params: { event: { type: 'turn/end', data: { reason: { kind: 'completed' } } } } }, redact),
  ];
  assert.deepEqual(dshEvents.map(e => e.kind), ['tool_call', 'status']);
});

test('TranscriptWriter, readRunTranscript fallbacks, and run_transcript_get authorization work end to end', t => {
  const dir = mkdtempSync(join(tmpdir(), 'agiledev-transcript-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const runsDir = join(dir, 'runs');
  const store = new Store(':memory:');
  t.after(() => store.close());
  const { actor: owner } = store.bootstrap();
  const flow = new Workflow(store, Date.now, undefined, undefined, undefined, undefined, runsDir);

  const { workspace } = flow.execute(owner, 'workspace_register', {
    root: dir, name: 'Transcript WS', prefix: 'TR', idempotencyKey: 'ws-1',
  }) as { workspace: Workspace };
  const { actor: workerA } = flow.execute(owner, 'actor_enroll', {
    workspaceId: workspace.id, role: 'worker', name: 'Worker A', idempotencyKey: 'w-a',
  }) as { actor: Actor };
  const { actor: workerB } = flow.execute(owner, 'actor_enroll', {
    workspaceId: workspace.id, role: 'worker', name: 'Worker B', idempotencyKey: 'w-b',
  }) as { actor: Actor };
  const { issue } = flow.execute(owner, 'issue_create', {
    workspaceId: workspace.id, title: 'Inspect session', idempotencyKey: 'i-1',
  }) as { issue: { id: string } };

  const run1: Run = {
    id: 'run-with-transcript',
    workspaceId: workspace.id,
    issueId: issue.id,
    actorId: workerA.id,
    harness: 'agy',
    kind: 'implementation',
    designId: 'd-1',
    state: 'SUCCEEDED',
    version: 1,
    scopeRevision: 1,
    createdAt: '2026-12-21T00:00:00.000Z',
    providerSessionId: 'conv-abc',
  };
  store.put('run', run1, workspace.id);
  const writer = new TranscriptWriter(join(runsDir, run1.id, 'transcript.jsonl'), s => s.replaceAll('TOPSECRET', '[redacted]'));
  writer.write([
    { kind: 'status', title: 'Session started', text: 'gemini-helium-high' },
    { kind: 'thought', text: 'Inspect TOPSECRET' },
    { kind: 'tool_call', tool: 'read_file', args: '{"path":"src/index.ts"}' },
    { kind: 'message', text: 'All done.' },
  ]);

  const page1 = flow.execute(owner, 'run_transcript_get', {
    workspaceId: workspace.id, runId: run1.id, offset: 0, limit: 2,
  }) as ReturnType<typeof readRunTranscript>;
  assert.equal(page1.source, 'transcript');
  assert.equal(page1.total, 4);
  assert.equal(page1.events.length, 2);
  assert.equal(page1.nextOffset, 2);
  assert.equal(page1.events[1]?.text, 'Inspect [redacted]');

  const page2 = flow.execute(workerA, 'run_transcript_get', {
    workspaceId: workspace.id, runId: run1.id, offset: 2, limit: 10,
  }) as ReturnType<typeof readRunTranscript>;
  assert.equal(page2.events.length, 2);
  assert.equal(page2.nextOffset, null);

  // Worker B cannot read Worker A's run transcript
  assert.throws(
    () => flow.execute(workerB, 'run_transcript_get', { workspaceId: workspace.id, runId: run1.id }),
    { code: 'NOT_FOUND' },
  );

  // Fallback to agy-steps.jsonl + run.summary for older runs without transcript.jsonl
  const run2: Run = {
    ...run1,
    id: 'run-legacy-agy',
    summary: 'Legacy final summary',
  };
  store.put('run', run2, workspace.id);
  mkdirSync(join(runsDir, run2.id), { recursive: true });
  writeFileSync(join(runsDir, run2.id, 'agy-steps.jsonl'), `${JSON.stringify({ tool: 'issue_get', parameters: '{}', error: null })}\n`);
  const legacy = flow.execute(owner, 'run_transcript_get', {
    workspaceId: workspace.id, runId: run2.id,
  }) as ReturnType<typeof readRunTranscript>;
  assert.equal(legacy.source, 'agy-steps');
  assert.equal(legacy.events.length, 2);
  assert.equal(legacy.events[0]?.tool, 'issue_get');
  assert.equal(legacy.events[1]?.text, 'Legacy final summary');
});
