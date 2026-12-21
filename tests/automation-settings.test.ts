import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import { agentRoles, DomainError, harnesses, verifiedRoles, type Actor, type AutomationSettings, type Harness, type PairStatus, type VerifiedRole } from '../src/contracts.js';
import { createServer } from '../src/http.js';
import { Store } from '../src/store.js';
import { Workflow } from '../src/workflow.js';

const workspaceId = 'automation-workspace';
const emptySeats = { pm: null, lead: null, worker: null, qa: null };
const limits = { reworkRounds: 2, dailyRuns: 30 };
const emptyProblems = { pm: [], lead: [], worker: [], qa: [] };

function fixture(t: TestContext, verified = true) {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const { actor: owner, token } = store.bootstrap();
  store.put('workspace', { id: workspaceId, name: 'Automation fixture', root: process.cwd(), prefix: 'AUT', sequence: 0, commonDir: null });
  const passed = new Set(['codex-worker', 'dsh-qa']);
  const status = (harness: Harness, role: VerifiedRole): PairStatus => ({
    harness, role, status: passed.has(`${harness}-${role}`) ? 'PASS' : 'NOT_VERIFIED',
    reason: passed.has(`${harness}-${role}`) ? null : role === 'pm' || role === 'lead' ? 'NO_RECORD' : 'STALE_VERSION',
    version: null, currentVersion: null, verifiedAt: null, checks: null,
  });
  const provider = { status, matrix: () => harnesses.flatMap(harness => verifiedRoles.map(role => status(harness, role))) };
  const flow = new Workflow(store, Date.now, undefined, undefined, verified ? provider : undefined);
  const read = (actor = owner) => flow.execute(actor, 'automation_get', { workspaceId }) as {
    settings: AutomationSettings; seatProblems: Record<string, string[]>; verification: PairStatus[];
  };
  const update = (overrides: Partial<Pick<AutomationSettings, 'enabled' | 'limits' | 'seats'>> & { expectedVersion?: number } = {}, actor = owner) =>
    flow.execute(actor, 'automation_update', { workspaceId, idempotencyKey: randomUUID(), expectedVersion: 0, enabled: true, seats: emptySeats, limits, ...overrides });
  const enroll = (role: Actor['role'], extra?: Partial<Actor>) => {
    const actor: Actor = { id: randomUUID(), name: role, role, workspaceIds: [workspaceId], sessionId: randomUUID(), ...extra };
    store.put('actor', actor);
    return actor;
  };
  return { store, flow, token, provider, read, update, enroll, passed };
}

function errorIs(code: string, details?: unknown) {
  return (error: unknown) => {
    assert.ok(error instanceof DomainError);
    assert.equal(error.code, code);
    if (details !== undefined) assert.deepEqual(error.details, details);
    return true;
  };
}

test('automation settings default to off with no seats and the provider matrix', async t => {
  const f = fixture(t);
  const expected = {
    settings: { workspaceId, enabled: false, seats: emptySeats, limits, version: 0 },
    seatProblems: emptyProblems, verification: f.provider.matrix(), pauses: [],
  };
  assert.deepEqual(f.read(), expected);
  assert.equal(expected.verification.length, 20);
  const app = createServer(f.store, undefined, { harnessVerification: f.provider });
  try {
    const result = await app.inject({ method: 'POST', url: '/api/command/automation_get', headers: { authorization: `Bearer ${f.token}` }, payload: { workspaceId } });
    assert.equal(result.statusCode, 200);
    assert.deepEqual(result.json(), { ok: true, result: expected });
  } finally { await app.close(); }
});

test('automation settings without a verification provider report all pairs unavailable', t => {
  const f = fixture(t, false);
  assert.equal(f.read().verification.length, 20);
  for (const pair of f.read().verification) {
    assert.deepEqual(pair, { harness: pair.harness, role: pair.role, status: 'NOT_VERIFIED', reason: 'VERIFICATION_UNAVAILABLE', version: null, currentVersion: null, verifiedAt: null, checks: null });
  }
});

test('automation settings reject every agent role and a stale version', t => {
  const f = fixture(t);
  for (const role of agentRoles) {
    const agent = f.enroll(role);
    assert.throws(() => f.read(agent), errorIs('ROLE_DENIED'));
    assert.throws(() => f.update({}, agent), errorIs('ROLE_DENIED'));
  }
  assert.throws(() => f.update({ expectedVersion: 1 }), errorIs('VERSION_CONFLICT', { currentVersion: 0 }));
});

test('automation settings reject invalid actors and unverified role pairs in seat order', t => {
  const f = fixture(t);
  const worker = f.enroll('worker');
  const disabled = f.enroll('worker', { disabledAt: new Date().toISOString() });
  const lead = f.enroll('lead');
  const workerSeat = (actorId: string, harness: Harness = 'codex') => ({ ...emptySeats, worker: { actorId, harness } });
  for (const actorId of [f.enroll('qa').id, f.enroll('worker', { workspaceIds: ['other'] }).id, f.enroll('worker', { runId: 'run' }).id, 'unknown']) {
    assert.throws(() => f.update({ seats: workerSeat(actorId) }), errorIs('SEAT_ACTOR_INVALID', { seat: 'worker' }));
  }
  assert.throws(() => f.update({ seats: workerSeat(disabled.id) }), errorIs('ACTOR_DISABLED', { seat: 'worker' }));
  assert.throws(() => f.update({ seats: workerSeat(worker.id, 'dsh') }), errorIs('HARNESS_NOT_VERIFIED', {
    seat: 'worker', harness: 'dsh', role: 'worker', status: 'NOT_VERIFIED', reason: 'STALE_VERSION',
  }));
  assert.throws(() => f.update({ seats: { ...workerSeat('unknown'), lead: { actorId: lead.id, harness: 'codex' } } }), errorIs('HARNESS_NOT_VERIFIED', {
    seat: 'lead', harness: 'codex', role: 'lead', status: 'NOT_VERIFIED', reason: 'NO_RECORD',
  }));
  assert.equal(f.read().settings.version, 0);
});

test('verified seats save the selected fields and show later actor and verification problems', t => {
  const f = fixture(t);
  const worker = f.enroll('worker');
  const qa = f.enroll('qa');
  const seats = {
    ...emptySeats,
    worker: { actorId: worker.id, harness: 'codex', model: 'provider/model:v2', effort: 'high' },
    qa: { actorId: qa.id, harness: 'dsh', model: 'review-model', effort: 'off' },
  } as const;
  const settings = { workspaceId, enabled: true, seats, limits, version: 1 };
  assert.deepEqual(f.update({ seats }), { settings });
  assert.deepEqual(f.read().settings, settings);
  assert.deepEqual(f.read().seatProblems, emptyProblems);
  const events = f.store.db.prepare("SELECT data FROM events WHERE operation = 'automation_update'").all() as { data: string }[];
  assert.equal(events.length, 1);
  assert.deepEqual(JSON.parse(events[0]!.data), { enabled: true, previousEnabled: false, version: 1, seats, limits, channel: 'system' });

  f.store.put('actor', { ...worker, disabledAt: new Date().toISOString() });
  assert.deepEqual(f.read().seatProblems.worker, ['ACTOR_DISABLED']);
  f.passed.delete('codex-worker');
  assert.deepEqual(f.read().seatProblems.worker, ['ACTOR_DISABLED', 'HARNESS_NOT_VERIFIED']);
  const off = { enabled: false, expectedVersion: 1, seats };
  assert.throws(() => f.update({ ...off, seats: { ...seats, worker: { ...seats.worker, model: 'changed' } } }), errorIs('ACTOR_DISABLED', { seat: 'worker' }));
  assert.deepEqual(f.update(off), { settings: { ...settings, enabled: false, version: 2 } });
  assert.throws(() => f.update({ seats, expectedVersion: 2 }), errorIs('ACTOR_DISABLED', { seat: 'worker' }));
  assert.deepEqual(f.update({ expectedVersion: 2 }), { settings: { ...settings, seats: emptySeats, version: 3 } });
});

test('automation can be enabled with all seats empty', t => {
  const f = fixture(t);
  assert.deepEqual(f.update(), { settings: { workspaceId, enabled: true, seats: emptySeats, limits, version: 1 } });
});
