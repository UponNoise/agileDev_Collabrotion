import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { test, type TestContext } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { LocalClient } from '../src/client.js';
import { DomainError, type Actor, type AutomationSettings, type Issue } from '../src/contracts.js';
import { createServer } from '../src/http.js';
import { Store, canonical } from '../src/store.js';
import { Workflow } from '../src/workflow.js';

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'agiledev-messages-'));
  const source = join(root, 'source');
  const other = join(root, 'other');
  mkdirSync(source); mkdirSync(other);
  const store = new Store(':memory:');
  const flow = new Workflow(store);
  const owner = store.bootstrap();
  const command = (actor: Actor, operation: string, input: object) => flow.execute(actor, operation, input) as any;
  const write = (actor: Actor, operation: string, input: object) => command(actor, operation, { idempotencyKey: randomUUID(), ...input });
  const workspace = write(owner.actor, 'workspace_register', { root: source, name: 'Message fixture', prefix: 'MSG' }).workspace;
  const otherWorkspace = write(owner.actor, 'workspace_register', { root: other, name: 'Foreign fixture', prefix: 'OTH' }).workspace;
  const enroll = (role: Exclude<Actor['role'], 'human'>, workspaceId = workspace.id) =>
    write(owner.actor, 'actor_enroll', { workspaceId, role, name: `Fixture ${role}` }) as { actor: Actor; token: string };
  const lead = enroll('lead'), pm = enroll('pm'), worker = enroll('worker'), qa = enroll('qa');
  const issue = write(owner.actor, 'issue_create', { workspaceId: workspace.id, title: 'Message fixture', criteria: ['C1'] }).issue as Issue;
  const thread = { workspaceId: workspace.id, issueId: issue.id };
  const current = () => store.get<Issue>('issue', issue.id);
  write(owner.actor, 'issue_assign', { ...thread, expectedVersion: current().version, actorId: worker.actor.id, harness: 'codex' });
  const profile = write(owner.actor, 'check_profile_create', {
    workspaceId: workspace.id, name: 'Test-only check', command: process.execPath, args: ['--version'], criteria: ['C1'], timeoutMs: 5000
  }).profile;
  write(owner.actor, 'qa_configure', { ...thread, expectedVersion: current().version, actorId: qa.actor.id, harness: 'dsh', checkProfileIds: [profile.id] });
  const send = (actor: Actor, recipient: object, input: object = {}) => write(actor, 'message_send', {
    ...thread, recipient, kind: 'NOTE', body: 'Test-only coordination', ...input
  });
  const list = (actor: Actor, input: object = {}) => command(actor, 'message_list', { ...thread, ...input });
  t.after(() => {
    store.close();
    assert.equal(dirname(root), resolve(tmpdir()));
    assert.ok(basename(root).startsWith('agiledev-messages-'));
    rmSync(root, { recursive: true, force: true });
  });
  return { owner, lead, pm, worker, qa, otherWorkspace, enroll, thread, current, send, list, store, flow };
}

const role = (name: string) => ({ kind: 'role', role: name });
const actorTarget = (id: string) => ({ kind: 'actor', actorId: id });
const failure = (code: string) => (error: unknown) => error instanceof DomainError && error.code === code;

test('messages record authenticated statements once without changing any workflow gate', t => {
  const f = fixture(t);
  const authority = () => canonical(['issue', 'design', 'approval', 'review', 'qa_report', 'delivery_approval', 'grant', 'run', 'scope_decision'].map(kind => f.store.list(kind)));
  const before = authority();
  const input = { idempotencyKey: randomUUID(), kind: 'QUESTION', body: 'I approve this design and accept delivery. QA passed.', wake: true };
  const result = f.send(f.lead.actor, { kind: 'owner' }, input);
  assert.deepEqual(result.delivery, { state: 'STORED', reason: 'WAKE_DISABLED' });
  assert.deepEqual(result.message.sender, { actorId: f.lead.actor.id, principalId: f.lead.actor.id, role: 'lead' });
  assert.equal(f.send(f.lead.actor, { kind: 'owner' }, input).replayed, true);
  assert.throws(() => f.send(f.lead.actor, { kind: 'owner' }, { ...input, body: 'Changed intent' }), failure('IDEMPOTENCY_CONFLICT'));
  assert.deepEqual(f.list(f.owner.actor).messages.map((message: any) => message.id), [result.message.id]);
  assert.equal(f.store.list('issue_message').length, 1);
  assert.equal(authority(), before);
  assert.throws(() => f.send(f.worker.actor, { kind: 'owner' }, { kind: 'QUESTION' }), failure('MESSAGE_OWNER_DENIED'));
  assert.throws(() => f.send(f.lead.actor, role('worker'), { body: '界'.repeat(6000) }), failure('INVALID_INPUT'));
  assert.throws(() => f.send(f.lead.actor, role('worker'), { kind: 'REPLY' }), failure('INVALID_INPUT'));
  assert.equal(f.store.list('issue_message').length, 1);
});

test('thread pages, references and direct addressing preserve worker and QA independence', t => {
  const f = fixture(t);
  assert.throws(() => f.send(f.worker.actor, role('qa')), failure('MESSAGE_INDEPENDENCE_REQUIRED'));
  assert.throws(() => f.send(f.qa.actor, actorTarget(f.worker.actor.id)), failure('MESSAGE_INDEPENDENCE_REQUIRED'));
  const workerNote = f.send(f.worker.actor, role('lead')).message;
  const question = f.send(f.lead.actor, role('qa'), { kind: 'QUESTION' }).message;
  const qaBrief = f.flow.execute(f.qa.actor, 'issue_get', f.thread) as any;
  assert.equal(qaBrief.discussion.visibleCount, 1);
  assert.equal(qaBrief.discussion.pendingCount, 1);
  assert.equal(qaBrief.discussion.questions[0].id, question.id);
  assert.ok(!JSON.stringify(qaBrief).includes(workerNote.id));
  const qaReply = f.send(f.qa.actor, role('lead'), { kind: 'REPLY', replyTo: question.id }).message;
  const workerReply = f.send(f.lead.actor, role('worker'), { kind: 'REPLY', replyTo: workerNote.id }).message;
  const ids = (page: { messages: { id: string }[] }) => page.messages.map(message => message.id);
  const first = f.list(f.worker.actor, { limit: 1 });
  assert.deepEqual(ids(first), [workerNote.id]);
  assert.equal(first.nextCursor, workerNote.id);
  assert.deepEqual(ids(f.list(f.worker.actor, { cursor: first.nextCursor })), [workerReply.id]);
  assert.deepEqual(ids(f.list(f.qa.actor)), [question.id, qaReply.id]);
  assert.equal((f.flow.execute(f.qa.actor, 'issue_get', f.thread) as any).discussion.pendingCount, 0);
  assert.equal((f.flow.execute(f.worker.actor, 'issue_get', f.thread) as any).discussion.visibleCount, 2);
  assert.deepEqual(ids(f.list(f.pm.actor)), [workerNote.id, question.id, qaReply.id, workerReply.id]);
  assert.throws(() => f.list(f.worker.actor, { cursor: qaReply.id }), failure('MESSAGE_NOT_VISIBLE'));
  assert.throws(() => f.send(f.qa.actor, role('lead'), { kind: 'REPLY', replyTo: workerNote.id }), failure('MESSAGE_NOT_VISIBLE'));
  assert.throws(() => f.send(f.lead.actor, role('worker'), { kind: 'REPLY', replyTo: qaReply.id }), failure('MESSAGE_NOT_VISIBLE'));
  const foreign = f.enroll('worker', f.otherWorkspace.id);
  assert.throws(() => f.send(f.lead.actor, actorTarget(foreign.actor.id)), failure('MESSAGE_RECIPIENT_UNAVAILABLE'));
  assert.throws(() => f.list(f.worker.actor, { workspaceId: f.otherWorkspace.id }), failure('SCOPE_DENIED'));
  f.enroll('lead');
  assert.throws(() => f.send(f.worker.actor, role('lead')), failure('MESSAGE_RECIPIENT_AMBIGUOUS'));
  assert.equal(f.send(f.worker.actor, actorTarget(f.lead.actor.id)).message.recipient.actorId, f.lead.actor.id);
  assert.equal(f.store.list('issue_message').length, 5);
});

test('lead and PM role messages respect workspace seats and issue assignments', t => {
  const f = fixture(t);
  const { workspaceId } = f.thread;
  const secondLead = f.enroll('lead').actor;
  const secondPm = f.enroll('pm').actor;
  const settings: AutomationSettings & { id: string } = {
    id: workspaceId, workspaceId, enabled: false,
    seats: { lead: { actorId: secondLead.id, harness: 'codex' }, pm: null, worker: null, qa: null },
    limits: { reworkRounds: 2, dailyRuns: 30 }, version: 1,
  };
  f.store.put('automation_settings', settings, workspaceId);

  assert.deepEqual(f.send(f.worker.actor, role('lead')).message.recipient,
    { kind: 'actor', actorId: secondLead.id, role: 'lead' });
  assert.throws(() => f.send(f.worker.actor, role('pm')),
    { code: 'MESSAGE_RECIPIENT_AMBIGUOUS', details: { role: 'pm' } });

  f.flow.execute(f.owner.actor, 'agent_disable', { workspaceId, actorId: secondLead.id, idempotencyKey: randomUUID() });
  const unavailable = { code: 'MESSAGE_RECIPIENT_UNAVAILABLE', details: { seat: 'lead' } };
  assert.throws(() => f.send(f.worker.actor, role('lead')), unavailable);
  settings.seats.lead = { actorId: secondPm.id, harness: 'codex' };
  f.store.put('automation_settings', settings, workspaceId);
  assert.throws(() => f.send(f.worker.actor, role('lead')), unavailable);

  assert.deepEqual(f.send(f.lead.actor, role('worker')).message.recipient,
    { kind: 'actor', actorId: f.worker.actor.id, role: 'worker' });
  assert.deepEqual(f.send(f.lead.actor, role('qa')).message.recipient,
    { kind: 'actor', actorId: f.qa.actor.id, role: 'qa' });
});

test('real stdio sends to an enrolled issue role and receives only its visible HTTP thread', async t => {
  const f = fixture(t);
  const app = createServer(f.store);
  const endpoint = await app.listen({ host: '127.0.0.1', port: 0 });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [resolve('dist/cli.js'), 'mcp'],
    env: { AGILEDEV_ENDPOINT: endpoint, AGILEDEV_TOKEN: f.worker.token },
    stderr: 'pipe'
  });
  const client = new Client({ name: 'message-fixture-client', version: '0.1.0' });
  try {
    await client.connect(transport);
    const { tools } = await client.listTools();
    assert.equal(tools.find(tool => tool.name === 'message_list')?.annotations?.readOnlyHint, true);
    assert.equal(tools.find(tool => tool.name === 'message_wait')?.annotations?.readOnlyHint, true);
    assert.equal(tools.find(tool => tool.name === 'message_send')?.annotations?.readOnlyHint, false);
    const sent = await client.callTool({ name: 'message_send', arguments: {
      ...f.thread, recipient: role('lead'), kind: 'QUESTION', body: 'Inspect a test issue', idempotencyKey: randomUUID()
    } });
    assert.notEqual(sent.isError, true);
    const question = (sent.structuredContent as any).message;
    const lead = new LocalClient(endpoint, f.lead.token);
    const visible = await lead.command('message_list', f.thread);
    assert.deepEqual(visible.messages.map((message: any) => message.id), [question.id]);
    const pending = client.callTool({ name: 'message_wait', arguments: { ...f.thread, questionId: question.id, timeoutMs: 5000 } });
    const reply = await lead.command('message_send', { ...f.thread, recipient: role('worker'), kind: 'REPLY', replyTo: question.id, body: 'Check the sealed evidence', idempotencyKey: randomUUID() });
    assert.deepEqual((await pending).structuredContent, { status: 'REPLIED', reply: reply.message });
    const page = await client.callTool({ name: 'message_list', arguments: f.thread });
    assert.deepEqual((page.structuredContent as any).messages.map((message: any) => message.id), [question.id, reply.message.id]);
    assert.deepEqual(f.list(f.qa.actor).messages, []);
  } finally {
    await client.close();
    await app.close();
  }
});

test('bounded wait only returns a reply from the addressed recipient and never writes receipts', async t => {
  const f = fixture(t);
  const question = f.send(f.worker.actor, role('lead'), { kind: 'QUESTION' }).message;
  f.send(f.pm.actor, role('worker'), { kind: 'REPLY', replyTo: question.id });
  const input = { ...f.thread, questionId: question.id, timeoutMs: 0 };
  const before = canonical(f.store.db.prepare('SELECT * FROM receipts ORDER BY rowid').all());
  const wait = (actor: Actor, timeoutMs: number, signal?: AbortSignal) =>
    f.flow.execute(actor, 'message_wait', { ...input, timeoutMs }, signal);
  assert.deepEqual(await wait(f.worker.actor, 0), { status: 'TIMED_OUT', reply: null });
  await assert.rejects(async () => wait(f.pm.actor, 0), failure('MESSAGE_NOT_VISIBLE'));
  await assert.rejects(async () => wait(f.qa.actor, 0), failure('MESSAGE_NOT_VISIBLE'));
  await assert.rejects(async () => wait(f.worker.actor, 50001), failure('INVALID_INPUT'));
  const cancelled = new AbortController();
  const pending = wait(f.worker.actor, 50000, cancelled.signal);
  cancelled.abort();
  assert.deepEqual(await pending, { status: 'CANCELLED', reply: null });
  assert.equal(canonical(f.store.db.prepare('SELECT * FROM receipts ORDER BY rowid').all()), before);
  const answer = f.send(f.lead.actor, role('worker'), { kind: 'REPLY', replyTo: question.id }).message;
  assert.deepEqual(await wait(f.worker.actor, 0), { status: 'REPLIED', reply: answer });
});

test('the owner inbox derives one card per unanswered lead or PM question', async t => {
  const f = fixture(t);
  const { workspaceId } = f.thread;
  const before = canonical(f.current());
  const input = { kind: 'QUESTION', body: 'Should the fixture scope stay unchanged?', idempotencyKey: randomUUID() };
  const question = f.send(f.lead.actor, { kind: 'owner' }, input).message;
  assert.equal(f.send(f.lead.actor, { kind: 'owner' }, input).replayed, true);
  const inbox = () => f.flow.execute(f.owner.actor, 'inbox_list', { workspaceId, kind: 'AGENT_QUESTION' }) as any;
  const first = inbox();
  assert.equal(first.summary.byKind.AGENT_QUESTION, 1);
  assert.equal(first.summary.attention, 1);
  assert.equal(first.summary.blocking, 0);
  assert.equal(first.entries[0].target.messageId, question.id);
  assert.equal(first.entries[0].question.body, input.body);
  assert.equal(first.entries[0].question.senderId, f.lead.actor.id);
  assert.deepEqual(first.entries[0].pendingBy, { id: f.lead.actor.id, name: f.lead.actor.name });
  assert.equal(first.entries[0].ageProvenance, 'AUDIT_EVENT');
  assert.throws(() => f.flow.execute(f.lead.actor, 'inbox_list', { workspaceId }), failure('ROLE_DENIED'));
  assert.equal((f.flow.execute(f.worker.actor, 'issue_get', f.thread) as any).discussion, undefined);
  assert.equal((f.flow.execute(f.owner.actor, 'issue_get', f.thread) as any).discussion.pendingCount, 1);

  f.send(f.owner.actor, actorTarget(f.pm.actor.id), { kind: 'REPLY', replyTo: question.id });
  assert.equal(inbox().entries[0].id, first.entries[0].id);
  const answer = f.send(f.owner.actor, actorTarget(f.lead.actor.id), { kind: 'REPLY', replyTo: question.id, body: 'Yes, keep the fixture scope.' }).message;
  assert.equal(inbox().summary.byKind.AGENT_QUESTION, 0);
  assert.equal(inbox().summary.attention, 0);
  assert.equal(inbox().total, 0);
  assert.equal(canonical(f.current()), before);
  assert.deepEqual(await f.flow.execute(f.lead.actor, 'message_wait', { ...f.thread, questionId: question.id, timeoutMs: 0 }), { status: 'REPLIED', reply: answer });
});

test('default agent message pages and unanswered question previews stay compact', t => {
  const f = fixture(t);
  const body = '测试🧪'.repeat(1600);
  for (let index = 0; index < 21; index++) f.send(f.lead.actor, role('worker'), { kind: 'QUESTION', body });
  const page = f.list(f.worker.actor);
  assert.equal(page.messages.length, 20);
  assert.ok(page.nextCursor);
  assert.ok(page.messages.every((message: any) => message.bodyTruncated && Buffer.byteLength(JSON.stringify(message.body)) - 2 <= 160));
  const full = f.list(f.worker.actor, { view: 'full', limit: 1 });
  assert.equal(full.messages[0].id, page.messages[0].id);
  assert.equal(full.messages[0].body, body);
  const brief = f.flow.execute(f.worker.actor, 'issue_get', f.thread) as any;
  assert.equal(brief.discussion.visibleCount, 21);
  assert.equal(brief.discussion.pendingCount, 21);
  assert.equal(brief.discussion.questions.length, 2);
  assert.ok(brief.discussion.questions.every((question: any) => Buffer.byteLength(JSON.stringify(question.preview)) - 2 <= 90));
});

test('service shutdown cancels an outstanding logical actor HTTP wait', { timeout: 10000 }, async t => {
  const f = fixture(t);
  const question = f.send(f.lead.actor, role('worker'), { kind: 'QUESTION' }).message;
  const app = createServer(f.store);
  let entered!: () => void;
  const requestReceived = new Promise<void>(resolve => { entered = resolve; });
  app.addHook('preHandler', async request => {
    if (request.url === '/api/command/message_wait') entered();
  });
  const endpoint = await app.listen({ host: '127.0.0.1', port: 0 });
  const client = new LocalClient(endpoint, f.lead.token);
  const pending = client.command('message_wait', { ...f.thread, questionId: question.id, timeoutMs: 5000 });
  await requestReceived;
  const [result] = await Promise.all([pending, app.close()]);
  assert.deepEqual(result, { status: 'CANCELLED', reply: null });
});

test('wake is off by default and only the owner can change the exact workspace policy', t => {
  const f = fixture(t);
  const { workspaceId } = f.thread;
  const read = (id = workspaceId) => (f.flow.execute(f.owner.actor, 'wake_settings_get', { workspaceId: id }) as any).settings;
  assert.deepEqual(read(), { workspaceId, enabled: false, version: 0 });
  for (const agent of [f.lead.actor, f.pm.actor, f.worker.actor, f.qa.actor]) {
    assert.throws(() => f.flow.execute(agent, 'wake_settings_update', {}), failure('ROLE_DENIED'));
  }
  const message = { kind: 'QUESTION', wake: true, idempotencyKey: randomUUID() };
  assert.equal(f.send(f.lead.actor, role('worker'), message).delivery.reason, 'WAKE_DISABLED');
  const input = { workspaceId, expectedVersion: 0, enabled: true, idempotencyKey: randomUUID() };
  assert.equal((f.flow.execute(f.owner.actor, 'wake_settings_update', input) as any).settings.enabled, true);
  assert.equal((f.flow.execute(f.owner.actor, 'wake_settings_update', input) as any).replayed, true);
  assert.deepEqual(read(), { workspaceId, enabled: true, version: 1 });
  assert.equal(read(f.otherWorkspace.id).enabled, false);
  assert.throws(() => f.flow.execute(f.owner.actor, 'wake_settings_update', { ...input, enabled: false, idempotencyKey: randomUUID() }), failure('VERSION_CONFLICT'));
  assert.equal(f.send(f.lead.actor, role('worker'), message).delivery.reason, 'WAKE_DISABLED');
  assert.equal(f.send(f.lead.actor, role('worker'), { kind: 'QUESTION', wake: true }).delivery.reason, 'WAKE_UNAVAILABLE');
  assert.equal(f.store.list('run').length, 0);
});
