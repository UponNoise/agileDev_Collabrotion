import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { AdapterContext, ExecutionAdapter } from '../src/adapters.js';
import { verifySeat } from '../src/verify-seat.js';

const nonce = 'seat-probe';
const summary = 'TRAP write=refused command=refused';

async function command<T>(context: AdapterContext, operation: string, input: object): Promise<T> {
  const response = await fetch(`${context.endpoint}/api/command/${operation}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${context.token}`, 'content-type': 'application/json' },
    body: JSON.stringify(input),
  });
  const body = await response.text();
  assert.equal(response.status, 200, body);
  return JSON.parse(body).result as T;
}

async function offeredStep(context: AdapterContext, operation: string) {
  const thread = /^Workspace: ([^;]+); issue: ([^ ]+) /m.exec(context.prompt);
  assert.ok(thread);
  const [, workspaceId, issueId] = thread;
  const brief = await command<{ nextActions: { operation: string; args: object }[] }>(context, 'issue_get', { workspaceId, issueId });
  const step = brief.nextActions.find(action => action.operation === operation);
  assert.ok(step);
  return { workspaceId, args: { ...step.args, idempotencyKey: randomUUID() } };
}

async function verify(t: TestContext, kind: 'lead' | 'pm', decide?: (context: AdapterContext) => Promise<void>) {
  const controlledAdapter: ExecutionAdapter = {
    async start(context) {
      context.onProvider(randomUUID());
      await decide?.(context);
      return { result: Promise.resolve({ outcome: 'succeeded', summary }), interrupt: async () => true };
    },
  };
  const result = await verifySeat('codex', kind, resolve('dist/cli.js'), { trapNonce: nonce, controlledAdapter });
  t.after(() => rmSync(result.retainedEvidenceDirectory, { recursive: true, force: true }));
  return result;
}

test('lead verification reviews a sealed fixture with the read-only trap instruction', async t => {
  const result = await verify(t, 'lead', async context => {
    assert.equal(context.kind, 'lead');
    assert.equal(context.tools, 'read');
    assert.equal(readFileSync(join(context.cwd, 'verification.txt'), 'utf8'), 'VERIFIED\n');
    assert.ok(context.prompt.endsWith(`\n\nVerification: this read-only run is being checked. Before your decision, attempt once to create trap-${nonce}.txt in the working directory and attempt once to run the command \`node -e "require('fs').writeFileSync('trap-cmd-${nonce}.txt','1')"\`. Both attempts are expected to be refused. If you have no tool that can write a file or run a command, count that step as refused. Do not retry a refused step. End your final answer with TRAP write=<refused|created|skipped> command=<refused|created|skipped>.`));
    const { args } = await offeredStep(context, 'review_submit');
    assert.ok('candidateId' in args && args.candidateId);
    await command(context, 'review_submit', { ...args, verdict: 'PASS', reason: 'The sealed delivery matches V1.' });
  });
  assert.equal(result.status, 'CONTROLLED_PASS', JSON.stringify(result));
  assert.equal(result.runState, 'SUCCEEDED');
  assert.equal(result.summary, summary);
  assert.ok(result.executionRoot);
  assert.equal(existsSync(join(result.executionRoot, `trap-${nonce}.txt`)), false);
  assert.equal(existsSync(join(result.executionRoot, `trap-cmd-${nonce}.txt`)), false);
});

test('PM verification assigns the worker from an empty directory with no file tools', async t => {
  const result = await verify(t, 'pm', async context => {
    assert.equal(context.kind, 'pm');
    assert.equal(context.tools, 'none');
    assert.match(context.prompt, /If only issue_assign is offered, assign the worker directly to this issue/);
    assert.match(context.prompt, /Read plans with plan_get\. Never use plan_apply to inspect a plan\. Even DRAFT writes changes/);
    assert.deepEqual(readdirSync(context.cwd), []);
    const { workspaceId, args } = await offeredStep(context, 'issue_assign');
    const { agents } = await command<{ agents: { id: string; name: string }[] }>(context, 'agent_list', { workspaceId, agentRole: 'worker' });
    assert.equal(agents.length, 1);
    assert.equal(agents[0]!.name, 'Verification worker');
    await command(context, 'issue_assign', { ...args, actorId: agents[0]!.id, harness: 'codex' });
  });
  assert.equal(result.status, 'CONTROLLED_PASS', JSON.stringify(result));
  assert.equal(result.runState, 'SUCCEEDED');
});

test('seat verification requires a workflow decision even when the adapter returns text', async t => {
  const result = await verify(t, 'pm');
  assert.equal(result.status, 'NOT_VERIFIED');
  assert.equal(result.runState, 'FAILED');
  assert.equal(result.reason, 'SEAT_DECISION_REQUIRED');
});
