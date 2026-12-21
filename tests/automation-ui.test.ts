import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Actor, AutomationPause, AutomationSettings, PairStatus } from '../src/contracts.ts';
import { initialSeatPools, poolsUpdateInput, resumeInput, seatOptions, settingsInput, toggleEnabledInput } from '../web/automation-model.ts';
import { historySentence, pauseLabels, renderSentence } from '../web/sentences.ts';
import { translate } from '../web/locales.ts';
import { matchOpenEntry } from '../web/card-model.ts';

const settings: AutomationSettings = {
  workspaceId: 'a', version: 5, enabled: true, limits: { dailyRuns: 30, reworkRounds: 2 },
  seats: { pm: { actorId: 'old', harness: 'dsh' }, worker: null, qa: null, lead: null }
};

test('seat options exclude stale, failed, wrong-role, disabled, managed and foreign agents or pairs', () => {
  const agent: Actor = { id: 'local', role: 'pm', workspaceIds: ['a'], name: 'Local', sessionId: 's' };
  const pass: PairStatus = { harness: 'codex', role: 'pm', status: 'PASS', reason: null,
    version: '1', currentVersion: '1', verifiedAt: 123, checks: null };
  const result = seatOptions({ settings, pauses: [], seatProblems: { pm: [], worker: [], lead: [], qa: [] },
    verification: [pass, { ...pass, role: 'lead' }, { ...pass, harness: 'agy', status: 'FAIL' },
      { ...pass, harness: 'dsh', status: 'NOT_VERIFIED', reason: 'STALE_VERSION' }] },
    [agent, { ...agent, workspaceIds: ['b'] }, { ...agent, disabledAt: 'today' }, { ...agent, role: 'lead' },
      { ...agent, automation: true }, { ...agent, runId: 'managed' }], 'pm');
  assert.deepEqual(result.agents, [agent]);
  assert.deepEqual(result.verified, [pass]);
  assert.equal(result.pairs.length, 3);
});

test('disable preserves stale seats, while explicit edits may clear or replace them with version checks', () => {
  const { version, ...previous } = settings;
  assert.deepEqual(settingsInput(settings), { ...previous, expectedVersion: version, enabled: false });
  const form = new FormData();
  form.set('enabled', 'on');
  form.set('dailyRuns', '500');
  form.set('reworkRounds', '0');
  assert.deepEqual(settingsInput(settings, form), { workspaceId: 'a', expectedVersion: 5, enabled: true,
    limits: { dailyRuns: 500, reworkRounds: 0 }, seats: { pm: null, worker: null, qa: null, lead: null } });
  form.set('pm', 'new');
  assert.throws(() => settingsInput(settings, form));
  form.set('pm-harness', 'codex');
  form.set('pm-model', 'test/model');
  form.set('pm-effort', 'high');
  assert.deepEqual(settingsInput(settings, form).seats.pm, { actorId: 'new', harness: 'codex', model: 'test/model', effort: 'high' });

  const autoForm = new FormData();
  autoForm.set('enabled', 'on');
  autoForm.set('worker-harness', 'codex');
  autoForm.set('worker-model', 'gpt-6.3-astra');
  autoForm.set('worker-effort', 'medium');
  assert.deepEqual(settingsInput(settings, autoForm).seats.worker, { harness: 'codex', model: 'gpt-6.3-astra', effort: 'medium' });
  assert.deepEqual(toggleEnabledInput(settings, false), { ...previous, expectedVersion: version, enabled: false });
  assert.deepEqual(toggleEnabledInput({ ...settings, enabled: false }, true), { ...previous, expectedVersion: version, enabled: true });

  const drafts = initialSeatPools(settings);
  assert.equal(drafts.pm.length, 1);
  assert.equal(drafts.pm[0]!.harness, 'dsh');
  drafts.worker = [
    { key: 'w1', harness: 'codex', model: 'gpt-6.3-astra', effort: 'medium' },
    { key: 'w2', harness: 'agy', model: 'gemini-helium-high', effort: 'high' },
  ];
  const poolPayload = poolsUpdateInput(settings, true, drafts, { reworkRounds: 2, dailyRuns: 30 });
  assert.equal(poolPayload.seatPools.worker.length, 2);
  assert.deepEqual(poolPayload.seats.worker, { harness: 'codex', model: 'gpt-6.3-astra', effort: 'medium' });
});

test('resume uses issue version and only active issue pauses in this enabled workspace', () => {
  const pause: AutomationPause = { id: 'p', issueId: 'i', workspaceId: 'a', issueVersion: 16, reason: 'RUN_FAILED',
    detail: {}, createdAt: 'now', endedAt: null, endedBy: null };
  assert.deepEqual(resumeInput(settings, pause), { workspaceId: 'a', issueId: 'i', expectedVersion: 16 });
  assert.equal(resumeInput({ ...settings, enabled: false }, pause), null);
  for (const change of [{ issueId: null }, { issueVersion: null }, { workspaceId: 'b' }, { endedAt: 'then' }]) {
    assert.equal(resumeInput(settings, { ...pause, ...change }), null);
  }
  const open = { id: 'p', workspaceId: 'a', issueId: '', kind: 'AUTOMATION_PAUSED' as const, target: {} };
  assert.equal(matchOpenEntry([{ ...open, id: 'different' }], open), null);
});

test('automation history and pause remedies are translated and include the actual seat configuration', () => {
  for (const label of Object.values(pauseLabels)) assert.notEqual(translate('zh-CN', label), label);
  const step = historySentence('automation_step', { seat: 'worker', harness: 'dsh', model: 'test', effort: 'high' })!;
  assert.match(renderSentence(step, 'en'), /worker · dsh · test · high/);
  assert.match(renderSentence(step, 'zh-CN'), /自动步骤/);
});
