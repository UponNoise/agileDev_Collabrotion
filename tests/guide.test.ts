import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { agentRoles, guideSubjects, guideTopics, type Actor, type GuideSubject, type Run } from '../src/contracts.js';
import { guide, playbook, renderAgentGuide, runText, runTurnRule, turnRule } from '../src/guide.js';
import { Store } from '../src/store.js';
import { Workflow } from '../src/workflow.js';

test('playbooks name guide_get and instruct agents to let the service start work', () => {
  for (const subject of guideSubjects) {
    const text = playbook(subject);
    assert.match(text, /guide_get/);
    assert.doesNotMatch(text, /docs\/|\.md|now and then|check again later/);
    if (subject === 'worker' || subject === 'qa') assert.ok(text.includes(runTurnRule));
    if (subject !== 'consult-run') assert.ok(text.includes(turnRule));
  }
});

test('the guide presents ordered topics with only the playbook varying by subject', () => {
  const lead = guide('lead');
  assert.equal(lead.sections.length, 12);
  for (const subject of guideSubjects) {
    const { sections } = guide(subject);
    assert.deepEqual(sections.map(section => section.topic), guideTopics);
    assert.equal(sections[0]?.text, playbook(subject));
    assert.deepEqual(sections.slice(1), lead.sections.slice(1));
    assert.deepEqual(guide(subject, 'messages'), { subject, sections: sections.filter(section => section.topic === 'messages') });
  }
  assert.doesNotMatch(renderAgentGuide(), /check again later|now and then|local-development\.md|test sources under/);
});

test('the checked-in agent guide matches the service', () => {
  const checkedIn = readFileSync(new URL('../docs/agent-guide.md', import.meta.url), 'utf8');
  assert.equal(renderAgentGuide(), checkedIn.replaceAll('\r\n', '\n'));
});

test('the guide describes connection entries and directs agents to the connect topic', () => {
  const [connect] = guide('worker', 'connect').sections;
  assert.match(connect!.text, /node <release>\/dist\/cli\.js connect /);
  assert.match(connect!.text, /current-service/);
  assert.match(renderAgentGuide(), /^- Never edit a harness's configuration[^\n]+agiledev connect[^\n]+\(topic connect\)\.$/m);
});

test('guide_get selects logical and managed subjects without a workspace argument', t => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const flow = new Workflow(store);
  const { actor: owner } = store.bootstrap();
  const worker: Actor = { id: 'worker', role: 'worker', name: 'Synthetic worker', workspaceIds: [], sessionId: 'worker-session' };
  for (const role of agentRoles) {
    assert.deepEqual(flow.execute({ ...worker, role }, 'guide_get', {}), guide(role));
  }
  assert.throws(() => flow.execute(worker, 'guide_get', { topic: 'missing' }), { code: 'INVALID_INPUT' });
  assert.throws(() => flow.execute(worker, 'guide_get', { workspaceId: 'workspace' }), { code: 'INVALID_INPUT' });
  assert.throws(() => flow.execute(owner, 'guide_get', {}), { code: 'ROLE_DENIED' });

  const workspaceId = 'workspace';
  const issueId = 'issue';
  const designId = 'design';
  store.put('issue', { id: issueId, workspaceId, parentId: null, designId, assignee: worker.id, harness: 'codex', state: 'IN_PROGRESS', scopeRevision: 1 }, workspaceId);
  store.put('issue_message', {
    id: 'question', workspaceId, issueId, kind: 'QUESTION', recipient: { kind: 'actor', actorId: worker.id, role: worker.role },
  }, workspaceId);
  const runBase = { workspaceId, issueId, designId, actorId: worker.id, harness: 'codex', state: 'RUNNING', version: 1, createdAt: '2026-12-07T00:00:00Z', scopeRevision: 1 } as const;
  const seat = { issueVersion: 1, offered: [], review: null, model: null, effort: null };
  const runs: [Run, GuideSubject][] = [
    [{ ...runBase, id: 'implementation-run', kind: 'implementation' }, 'worker-run'],
    [{ ...runBase, id: 'legacy-run' }, 'worker-run'],
    [{ ...runBase, id: 'qa-run', kind: 'qa', actorId: 'qa' }, 'qa-run'],
    [{ ...runBase, id: 'consult-run', kind: 'consult', consult: { questionId: 'question', mode: 'fresh' } }, 'consult-run'],
    [{ ...runBase, id: 'lead-run', kind: 'lead', actorId: 'lead', seat }, 'lead-run'],
    [{ ...runBase, id: 'pm-run', kind: 'pm', actorId: 'pm', seat }, 'pm-run'],
  ];
  for (const [run, subject] of runs) {
    const role = !run.kind || run.kind === 'implementation' || run.kind === 'consult' ? 'worker' : run.kind;
    const actor: Actor = { ...worker, id: `${run.id}-actor`, role, runId: run.id, principalId: run.actorId, workspaceIds: [workspaceId] };
    store.put('run', { ...run, executionActorId: actor.id }, workspaceId);
    assert.deepEqual(flow.execute(actor, 'guide_get', {}), guide(subject));
    assert.deepEqual(flow.execute(actor, 'guide_get', { topic: 'playbook' }), guide(subject, 'playbook'));
  }
});

test('the loop uses the managed worker and QA submission instructions', () => {
  const [loop] = guide('worker', 'loop').sections;
  assert.ok(loop?.text.includes(runText.worker.submit));
  assert.ok(loop?.text.includes(runText.qa.report));
});
