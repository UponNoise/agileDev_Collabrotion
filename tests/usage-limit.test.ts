import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { isUsageLimitMessage, NativeAdapter } from '../src/adapters.js';
import type { Actor, Issue, PairStatus, Run, Workspace } from '../src/contracts.js';
import { activePauses } from '../src/automation.js';
import { FlowDriver } from '../src/flow-driver.js';
import type { HarnessVerificationProvider } from '../src/harness-verification.js';
import { Store } from '../src/store.js';
import { Workflow } from '../src/workflow.js';

function passingVerification(): HarnessVerificationProvider {
  const pass = (harness: PairStatus['harness'], role: PairStatus['role']): PairStatus => ({
    harness, role, status: 'PASS', reason: null, version: '1.0.0', currentVersion: '1.0.0',
    verifiedAt: Date.now(), checks: { RESULT: 'PASS', CONFINEMENT: 'PASS', OPERATIONS: 'PASS', NO_WINDOW: 'PASS' },
  });
  return {
    status: pass,
    matrix: () => [pass('codex', 'worker'), pass('dsh', 'qa'), pass('agy', 'lead'), pass('dsh', 'pm')],
  };
}

test('isUsageLimitMessage detects provider quota exhaustion messages cleanly', () => {
  assert.equal(isUsageLimitMessage("You’ve hit your usage limit. Upgrade to Pro or try again at 5:35 PM."), true);
  assert.equal(isUsageLimitMessage('Error 429: insufficient_quota exceeded'), true);
  assert.equal(isUsageLimitMessage('Your credit balance is too low to access the API'), true);
  assert.equal(isUsageLimitMessage('TypeError: cannot read property of undefined'), false);
});

test('NativeAdapter returns USAGE_LIMIT_REACHED when Codex hits usage limit and defaults to astra + medium', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'agiledev-usage-limit-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const codexHome = join(dir, '.codex');
  mkdirSync(codexHome, { recursive: true });
  writeFileSync(join(codexHome, 'models_cache.json'), JSON.stringify({
    models: [
      { slug: 'gpt-6.2-sol', visibility: 'list' },
      { slug: 'gpt-6.3-astra', visibility: 'list' },
    ],
  }));
  const fakeCodex = join(dir, 'fake-codex.mjs');
  writeFileSync(fakeCodex, `
console.log(JSON.stringify({ type: 'thread.started', thread_id: 'th-limit' }));
console.log(JSON.stringify({ type: 'turn.failed', error: { message: "You've hit your usage limit. Try again at 5:35 PM." } }));
process.exit(1);
`);

  let seenSettings: unknown;
  const adapter = new NativeAdapter(() => [{
    id: 'codex', command: process.execPath, args: [fakeCodex], env: { CODEX_HOME: codexHome },
  }]);
  const session = await adapter.start({
    harness: 'codex', cwd: dir, directory: join(dir, 'run-1'), prompt: 'do work',
    endpoint: 'http://127.0.0.1:1', token: 'tok', bridgeScript: 'cli.js',
    onModelSettings: s => { seenSettings = s; },
    onPid: () => {}, onProvider: () => {}, onOutput: () => {},
  });
  const result = await session.result;
  assert.equal(result.outcome, 'failed');
  assert.equal(result.errorCode, 'USAGE_LIMIT_REACHED');
  assert.match(result.summary ?? '', /5:35 PM/);
  assert.deepEqual(seenSettings, {
    model: { value: 'gpt-6.3-astra', source: 'codex-cache' },
    reasoningEffort: { value: 'medium', source: 'managed-default' },
  });
});

test('FlowDriver records USAGE_LIMIT_REACHED automation pause with model and reset summary', t => {
  const dir = mkdtempSync(join(tmpdir(), 'agiledev-pause-limit-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new Store(':memory:');
  t.after(() => store.close());
  const { actor: owner } = store.bootstrap();
  const flow = new Workflow(store, Date.now, undefined, undefined, passingVerification());
  const { workspace } = flow.execute(owner, 'workspace_register', {
    root: dir, name: 'Limit WS', prefix: 'LIM', idempotencyKey: 'ws',
  }) as { workspace: Workspace };
  const enroll = (role: 'lead' | 'pm' | 'worker' | 'qa', name: string) =>
    (flow.execute(owner, 'actor_enroll', { workspaceId: workspace.id, role, name, idempotencyKey: `e-${name}` }) as { actor: Actor }).actor;
  const lead = enroll('lead', 'Lead');
  const pm = enroll('pm', 'PM');
  const worker = enroll('worker', 'Worker');
  const qa = enroll('qa', 'QA');

  flow.execute(owner, 'automation_update', {
    workspaceId: workspace.id, expectedVersion: 0, enabled: true, idempotencyKey: 'auto-on',
    seats: {
      lead: { actorId: lead.id, harness: 'agy' },
      pm: { actorId: pm.id, harness: 'dsh' },
      worker: { actorId: worker.id, harness: 'codex', model: 'gpt-6.3-astra', effort: 'medium' },
      qa: { actorId: qa.id, harness: 'dsh' },
    },
    limits: { reworkRounds: 2, dailyRuns: 30 },
  });
  const issue = (flow.execute(owner, 'issue_create', {
    workspaceId: workspace.id, title: 'Feature under quota limit', description: 'Work', idempotencyKey: 'i-1',
  }) as { issue: Issue }).issue;

  const failedRun: Run = {
    id: 'run-limit-1', workspaceId: workspace.id, issueId: issue.id, actorId: worker.id,
    harness: 'codex', kind: 'implementation', designId: 'd-1', state: 'FAILED', version: 2,
    scopeRevision: 1, createdAt: new Date().toISOString(), automation: true,
    errorCode: 'USAGE_LIMIT_REACHED',
    modelSettings: { model: { value: 'gpt-6.3-astra', source: 'seat' } },
    summary: "You've hit your usage limit. Try again at 5:35 PM.",
  };
  store.put('run', failedRun, workspace.id);
  const driver = new FlowDriver(store, flow, passingVerification(), Date.now);
  driver.runFinished(failedRun);

  const pauses = activePauses(store, workspace.id);
  assert.equal(pauses.length, 1);
  assert.equal(pauses[0]?.reason, 'USAGE_LIMIT_REACHED');
  assert.equal(pauses[0]?.detail.model, 'gpt-6.3-astra');
  assert.match(String(pauses[0]?.detail.summary), /5:35 PM/);
});
