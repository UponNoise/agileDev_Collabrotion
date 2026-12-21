import { permitsConsultOperation, permitsOperation, permitsSeatRunOperation } from './agent-profiles.js';
import { guide, guideSubject } from './guide.js';
import { DefectRegistry } from './defects.js';
import { IssueMessages } from './messages.js';
import { consultQuestion, updateWakeSettings, wakeSettings, type ConsultAvailability } from './consult.js';
import { activePauses, automatedActor, automationSettings, seatProblems, updateAutomationSettings } from './automation.js';
import type { HarnessVerificationProvider } from './harness-verification.js';
import type { MessageList, MessageSend, MessageWait } from './message-contracts.js';
import { IterationService, iterationIssueView, rejectLegacyIterationWrite } from './iterations.js';
import { isIterationOperation, iterationReadOperations } from './iteration-contracts.js';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { inside } from './paths.js';
export { inside } from './paths.js';
import { Actor, CheckProfile, CheckRun, Design, DomainError, GitAttempt, GitBinding, GitRepositoryEntry, GitSubmission, Grant, Harness, Issue, Operation, Plan, QaReport, Run, RunBase, ScopeDecision, Snapshot, WorkCheckRun, Workspace, harnesses, liveRunStates, ownsIssueExecution, runBaseReasons, schemas } from './contracts.js';
import { canonical, hash, Store } from './store.js';
import { acceptanceDigest, candidateSnapshot, integrationManifest, qaChecksPending, queueQa, validateIntegration, validateQaReport } from './qa-policy.js';
import { githubCommitUrl, inspectGitBinding, normalizeLegacyAttempt, submissionEntries } from './git.js';
import { workspaceView,issueView,runsView } from './web-views.js';
import { currentPlan, isAggregate, planChildren, planCoverage, planScope, validateDependencyGraph } from './planning.js';
import { inScopeChildren, scopeBinding, scopeState, taskScopeHash } from './scope.js';
import { ancestors, ancestorHeldOrAbandoned, descendants, hasAncestorState, issueDepth, MAX_HIERARCHY_DEPTH, rootIssue } from './hierarchy.js';
import { listHandoffs, recordHandoff } from './handoffs.js';
import { InboxPolicy, inboxAgingGaps, inboxList, inboxSettings, updateInboxSettings } from './inbox.js';
import { rejectionContext } from './rejection-context.js';
import { blockerDetail, briefDefect, briefIssue, briefRun, briefText, isPlanningBlocker, issueStatus, waitingParty, type IssueAction } from './issue-brief.js';

import { decideJoinRequest } from './join.js';
import { disableAgent, isDisabled, listAgents, requestRunStop } from './identities.js';
import { verifiedRoles, type GrantRequest, type PairStatus } from './contracts.js';
import { grantRequestLifetimeMs, grantRequestStatus, requestedGrantLifetimeMs } from './grant-requests.js';
import { acceptanceFiles, BUILTIN_RUNNER_PREFIX, copyAcceptanceBack, getCheckProfile, listCheckProfiles, prepareAcceptance, profileApproved, resolveCheckEntry, usesCheckEntry } from './acceptance.js';
import type { ModelCatalogProvider } from './model-catalog.js';
import { readRunTranscript } from './transcript.js';

const readOps = new Set<string>([...iterationReadOperations,'workspace_list', 'catalog_get', 'guide_get', 'agent_list', 'connection_list', 'issue_get', 'design_get', 'issue_list', 'run_get', 'run_list', 'run_transcript_get', 'gap_list', 'event_list','check_profile_list','qa_check_get','work_check_get','evidence_get','ui_workspace','ui_issue','ui_runs','grant_list','grant_request_list','plan_get','integration_get','artifact_read','scope_get','inbox_list','inbox_settings_get','wake_settings_get','automation_get','defect_list','defect_get','message_list','message_wait']);
const unavailablePairs = harnesses.flatMap(harness => verifiedRoles.map((role): PairStatus => ({
  harness, role, status: 'NOT_VERIFIED', reason: 'VERIFICATION_UNAVAILABLE',
  version: null, currentVersion: null, verifiedAt: null, checks: null,
})));
const unavailableVerification: HarnessVerificationProvider = {
  status: (harness, role) => unavailablePairs.find(pair => pair.harness === harness && pair.role === role)!,
  matrix: () => unavailablePairs,
};
function requireRole(actor: Actor, ...allowed: Actor['role'][]) {
  if (!allowed.includes(actor.role)) throw new DomainError('ROLE_DENIED', `Operation requires ${allowed.join(' or ')} authority`, 403);
}
function version(issue: Issue, expected: number) {
  if (issue.version !== expected) throw new DomainError('VERSION_CONFLICT', 'Issue changed; reload before retrying', 409, { currentVersion: issue.version });
}
export class Workflow {
  constructor(
    readonly store: Store,
    readonly now = () => Date.now(),
    private consultAvailable?: ConsultAvailability,
    private dispatchAvailable?: (harness: Harness) => boolean,
    private harnessVerification: HarnessVerificationProvider = unavailableVerification,
    private modelCatalog?: ModelCatalogProvider,
    private runsDir?: string,
  ) {
    store.db.transaction(() => store.list<Workspace>('workspace').forEach(workspace => this.defects().migrate(workspace.id))).immediate();
  }
  consultRun(actor: Actor) {
    if (!actor.runId) return null;
    const run = this.store.get<Run>('run', actor.runId);
    if (run.kind !== 'consult') return null;
    if (run.executionActorId !== actor.id || run.actorId !== actor.principalId || run.state !== 'RUNNING') {
      throw new DomainError('CONSULT_CREDENTIAL_INACTIVE', 'This consult execution is no longer authorized', 403);
    }
    consultQuestion(this.store, run, this.store.get<Issue>('issue', run.issueId));
    return run;
  }
  seatRun(actor: Actor): Extract<Run, { kind: 'lead' | 'pm' }> | null {
    if (!actor.runId) return null;
    const run = this.store.get<Run>('run', actor.runId);
    if (run.kind !== 'lead' && run.kind !== 'pm') return null;
    if (run.executionActorId !== actor.id || run.actorId !== actor.principalId || run.state !== 'RUNNING') {
      throw new DomainError('SEAT_CREDENTIAL_INACTIVE', 'This run is no longer authorized', 403);
    }
    return run;
  }
  execute(actor: Actor, operation: string, input: unknown, signal?: AbortSignal): unknown {
    if (!Object.hasOwn(schemas, operation)) throw new DomainError('UNKNOWN_OPERATION', 'Unknown operation', 404);
    const op = operation as Operation;
    if (!permitsOperation(actor.role, op)) throw new DomainError('ROLE_DENIED', 'Operation is outside this role profile', 403);
    if (this.consultRun(actor) && !permitsConsultOperation(op)) throw new DomainError('ROLE_DENIED', 'Consult credentials can read scoped context and reply to their source question', 403);
    const seat = this.seatRun(actor);
    if (seat && !permitsSeatRunOperation(seat.kind, op)) throw new DomainError('ROLE_DENIED', 'This run can use only the operations of its step', 403);
    if (actor.automation && op !== 'issue_get' && op !== 'work_dispatch') throw new DomainError('ROLE_DENIED', 'Automation can only read briefs and dispatch ready work', 403);
    return this.executeAuthorized(actor, op, input, signal);
  }
  claimReservedWork(actor: Actor, input: unknown): unknown {
    requireRole(actor, 'worker');
    if (this.consultRun(actor)) throw new DomainError('ROLE_DENIED', 'Consult credentials cannot claim implementation work', 403);
    return this.executeAuthorized(actor, 'work_claim', input);
  }
  private executeAuthorized(actor: Actor, op: Operation, input: unknown, signal?: AbortSignal): unknown {
    if (input && typeof input === 'object') {
      if (op === 'issue_update') rejectLegacyIterationWrite(input as Record<string, unknown>);
      if (op === 'plan_apply' && Array.isArray((input as any).tasks)) for (const task of (input as any).tasks) if (task && typeof task === 'object') rejectLegacyIterationWrite(task);
    }
    const parsed = schemas[op].safeParse(input);
    if (!parsed.success) throw new DomainError('INVALID_INPUT', 'Command failed schema validation', 400, parsed.error.flatten());
    const args = parsed.data as Record<string, any>;
    if (readOps.has(op)) return this.read(actor, op, args, signal);
    const digest = hash(canonical({ op, args }));
    return this.store.db.transaction(() => {
      const existing = this.store.db.prepare('SELECT digest,result FROM receipts WHERE actor_id=? AND key=?').get(actor.id, args.idempotencyKey) as { digest: string; result: string } | undefined;
      if (existing) {
        if (op === 'message_send') this.store.issue(actor, args.workspaceId, args.issueId);
        if (existing.digest !== digest) throw new DomainError('IDEMPOTENCY_CONFLICT', 'Key was already used with different input');
        return { ...JSON.parse(existing.result), replayed: true };
      }
      const alreadyDisabled = op === 'agent_disable' && isDisabled(this.store, args.actorId);
      const result = this.mutate(actor, op, args);
      if (alreadyDisabled) return result;
      const receipt = { ...result };
      delete receipt.token;
      this.store.db.prepare('INSERT INTO receipts(actor_id,key,digest,result) VALUES(?,?,?,?)').run(actor.id, args.idempotencyKey, digest, JSON.stringify(receipt));
      return result;
    }).immediate();
  }
  private read(actor: Actor, op: Operation, a: Record<string, any>, signal?: AbortSignal): unknown {
    const s = this.store;
    if (isIterationOperation(op)) return this.iterations().read(actor, op, a);
    if (op === 'message_list') return new IssueMessages(s, this.now).list(actor, a as MessageList);
    if (op === 'message_wait') return new IssueMessages(s, this.now).wait(actor, a as MessageWait, signal);
    if (op === 'workspace_list') return { workspaces: s.list<Workspace>('workspace').filter(w => actor.role === 'human' || actor.workspaceIds.includes(w.id)) };
    if (op === 'catalog_get') {
      if (!this.modelCatalog) return { version: 1, catalogDir: '', updatedAt: new Date(this.now()).toISOString(), harnesses: [] };
      return a.refresh ? this.modelCatalog.refresh() : this.modelCatalog.snapshot();
    }
    if (op === 'guide_get') return guide(guideSubject(actor, actor.runId ? s.get<Run>('run', actor.runId) : undefined), a.topic);
    if (op === 'inbox_list') return inboxList(s, actor, a, this.inboxPolicy(), this.now());
    if (op === 'defect_list') {
      const page = this.defects().list(actor, a as any);
      return actor.role === 'human' || a.view === 'full' ? page : { ...page, defects: page.defects.map(briefDefect) };
    }
    if (op === 'defect_get') return { defect: this.defects().get(actor,a.workspaceId,a.defectId) };
    const workspace = s.workspace(actor, a.workspaceId);
    if (op === 'agent_list') return listAgents(s, workspace.id, { agentRole: a.agentRole, includeDisabled: a.includeDisabled, limit: a.limit, offset: a.offset });
    if (op === 'inbox_settings_get') return { settings: inboxSettings(s,actor,workspace.id) };
    if (op === 'wake_settings_get') return {
      settings: wakeSettings(s, workspace.id),
      modes: harnesses.map(harness => ({ harness, fresh: this.consultAvailable?.(harness) ? 'AVAILABLE' : 'UNVERIFIED', resume: 'UNVERIFIED', queue: 'UNVERIFIED' }))
    };
    if (op === 'automation_get') {
      const settings = automationSettings(s, workspace.id);
      const verification = this.harnessVerification.matrix();
      return { settings, seatProblems: seatProblems(s, workspace.id, settings, (harness, role) => this.harnessVerification.status(harness, role)), verification, pauses: activePauses(s, workspace.id) };
    }
    if (op.startsWith('ui_')) {
      requireRole(actor,'human');
      if (op === 'ui_workspace') return workspaceView(s, workspace, a, issue => this.display(issue), harnesses.filter(harness => !this.dispatchAvailable || this.dispatchAvailable(harness)));
      if (op === 'ui_runs') return runsView(s,workspace.id,a);
      const issue = s.issue(actor,workspace.id,a.issueId);
      return { ...this.read(actor,'issue_get',a) as object,...issueView(s,issue,a) };
    }
    if (op === 'grant_list') {
      requireRole(actor,'human','lead','pm');
      const issue = s.issue(actor,a.workspaceId,a.issueId);
      const grants = s.list<Grant>('grant',a.workspaceId).filter(g => g.issueId === issue.id && (actor.role === 'human' || g.granteeId === actor.id)).reverse();
      return { grants: grants.slice(a.offset,a.offset+a.limit).map(g => ({ ...g,status: this.grantStatus(g,issue) })),total: grants.length,nextOffset: a.offset+a.limit < grants.length ? a.offset+a.limit : null };
    }
    if (op === 'grant_request_list') {
      requireRole(actor,'human','lead','pm');
      const issue = s.issue(actor,a.workspaceId,a.issueId);
      const requests = s.list<GrantRequest>('grant_request',a.workspaceId).filter(request =>
        request.issueId === issue.id && (actor.role === 'human' || request.requesterId === actor.id)).reverse();
      return { requests: requests.slice(a.offset,a.offset+a.limit).map(request => ({ ...request,status: this.grantRequestStatus(request,issue) })),total: requests.length,nextOffset: a.offset+a.limit < requests.length ? a.offset+a.limit : null };
    }
    if (op === 'scope_get') {
      requireRole(actor,'human','lead','pm');
      const issue = s.issue(actor,workspace.id,a.issueId);
      const root = issue.parentId ? s.issue(actor,workspace.id,issue.parentId) : issue;
      const children = planChildren(s,root);
      return { issue: this.display(root),design: this.design(root),scopeHash: this.grantScope(root),children: children.slice(a.offset,a.offset+a.limit).map(i => ({ issue: this.display(i),scopeHash: taskScopeHash(s,i),scope: scopeState(s,i) })),total: children.length,nextOffset: a.offset+a.limit < children.length ? a.offset+a.limit : null };
    }
    if (op === 'plan_get') {
      requireRole(actor,'human','lead','pm');
      const root = s.issue(actor,workspace.id,a.issueId);
      if (root.parentId) throw new DomainError('PARENT_REQUIRED','Decomposition plans belong to top-level requirements');
      const plan = a.planId ? s.get<Plan>('plan',a.planId) : currentPlan(s,root);
      if (plan && (plan.workspaceId !== workspace.id || plan.issueId !== root.id)) throw new DomainError('SCOPE_DENIED','Plan belongs to another requirement',403);
      const coverage = planCoverage(s,root,plan); const rows = coverage.criteria;
      return { issue: this.display(root),plan: !plan ? null : a.view === 'full' ? plan : { id: plan.id,designId: plan.designId,mode: plan.mode,scopeHash: plan.scopeHash,hash: plan.hash,createdAt: plan.createdAt,actorId: plan.actorId,reason: plan.reason },current: plan?.id === root.planId,coverage: { ...coverage,criteria: rows.slice(a.offset,a.offset+a.limit),totalCriteria: rows.length,nextOffset: a.offset+a.limit < rows.length ? a.offset+a.limit : null },...(a.view === 'full' ? { children: planChildren(s,root).map(i => this.display(i)),history: s.list<Plan>('plan',workspace.id).filter(p => p.issueId === root.id).slice(-10).reverse().map(p => ({ id: p.id,mode: p.mode,createdAt: p.createdAt,hash: p.hash })) } : {}) };
    }
    if (op === 'integration_get' || op === 'artifact_read') {
      const issue = s.issue(actor,workspace.id,a.issueId);
      if (op === 'artifact_read' && ['worker','qa'].includes(actor.role) && ((actor.role === 'worker' ? issue.assignee : issue.qaAssignee) !== (actor.principalId ?? actor.id) || (actor.runId && s.get<Run>('run',actor.runId).issueId !== issue.id))) throw new DomainError('SCOPE_DENIED','Artifact content belongs to the assigned execution, not general parent context',403);
      const integrationAccess = () => {
        if (['worker','qa'].includes(actor.role) && (!actor.runId || s.get<Run>('run',actor.runId).issueId !== issue.id || s.get<Run>('run',actor.runId).state !== 'RUNNING')) throw new DomainError('SCOPE_DENIED','Child snapshots require this managed parent integration execution',403);
      };
      if (op === 'integration_get') {
        integrationAccess(); const manifest = integrationManifest(s,issue);
        if (!manifest) throw new DomainError('INTEGRATION_NOT_REQUIRED','This issue is an executable leaf');
        return { manifest: { ...manifest,children: manifest.children.slice(a.offset,a.offset+a.limit) },total: manifest.children.length,nextOffset: a.offset+a.limit < manifest.children.length ? a.offset+a.limit : null };
      }
      const snapshot = s.get<Snapshot>('snapshot',a.snapshotId);
      if (snapshot.workspaceId !== workspace.id) throw new DomainError('SCOPE_DENIED','Snapshot belongs to another workspace',403);
      if (issue.candidate?.snapshotId !== snapshot.id) {
        integrationAccess();
        if (!integrationManifest(s,issue)?.children.some(c => c.snapshotId === snapshot.id && c.issueId === snapshot.issueId && c.candidateId === snapshot.candidateId)) throw new DomainError('SCOPE_DENIED','Snapshot is outside the current issue or accepted integration packet',403);
      }
      const path = a.path.replaceAll('\\','/'); const entry = snapshot.files.find(f => f.path === path);
      if (!entry) throw new DomainError('PATH_DENIED','Read an exact relative file from the sealed manifest',403);
      const bytes = readFileSync(inside(snapshot.root,path));
      if (hash(bytes) !== entry.hash || bytes.length !== entry.bytes) throw new DomainError('EVIDENCE_STALE','Sealed artifact content changed');
      const part = bytes.subarray(a.offset,a.offset+a.limit); let content: string;
      try { content = a.encoding === 'base64' ? part.toString('base64') : new TextDecoder('utf-8',{ fatal: true,ignoreBOM: true }).decode(part); }
      catch { throw new DomainError('ENCODING_INVALID','This byte window is not complete UTF-8; request base64 encoding',400); }
      return { snapshotId: snapshot.id,path,hash: entry.hash,mode: entry.mode,totalBytes: entry.bytes,offset: a.offset,encoding: a.encoding,content,nextOffset: a.offset+part.length < bytes.length ? a.offset+part.length : null };
    }
    if (op === 'check_profile_list') return { profiles: listCheckProfiles(s,a.workspaceId) };
    if (op === 'work_check_get') {
      const check = s.get<WorkCheckRun>('work_check',a.checkId);
      s.issue(actor,a.workspaceId,check.issueId);
      if (check.workspaceId !== a.workspaceId) throw new DomainError('SCOPE_DENIED','Check belongs to another workspace',403);
      if (actor.role === 'worker' && check.runId !== actor.runId) throw new DomainError('SCOPE_DENIED','Check belongs to another execution',403);
      return { check };
    }
    if (op === 'qa_check_get') {
      const check = s.get<CheckRun>('check',a.checkId); s.issue(actor,a.workspaceId,check.issueId);
      if (check.workspaceId !== a.workspaceId || (actor.role === 'qa' && check.runId !== actor.runId && check.actorId !== actor.id)) throw new DomainError('SCOPE_DENIED','Check belongs to another QA execution',403);
      return { check };
    }
    if (op === 'connection_list') {
      requireRole(actor, 'human', 'lead', 'pm');
      return { connections: s.list('connection', a.workspaceId) };
    }
    if (op === 'design_get') {
      const issue = s.issue(actor, workspace.id, a.issueId);
      const root = rootIssue(s, issue);
      const designId = a.designId ?? root.designId;
      const design = designId ? s.get<Design>('design', designId) : null;
      if (design && design.issueId !== root.id) {
        throw new DomainError('SCOPE_DENIED', 'Design belongs to another requirement', 403);
      }
      const rows = s.db.prepare(`
        SELECT a.data FROM records a
        JOIN records d ON d.kind = 'design' AND d.id = json_extract(a.data, '$.designId')
          AND d.workspace_id = a.workspace_id
        WHERE a.kind = 'approval' AND a.workspace_id = ? AND json_extract(d.data, '$.issueId') = ?
        ORDER BY a.rowid DESC LIMIT ? OFFSET ?
      `).all(workspace.id, root.id, a.limit + 1, a.offset) as { data: string }[];
      return {
        issueId: issue.id,
        requirementId: root.id,
        design,
        current: !!design && design.id === root.designId,
        decisions: rows.slice(0, a.limit).map(row => JSON.parse(row.data)),
        nextOffset: rows.length > a.limit ? a.offset + a.limit : null
      };
    }
    if (op === 'evidence_get' && ['design_decision','delivery_decision'].includes(a.kind)) {
      const issue = s.issue(actor, workspace.id, a.issueId);
      const kind = a.kind === 'design_decision' ? 'approval' : 'delivery_approval';
      const row = s.db.prepare('SELECT data FROM records WHERE kind = ? AND id = ? AND workspace_id = ?')
        .get(kind, a.evidenceId, workspace.id) as { data: string } | undefined;
      if (!row) throw new DomainError('NOT_FOUND', 'Decision evidence not found', 404);
      const evidence = JSON.parse(row.data);
      const issueId = kind === 'approval' ? s.get<Design>('design', evidence.designId).issueId : evidence.issueId;
      if (issueId !== issue.id) throw new DomainError('SCOPE_DENIED', 'Decision belongs to another issue', 403);
      return { evidence };
    }
    if (op === 'issue_get') {
      const issue = s.issue(actor, a.workspaceId, a.issueId);
      return this.issuePacket(actor, issue, workspace, actor.role === 'human' || a.view === 'full');
    }
    if (op === 'evidence_get') {
      const issue = s.issue(actor,a.workspaceId,a.issueId); const evidence = s.get<any>(a.kind,a.evidenceId);
      const bindingAllowed = a.kind === 'git_binding' && (s.get<Workspace>('workspace',a.workspaceId).gitBindingId === evidence.id || (issue.gitSubmissionId && s.get<GitSubmission>('git_submission',issue.gitSubmissionId).bindingId === evidence.id));
      const childScopeAllowed = a.kind === 'scope_decision' && evidence.childId === issue.id && evidence.issueId === issue.parentId;
      if ((!bindingAllowed && !childScopeAllowed && evidence.issueId !== a.issueId) || (evidence.workspaceId && evidence.workspaceId !== a.workspaceId)) throw new DomainError('SCOPE_DENIED','Evidence belongs to another issue',403);
      return { evidence: a.kind === 'qa_report' ? new IssueMessages(s).reportView(actor, evidence as QaReport) : evidence };
    }
    const issues = s.list<Issue>('issue', a.workspaceId).filter(i => !['worker','qa'].includes(actor.role) || ((actor.role === 'worker' ? i.assignee : i.qaAssignee) === (actor.principalId ?? actor.id) && (!actor.runId || s.get<Run>('run', actor.runId).issueId === i.id)));
    if (op === 'issue_list') {
      const filtered = issues.filter(i => !a.state || i.state === a.state);
      const full = actor.role === 'human' || a.view === 'full';
      return { issues: filtered.slice(a.offset, a.offset + a.limit).map(i => full ? this.display(i) : briefIssue(i, this.issueTitle(i))), total: filtered.length, nextOffset: a.offset + a.limit < filtered.length ? a.offset + a.limit : null };
    }
    if (op === 'gap_list') return { gaps: [...issues.filter(i => !['DONE','ABANDONED'].includes(i.state)).flatMap(i => [...new Set([...this.readiness(i).blocking,...(i.state === 'USER_ACCEPTANCE' ? this.closureBlockers(i) : [])])].map(code => ({ issueId: i.id, key: i.key, code, severity: 'blocking' })).concat(i.plannedStart ? [] : [{ issueId: i.id, key: i.key, code: 'SCHEDULE_UNSET', severity: 'advisory' }] )),...inboxAgingGaps(s,actor,workspace.id,this.inboxPolicy(),this.now(),new Set(issues.map(issue => issue.id))),...this.iterations().gaps(actor,workspace.id),...this.defects().gaps(actor,workspace.id)] };
    if (op === 'event_list') {
      requireRole(actor, 'human', 'lead', 'pm');
      return { events: s.db.prepare('SELECT sequence,actor_id AS actorId,operation,target_id AS targetId,data,at FROM events WHERE workspace_id=? AND sequence>? ORDER BY sequence LIMIT ?').all(a.workspaceId, a.after, a.limit).map((r: any) => ({ ...r, data: JSON.parse(r.data) })) };
    }
    const runs = s.list<Run>('run', a.workspaceId).filter(r => !['worker','qa'].includes(actor.role) || (r.actorId === (actor.principalId ?? actor.id) && (!actor.runId || r.id === actor.runId)));
    if (op === 'run_list') {
      const page = runs.slice(-a.limit).reverse();
      return { runs: actor.role === 'human' || a.view === 'full' ? page : page.map(briefRun) };
    }
    const run = runs.find(r => r.id === a.runId);
    if (!run) throw new DomainError('NOT_FOUND', 'Run not found', 404);
    if (op === 'run_transcript_get') {
      return readRunTranscript(run, { runsDir: this.runsDir, offset: a.offset, limit: a.limit });
    }
    return { run };
  }
  private iterations() { return new IterationService(this.store, this.now); }
  private defects() {
    return new DefectRegistry(this.store, {
      deliveryDigest: issue => acceptanceDigest(this.store,issue),
      reopen: (actor,issue,reason) => { this.mutate(actor,'issue_transition',{ workspaceId: issue.workspaceId,issueId: issue.id,expectedVersion: issue.version,action: 'reopen',reason }); },
      createRequirement: (actor,issue,input) => this.mutate(actor,'issue_create',{ workspaceId: issue.workspaceId,...input }).issue as Issue
    },this.now);
  }
  private issueTitle(issue: Issue) {
    return issue.parentId ? `${this.store.get<Issue>('issue', issue.parentId).title}——${issue.title}` : issue.title;
  }
  private display(issue: Issue) {
    const title = this.issueTitle(issue);
    const scope = issue.parentId ? scopeState(this.store,issue) : null;
    return { ...iterationIssueView(issue), title, titleSuffix: issue.title, url: `/w/${issue.workspaceId}/issues/${issue.id}`,...(scope ? { scope: { status: scope.status,decisionId: scope.decision?.id ?? null,action: scope.decision?.action ?? null,blocking: scope.blocking } } : {}) };
  }
  private issuePacket(actor: Actor, issue: Issue, workspace: Workspace, full: boolean) {
    const s = this.store;
    const root = rootIssue(s, issue);
    const design = this.design(issue);
    const decisionRow = design ? s.db.prepare(`
      SELECT data FROM records
      WHERE kind = 'approval' AND workspace_id = ? AND json_extract(data, '$.designId') = ?
      ORDER BY rowid DESC LIMIT 1
    `).get(workspace.id, design.id) as { data: string } | undefined : undefined;
    const decision = decisionRow ? JSON.parse(decisionRow.data) as { id: string; decision: string; reason?: string } : null;
    const designBrief = design ? {
      id: design.id, status: design.status, hash: design.hash, bytes: Buffer.byteLength(design.content),
      decision: decision ? { id: decision.id, decision: decision.decision, reason: decision.reason ?? null } : null
    } : null;
    const readiness = this.readiness(issue);
    const atAcceptance = issue.state === 'USER_ACCEPTANCE';
    const registry = this.defects();
    const decisionRisks = actor.role === 'human' && atAcceptance ? registry.visibleDecisionRisks(issue) : undefined;
    const designRisks = actor.role === 'human' && design?.status === 'IN_REVIEW'
      ? registry.visibleDecisionRisks(root) : undefined;
    let deliveryDigest: string | null = null;
    if (atAcceptance) { try { deliveryDigest = acceptanceDigest(s, issue); } catch {} }
    const submission = issue.gitSubmissionId ? s.get<GitSubmission>('git_submission', issue.gitSubmissionId) : null;
    const closureBlocked = atAcceptance ? this.closureBlockers(issue) : [];
    const executionRecovery = { required: this.unmanagedWork(issue), fence: issue.fence, candidateId: issue.candidate?.id ?? null };
    const activeRun = s.list<Run>('run', workspace.id).find(run =>
      run.issueId === issue.id && ownsIssueExecution(run));
    const qaChecks = activeRun?.kind === 'qa' && issue.state === 'QA_TEST'
      ? s.list<CheckRun>('check', workspace.id).filter(check => check.runId === activeRun.id) : [];
    const codes = atAcceptance
      ? closureBlocked
      : ['DONE','ABANDONED'].includes(issue.state) ? [] : readiness.blocking;
    const blockers = (qaChecksPending(qaChecks) ? ['CHECKS_PENDING', ...codes] : codes).map(code => {
      const designBlocker = ['DESIGN_APPROVAL_REQUIRED','DESIGN_SCOPE_STALE','DESIGN_BINDING_STALE','SCOPE_REVISION_REQUIRED'].includes(code);
      const detail = blockerDetail(code, designBlocker || isPlanningBlocker(code) ? root.id : issue.id,
        submission?.errorCode === code && ['FAILED','UNAVAILABLE'].includes(submission.state));
      if (code === 'ANCESTOR_BLOCKED' && issue.parentId) return { ...detail, subjects: [root.id] };
      if (code === 'ON_HOLD' && issue.parentId && root.state === 'ON_HOLD') {
        return { ...detail, subjects: issue.state === 'ON_HOLD' ? [issue.id, root.id] : [root.id] };
      }
      if (code !== 'DESIGN_APPROVAL_REQUIRED' || design?.status === 'IN_REVIEW') return detail;
      return { ...detail, message: 'Prepare the current design for human review.', remedy: {
        role: 'lead' as const, operation: design ? 'design_submit' as const : 'design_set' as const
      } };
    });
    const consult = this.consultRun(actor);
    const seat = this.seatRun(actor);
    const nextActions = this.nextActions(actor, issue, workspace, design, activeRun,
      readiness.blocking, deliveryDigest, closureBlocked, submission, qaChecks, decisionRisks?.hash ?? designRisks?.hash);
    if (consult) nextActions.splice(0, nextActions.length, ...nextActions.filter(action => permitsConsultOperation(action.operation)));
    if (seat) nextActions.splice(0, nextActions.length, ...nextActions.filter(action => permitsSeatRunOperation(seat.kind, action.operation)));
    if (actor.automation) nextActions.splice(0, nextActions.length, ...nextActions.filter(action => action.operation === 'work_dispatch'));
    const waitingOn = waitingParty(issue, design, activeRun, blockers, nextActions.length > 0);
    if (!consult && !actor.automation && permitsOperation(actor.role, 'defect_propose')) {
      nextActions.push({ operation: 'defect_propose', args: { workspaceId: workspace.id, issueId: issue.id, expectedVersion: issue.version } });
    }
    const rejection = rejectionContext(s, issue);
    const lastRejection = rejection ? {
      stage: rejection.stage, at: rejection.at, reason: rejection.reason,
      findingCount: rejection.findingCount, evidenceKind: rejection.evidenceKind, evidenceId: rejection.evidenceId,
      candidateId: rejection.candidateId
    } : null;
    const status = issue.state === 'NOT_STARTED' && activeRun?.state === 'QUEUED'
      ? 'Managed dispatch is queued.' : issueStatus(issue, readiness.ready && !activeRun);
    const messages = new IssueMessages(s).summary(actor, issue);
    const discussion = messages ? {
      visibleCount: messages.visibleCount,
      pendingCount: messages.pendingCount,
      questions: messages.questions.map(question => ({
        id: question.id, senderId: question.sender.principalId, senderRole: question.sender.role,
        preview: briefText(question.body, 90)
      }))
    } : null;
    if (!full) {
      const defectCounts = s.db.prepare(`
        SELECT
          count(CASE WHEN json_extract(data, '$.state') = 'OPEN' THEN 1 END) AS open,
          count(CASE WHEN json_extract(data, '$.state') = 'PROPOSED' THEN 1 END) AS proposed,
          count(CASE WHEN json_extract(data, '$.state') = 'OPEN'
            AND json_extract(data, '$.severity') IN ('BLOCKER', 'MAJOR') THEN 1 END) AS blocking
        FROM records WHERE kind = 'defect' AND workspace_id = ? AND json_extract(data, '$.issueId') = ?
      `).get(workspace.id, issue.id) as { open: number; proposed: number; blocking: number };
      const topBlocking = s.db.prepare(`
        SELECT id, json_extract(data, '$.severity') AS severity
        FROM records
        WHERE kind = 'defect' AND workspace_id = ? AND json_extract(data, '$.issueId') = ?
          AND json_extract(data, '$.state') = 'OPEN' AND json_extract(data, '$.severity') IN ('BLOCKER', 'MAJOR')
        ORDER BY CASE severity WHEN 'BLOCKER' THEN 0 ELSE 1 END, rowid
        LIMIT 2
      `).all(workspace.id, issue.id) as { id: string; severity: 'BLOCKER' | 'MAJOR' }[];
      const shorten = (reason: string | null) => reason === null ? null : briefText(reason, 110);
      const brief = {
        issue: briefIssue(issue, this.issueTitle(issue)),
        status, blockers: blockers.slice(0, 3), blockerCount: blockers.length, nextActions, waitingOn, executionRecovery,
        design: designBrief?.decision
          ? { ...designBrief, decision: { ...designBrief.decision, reason: shorten(designBrief.decision.reason) } }
          : designBrief,
        lastRejection: lastRejection ? { stage: lastRejection.stage, at: lastRejection.at, reason: shorten(lastRejection.reason), findingCount: lastRejection.findingCount, evidenceKind: lastRejection.evidenceKind, evidenceId: lastRejection.evidenceId } : null,
        defects: {
          ...defectCounts, topBlocking,
          expand: { operation: 'defect_list', args: { workspaceId: workspace.id, issueId: issue.id } }
        },
        ...(discussion ? { discussion } : {}),
        view: 'summary' as const
      };
      const exceedsBudget = () => Buffer.byteLength(JSON.stringify(brief)) > 1990;
      for (const entries of [brief.blockers, topBlocking, discussion?.questions ?? []]) {
        while (entries.length > 1 && exceedsBudget()) entries.pop();
      }
      if (discussion && exceedsBudget()) discussion.questions.length = 0;
      return brief;
    }
    const git = submission ? (() => {
      const entries = submissionEntries(submission);
      const round = s.list<GitAttempt>('git_attempt', issue.workspaceId)
        .filter(a => a.submissionId === submission.id && a.attempt === submission.attempt)
        .map(a => normalizeLegacyAttempt(a, submission));
      return { ...submission, entries: entries.map((entry, entryIndex) => ({
        ...entry, attempt: round.find(a => a.entryIndex === entryIndex) ?? null
      })) };
    })() : null;
    const coverage = isAggregate(s, root) ? planCoverage(s, root) : null;
    return {
      issue: this.display(issue), iteration: this.iterations().packet(actor, issue), readiness,
      status, blockers, blockerCount: blockers.length, nextActions, waitingOn, design: designBrief, lastRejection,
      defects: { observation: registry.observe(issue), decisionSet: registry.confirmedSet(actor, workspace.id, issue.id) },
      executionRecovery,
      deliveryDigest, git, closureBlocked, view: 'full' as const,
      handoffs: listHandoffs(s, workspace.id, issue.id),
      ...(discussion ? { discussion } : {}),
      ...(decisionRisks ? { decisionRisks } : {}),
      ...(designRisks ? { designRisks } : {}),
      planning: coverage ? { planId: root.planId ?? null, ready: coverage.ready, status: coverage.status, blocking: coverage.blocking, children: coverage.children } : null,
      ...(['human','lead','pm'].includes(actor.role) ? { authorizationScopeHash: this.grantScope(issue) } : {})
    };
  }
  private nextActions(actor: Actor, issue: Issue, workspace: Workspace, design: Design | null, activeRun: Run | undefined, blocking: string[], digest: string | null, closureBlocked: string[], submission: GitSubmission | null, qaChecks: CheckRun[], riskHash?: string) {
    const actions: IssueAction[] = [];
    const ready = !blocking.length;
    const { workspaceId, id: issueId, version: expectedVersion, scopeRevision, fence, candidate } = issue;
    const target = { workspaceId, issueId, expectedVersion };
    const offer = (operation: Operation, args: Record<string, unknown> = {}, scoped: Record<string, unknown> = target) => {
      if (permitsOperation(actor.role, operation)) actions.push({ operation, args: { ...scoped, ...args } });
    };
    if (activeRun?.state === 'UNCERTAIN') {
      offer('run_reconcile', { runId: activeRun.id, expectedVersion: activeRun.version }, { workspaceId });
      return actions;
    }
    if (this.unmanagedWork(issue)) {
      if (issue.state !== 'DONE' && !activeRun) offer('work_reconcile', { fence, candidateId: candidate?.id ?? null });
      return actions;
    }
    if ((actor.role === 'lead' || actor.role === 'pm') && !actor.runId && issue.state !== 'DONE' && issue.state !== 'ABANDONED') {
      const grant = this.store.list<Grant>('grant', workspaceId).find(item => item.issueId === issueId &&
        item.granteeId === actor.id && item.action === 'abandon' && this.grantStatus(item, issue) === 'AVAILABLE');
      if (grant) offer('issue_transition', { action: 'abandon', grantId: grant.id });
    }
    if (issue.state === 'DONE' || issue.state === 'ABANDONED' || issue.state === 'ON_HOLD') return actions;

    if (!activeRun && !issue.parentId && design?.status !== 'APPROVED') {
      if (design?.status === 'IN_REVIEW') {
        if (riskHash) offer('design_decide', { designId: design.id, designHash: design.hash, riskHash });
      } else {
        offer('design_set');
        if (design) offer('design_submit');
      }
    }
    if (!activeRun && !issue.parentId && design?.status === 'APPROVED' && blocking.some(isPlanningBlocker)) offer('plan_apply', { designId: design.id, expectedPlanId: issue.planId ?? null });
    if (!activeRun && design?.status === 'APPROVED' && blocking.some(code => code === 'ASSIGNEE_REQUIRED' || code === 'ASSIGNEE_DISABLED') && this.assignable(issue)) offer('issue_assign');
    if (!activeRun && ready && design && (issue.state === 'NOT_STARTED' || issue.state.endsWith('_REJECTED') || this.integrationIdle(issue))) {
      offer('work_dispatch', { designId: design.id, scopeRevision });
    }
    if (issue.state === 'IN_PROGRESS' && actor.role === 'worker' && issue.lease?.actorId === actor.id && issue.lease.expiresAt > this.now() && this.readiness(issue, false).ready) {
      let run: Run | undefined;
      try { run = this.implementationRun(actor, issue, ['RUNNING']); }
      catch (error) { if (!(error instanceof DomainError)) throw error; }
      if (run) {
        offer('work_heartbeat', { fence });
        const checks = this.store.list<WorkCheckRun>('work_check', workspaceId).filter(check => check.runId === run.id);
        if (!checks.some(check => ['QUEUED','RUNNING','UNCERTAIN'].includes(check.state))) {
          const profile = listCheckProfiles(this.store, workspaceId).find(profile => profileApproved(profile) && !usesCheckEntry(profile));
          if (profile) offer('work_check_run', { fence, profileId: profile.id });
        }
        const check = checks.at(-1);
        if (check) offer('work_check_get', { checkId: check.id }, { workspaceId });
        if (run.providerSessionId) offer('work_submit', { fence });
      }
    }
    if (issue.state === 'LEAD_REVIEW' && candidate?.snapshotId && candidate.sessionId !== actor.sessionId && !activeRun) {
      offer('review_submit', { candidateId: candidate.id });
    }
    if (issue.state === 'QA_TEST' && !activeRun && this.qaConfigurable(issue)) offer('qa_configure');
    if (issue.state === 'QA_TEST' && actor.role === 'qa' && candidate?.snapshotId && activeRun?.kind === 'qa' &&
        activeRun.state === 'RUNNING' && activeRun.id === actor.runId && activeRun.executionActorId === actor.id &&
        activeRun.snapshotId === candidate.snapshotId && activeRun.candidateId === candidate.id && issue.qaAssignee === actor.principalId) {
      const checks = qaChecks.filter(check => check.actorId === actor.id && check.snapshotId === candidate.snapshotId);
      const profileId = activeRun.checkProfileIds?.find(id => !checks.some(check =>
        check.profileId === id && ['QUEUED','RUNNING','PASSED'].includes(check.state)));
      if (profileId) offer('qa_check_run', { profileId });
      const check = checks.at(-1);
      if (check) offer('qa_check_get', { checkId: check.id }, { workspaceId });
      if (!qaChecksPending(qaChecks)) offer('qa_report_submit', { candidateId: candidate.id });
    }
    if (issue.state === 'USER_ACCEPTANCE' && candidate?.snapshotId) {
      if (digest && riskHash) offer('delivery_decide', { candidateId: candidate.id, digest, riskHash });
      const gitRequired = (issue.artifactMode ?? (workspace.commonDir && workspace.gitBindingId ? 'git' : 'artifact')) === 'git';
      if (gitRequired && workspace.gitBindingId) {
        offer('git_submit', { candidateId: candidate.id });
        if (submission?.candidateId === candidate.id && submission.snapshotId === candidate.snapshotId &&
            submission.bindingId === workspace.gitBindingId && ['FAILED','UNAVAILABLE'].includes(submission.state)) {
          offer('git_retry', { submissionId: submission.id });
        }
      }
      if (!closureBlocked.length) offer('delivery_complete');
      else if ((actor.role === 'lead' || actor.role === 'pm') && !actor.runId &&
          closureBlocked.every(code => code === 'HUMAN_ACCEPTANCE_REQUIRED' || code === 'MINOR_ACKNOWLEDGEMENT_REQUIRED')) {
        const grant = this.store.list<Grant>('grant', workspaceId).find(item => item.issueId === issueId &&
          item.granteeId === actor.id && item.action === 'complete' && this.grantStatus(item, issue) === 'AVAILABLE');
        if (grant) offer('delivery_complete', { grantId: grant.id });
      }
    }
    return actions;
  }
  design(issue: Issue): Design | null {
    const root = rootIssue(this.store, issue);
    return root.designId ? this.store.get<Design>('design', root.designId) : null;
  }
  private inboxPolicy(): InboxPolicy {
    return {
      delivery: issue => {
        try {
          const { digest, blockers, unacknowledgedMinors } = this.closureAssessment(issue);
          return { digest, accepted: !!digest && !blockers.some(code =>
            code === 'HUMAN_ACCEPTANCE_REQUIRED' || code === 'MINOR_ACKNOWLEDGEMENT_REQUIRED'), blockers, unacknowledgedMinors };
        }
        catch (error) { return { digest: null,accepted: false,blockers: [error instanceof DomainError ? error.code : 'EVIDENCE_STALE'] }; }
      },
      unmanaged: issue => this.unmanagedWork(issue),
      confirmable: issue => this.defects().confirmationObservation(issue) !== null,
      grantScope: issue => this.grantScope(issue)
    };
  }
  readiness(i: Issue, admission = true) {
    const blocking: string[] = [];
    if (this.unmanagedWork(i)) blocking.push('UNMANAGED_EXECUTION');
    if (this.defects().needsScopeRevision(i)) blocking.push('SCOPE_REVISION_REQUIRED');
    if (i.lease && i.lease.expiresAt <= this.now()) blocking.push('LEASE_EXPIRED');
    const workspace = this.store.get<Workspace>('workspace',i.workspaceId); const root = rootIssue(this.store, i);
    if (i.artifactMode !== 'artifact' && root.designBindingId && root.designBindingId !== workspace.gitBindingId) blocking.push('DESIGN_BINDING_STALE');
    if (this.design(i)?.status !== 'APPROVED') blocking.push('DESIGN_APPROVAL_REQUIRED');
    if (!i.assignee) blocking.push('ASSIGNEE_REQUIRED');
    else if (isDisabled(this.store, i.assignee)) blocking.push('ASSIGNEE_DISABLED');
    if (admission && i.harness && this.dispatchAvailable && !this.dispatchAvailable(i.harness)) blocking.push('HARNESS_NOT_VERIFIED');
    if (!i.criteria.length) blocking.push('CRITERIA_REQUIRED');
    if (!i.description.trim()) blocking.push('SCOPE_REQUIRED');
    if (i.state === 'ON_HOLD' || hasAncestorState(this.store, i, 'ON_HOLD')) blocking.push('ON_HOLD');
    if (i.dependencies.some(id => this.store.get<Issue>('issue', id).state !== 'DONE')) blocking.push('DEPENDENCY_BLOCKED');
    const moduleOwned = Boolean(i.parentId && i.assignee);
    if (!moduleOwned && inScopeChildren(this.store,i).some(child => child.state !== 'DONE')) blocking.push('CHILDREN_INCOMPLETE');
    if (i.parentId) { const scope = scopeState(this.store,i); if (scope.status === 'EXCLUDED') blocking.push('SCOPE_EXCLUDED'); blocking.push(...scope.blocking); }
    const d = this.design(i);
    if (d && d.requirementDescription !== root.description) blocking.push('DESIGN_SCOPE_STALE');
    if (d && i.criteria.some(c => !d.criteria.includes(c))) blocking.push('CRITERIA_UNMAPPED');
    if (admission && isAggregate(this.store,root)) blocking.push(...planCoverage(this.store,root).blocking);
    return { ready: blocking.length === 0, blocking: [...new Set(blocking)] };
  }
  private save(actor: Actor, op: string, i: Issue, data: unknown = {}, bumpVersion = true) {
    const before = this.store.get<Issue>('issue', i.id);
    if (op !== 'work_reconcile' && (this.unmanagedWork(before) || this.unmanagedWork(i))) i.unmanagedExecution = true;
    if (bumpVersion) i.version++;
    this.store.put('issue', i, i.workspaceId);
    const changes = Object.fromEntries(Object.entries(i).filter(([key, value]) => canonical(value) !== canonical((before as any)[key])).map(([key, value]) => [key, { before: (before as any)[key], after: value }]));
    this.store.event(i.workspaceId, actor, op, i.id, { version: i.version, state: i.state, stage: i.stage, changes, ...data as object });
    return { issue: this.display(i) };
  }
  private invalidate(i: Issue) {
    if (i.candidate) this.store.put('candidate',i.candidate,i.workspaceId);
    i.candidate = null; i.initialReview = null; i.qaReview = null; i.finalReview = null; i.lease = null; i.stage = null; i.acceptedDigest = undefined; i.gitSubmissionId = undefined;
    if (i.state === 'ON_HOLD') i.savedState = { state: 'NOT_STARTED',stage: null };
    else if (!['NOT_STARTED', 'ABANDONED'].includes(i.state)) i.state = 'NOT_STARTED';
  }
  private unmanagedWork(issue: Issue) {
    if (issue.unmanagedExecution || issue.candidate && !issue.candidate.runId) return true;
    if (!issue.lease) return false;
    try { return !this.store.get<Actor>('actor',issue.lease.actorId).runId; }
    catch { return true; }
  }
  private requireExecutionBinding(actor: Actor): asserts actor is Actor & { runId: string; principalId: string } {
    if (!actor.runId || !actor.principalId) throw new DomainError('EXECUTION_BINDING_REQUIRED','Ask the lead or PM to dispatch a managed isolated execution; logical worker credentials cannot claim or submit');
  }
  private implementationRun(actor: Actor, issue: Issue, allowed: Run['state'][]) {
    this.requireExecutionBinding(actor);
    const run = this.store.get<Run>('run',actor.runId);
    if (run.workspaceId !== issue.workspaceId || run.issueId !== issue.id || (run.kind === 'qa' || run.kind === 'consult') || run.executionActorId !== actor.id || run.actorId !== actor.principalId || issue.assignee !== actor.principalId || run.harness !== issue.harness || !run.coordinatorId) throw new DomainError('EXECUTION_BINDING_REQUIRED','Worker identity, assignment and harness must match this reserved implementation run');
    if (!allowed.includes(run.state) || run.scopeRevision !== issue.scopeRevision || run.designId !== this.design(issue)?.id) throw new DomainError('RUN_UNCERTAIN','The execution is not active at the current approved scope');
    if (this.store.list<Run>('run',issue.workspaceId).some(r => r.issueId === issue.id && r.id !== run.id && ownsIssueExecution(r))) throw new DomainError('RUN_EXISTS','Reconcile competing live execution before acquiring or extending ownership');
    if (!run.executionRoot || !isAbsolute(run.executionRoot) || !existsSync(run.executionRoot) || !statSync(run.executionRoot).isDirectory()) throw new DomainError('EXECUTION_ROOT_INVALID','A prepared isolated execution directory is required');
    const source = realpathSync(this.store.get<Workspace>('workspace',issue.workspaceId).root);
    const root = realpathSync(run.executionRoot); const rel = relative(source,root);
    if (root !== run.executionRoot || !rel || !isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`)) throw new DomainError('EXECUTION_ROOT_INVALID','The execution directory must retain its prepared identity outside the source workspace');
    return run;
  }
  private reworkBase(issue: Issue, workspace: Workspace, start: 'candidate' | 'workspace'): RunBase {
    const none = (reason: typeof runBaseReasons[number]): RunBase => ({ kind: 'workspace', reason });
    const find = <T,>(kind: string, id: string | undefined) => { if (!id) return undefined; try { return this.store.get<T>(kind, id); } catch { return undefined; } };
    const rejection = rejectionContext(this.store, issue);
    const returned = issue.candidate ? rejection?.candidateId === issue.candidate.id : issue.state.endsWith('_REJECTED');
    if (!returned) return none('NOT_REJECTED');
    if (start === 'workspace') return none('REQUESTED');
    const candidate = issue.candidate;
    if (!candidate) return none('NO_CANDIDATE');
    if (!candidate.snapshotId) return none('NOT_SEALED');
    if (candidate.designId !== this.design(issue)?.id) return none('DESIGN_CHANGED');
    const produced = find<Run>('run', candidate.runId);
    if (!produced || produced.scopeRevision !== issue.scopeRevision) return none('SCOPE_CHANGED');
    const snapshot = find<Snapshot>('snapshot', candidate.snapshotId);
    if (!snapshot) return none('NOT_SEALED');
    const git = !!workspace.commonDir; const baseSha = candidate.baseSha ?? produced.baseSha;
    if (snapshot.files.some(f => !!f.blob !== git) || (git && !baseSha)) return none('ARTIFACT_MODE');
    return { kind: 'candidate', candidateId: candidate.id, snapshotId: snapshot.id, ...(baseSha ? { baseSha } : {}) };
  }
  private draftDesign(actor: Actor, issue: Issue, input: { content?: string; humanSummary?: string; agentSpec?: string; testPlan?: string }, criteria: string[]) {
    const workspace = this.store.get<Workspace>('workspace',issue.workspaceId);
    issue.designBindingId = issue.artifactMode === 'artifact' ? undefined : workspace.gitBindingId;
    const normalized = [...new Set(criteria)];
    const humanSummary = input.humanSummary?.trim() ? input.humanSummary : undefined;
    const agentSpec = input.agentSpec?.trim() ? input.agentSpec : undefined;
    const testPlan = input.testPlan?.trim() ? input.testPlan : undefined;
    const content = input.content ?? (humanSummary && agentSpec ? `${humanSummary}\n\n---\n\n${agentSpec}` : humanSummary ?? '');
    const hashInput = {
      content,
      ...(humanSummary !== undefined ? { humanSummary } : {}),
      ...(agentSpec !== undefined ? { agentSpec } : {}),
      ...(testPlan !== undefined ? { testPlan } : {}),
      criteria: normalized,
      requirementDescription: issue.description,
      artifactMode: issue.artifactMode,
      artifactReason: issue.artifactReason,
      gitBindingId: issue.designBindingId
    };
    const design: Design = {
      id: randomUUID(),
      issueId: issue.id,
      content,
      ...(humanSummary !== undefined ? { humanSummary } : {}),
      ...(agentSpec !== undefined ? { agentSpec } : {}),
      ...(testPlan !== undefined ? { testPlan } : {}),
      criteria: normalized,
      status: 'DRAFT',
      requirementDescription: issue.description,
      hash: hash(canonical(hashInput))
    };
    this.store.put('design',design,issue.workspaceId); issue.designId = design.id; issue.criteria = design.criteria; this.invalidate(issue);
    for (const child of descendants(this.store, issue).filter(c => c.state !== 'ABANDONED')) { this.invalidate(child); this.save(actor,'design_invalidated',child,{ designId: design.id }); }
    return design;
  }
  private rollupCompletedAncestors(actor: Actor, completed: Issue) {
    const s = this.store;
    // If an intermediate module was dispatched & completed directly, mark its unstarted covered children DONE too.
    if (completed.parentId) {
      for (const child of inScopeChildren(s, completed)) {
        if (child.state !== 'DONE' && child.state !== 'ABANDONED') {
          child.state = 'DONE';
          child.stage = null;
          child.lease = null;
          this.save(actor, 'completed_by_parent_module', child, { parentId: completed.id, parentKey: completed.key });
        }
      }
    }
    let current = completed;
    while (current.parentId) {
      const parent = s.get<Issue>('issue', current.parentId);
      if (['DONE', 'ABANDONED', 'ON_HOLD'].includes(parent.state)) break;
      const children = inScopeChildren(s, parent);
      if (!children.length || children.some(child => child.state !== 'DONE')) break;
      if (parent.parentId) {
        parent.state = 'DONE';
        parent.stage = null;
        parent.lease = null;
        this.save(actor, 'children_completed_rollup', parent, { childIds: children.map(child => child.id) });
        current = parent;
        continue;
      }
      const plan = currentPlan(s, parent);
      const hasIntegrationCriteria = Boolean(plan?.integrationCriteria.length);
      if (parent.autoRollup && !hasIntegrationCriteria) {
        parent.state = 'DONE';
        parent.stage = null;
        parent.lease = null;
        this.save(actor, 'parent_auto_completed', parent, { childIds: children.map(child => child.id) });
      }
      break;
    }
  }
  private integrationIdle(issue: Issue) {
    return isAggregate(this.store,issue) && issue.state === 'IN_PROGRESS' && !issue.lease && !issue.candidate;
  }
  private assignable(issue: Issue) {
    return issue.state === 'NOT_STARTED' || issue.state.endsWith('REJECTED') || this.integrationIdle(issue);
  }
  private qaConfigurable(issue: Issue) {
    return !['DONE', 'ABANDONED', 'USER_ACCEPTANCE'].includes(issue.state) && !(issue.state === 'LEAD_REVIEW' && issue.stage === 'FINAL');
  }
  private assertParentMutable(issue: Issue) {
    const root = rootIssue(this.store, issue);
    if (issue.parentId && hasAncestorState(this.store, issue, 'DONE', 'ABANDONED')) throw new DomainError('PARENT_CLOSED','Reopen the parent before changing child scope');
    if (this.store.list<Run>('run',issue.workspaceId).some(r => r.issueId === root.id && ownsIssueExecution(r))) throw new DomainError('RUN_EXISTS','Reconcile the parent integration execution before changing its scope');
  }
  private childScopeChanged(actor: Actor, child: Issue) {
    if (!child.parentId) return;
    for (const anc of ancestors(this.store, child)) {
      if (anc.candidate || anc.lease) { this.invalidate(anc); if (!['ON_HOLD','ABANDONED'].includes(anc.state)) anc.state = 'IN_PROGRESS'; }
      this.save(actor,'child_scope_changed',anc,{ childId: child.id,scopeRevision: child.scopeRevision });
    }
  }
  private setDependencies(actor: Actor, issue: Issue, dependencies: string[], graph?: Issue[]) {
    requireRole(actor,'human','lead','pm');
    if (new Set(dependencies).size !== dependencies.length) throw new DomainError('INVALID_INPUT','List each dependency once',400);
    if (canonical([...issue.dependencies].sort()) === canonical([...dependencies].sort())) return { issue: this.display(issue) };
    if (issue.state !== 'NOT_STARTED' && !issue.state.endsWith('REJECTED')) throw new DomainError('PLAN_ACTIVE','Dependency edits require unstarted or rejected work');
    if (this.store.list<Run>('run',issue.workspaceId).some(r => r.issueId === issue.id && ownsIssueExecution(r))) throw new DomainError('RUN_EXISTS','Reconcile execution before changing dependencies');
    this.assertParentMutable(issue);
    validateDependencyGraph(graph ?? this.store.list<Issue>('issue',issue.workspaceId).map(i => i.id === issue.id ? { ...i,dependencies } : i));
    issue.dependencies = [...dependencies]; issue.scopeRevision++; this.invalidate(issue);
    const result = this.save(actor,'dependency_set',issue); this.childScopeChanged(actor,issue); return result;
  }
  private applyPlan(actor: Actor, root: Issue, a: Record<string,any>) {
    requireRole(actor,'human','lead','pm');
    if (root.parentId) throw new DomainError('PARENT_REQUIRED','Apply a plan to a top-level requirement');
    if (['DONE','ABANDONED'].includes(root.state)) throw new DomainError('PARENT_CLOSED','Reopen the requirement before changing its plan');
    if ((root.planId ?? null) !== a.expectedPlanId || root.designId !== a.designId) throw new DomainError('PLAN_STALE','Reload the current design and decomposition before applying a plan');
    const previous = planChildren(this.store,root); const tasks = a.tasks as Record<string,any>[];
    const refs = new Map<string,string>(); const existing = new Set<string>();
    for (const task of tasks) {
      if (task.issueId && (task.description === undefined || task.criteria === undefined || task.dependencies === undefined)) throw new DomainError('PLAN_TASK_INCOMPLETE','Existing tasks require explicit description, criteria, and complete dependency bindings');
      task.description ??= ''; task.criteria ??= []; task.dependencies ??= [];
      if (refs.has(task.ref)) throw new DomainError('PLAN_DUPLICATE_TASK','Task references must be unique');
      if (new Set(task.criteria).size !== task.criteria.length) throw new DomainError('PLAN_DUPLICATE_CRITERION','List each criterion once per task');
      const existingChild = task.issueId ? previous.find(i => i.id === task.issueId) : undefined;
      if (!(existingChild && task.title === existingChild.title) && !/^\[(Feature|Fix|Refactor|Test|Docs|Research)\] [^:]+: .+ -> .+$/.test(task.title)) throw new DomainError('TITLE_FORMAT','Use [Type] Area: action -> outcome for every task');
      if ((task.assigneeId === undefined) !== (task.harness === undefined) || (task.assigneeId === null) !== (task.harness === null)) throw new DomainError('ASSIGNMENT_INVALID','Provide a matching worker/harness pair or two nulls');
      if (task.issueId) {
        const child = previous.find(i => i.id === task.issueId);
        if (!child || existing.has(child.id)) throw new DomainError('PLAN_TASK_INVALID','Each existing task must belong to this requirement and appear exactly once');
        version(child,task.expectedVersion); existing.add(child.id); refs.set(task.ref,child.id);
      } else {
        if (task.expectedVersion !== undefined) throw new DomainError('INVALID_INPUT','New tasks have no expected version',400);
        refs.set(task.ref,'');
      }
    }
    if (previous.some(i => !existing.has(i.id))) throw new DomainError('PLAN_TASK_OMITTED','Include every existing child; omission is not scope exclusion');
    for (const task of tasks.filter(t => !t.issueId)) {
      const parent = this.store.get<Issue>('issue',root.id);
      const created = this.mutate(actor,'issue_create',{ workspaceId: root.workspaceId,parentId: root.id,expectedParentVersion: parent.version,title: task.title,description: task.description,criteria: task.criteria }).issue as Issue;
      refs.set(task.ref,created.id);
    }
    for (const task of tasks) {
      const child = this.store.get<Issue>('issue',refs.get(task.ref)!);
      const changes = Object.fromEntries(['title','description','criteria','priority','plannedStart','dueDate','estimate'].filter(k => task[k] !== undefined && canonical(task[k]) !== canonical((child as any)[k])).map(k => [k,task[k]]));
      if (Object.keys(changes).length) this.mutate(actor,'issue_update',{ workspaceId: root.workspaceId,issueId: child.id,expectedVersion: child.version,...changes });
    }
    const dependencies = new Map<string,string[]>();
    for (const task of tasks) dependencies.set(refs.get(task.ref)!,task.dependencies.map((d: any) => {
      if (d.ref !== undefined) { const id = refs.get(d.ref); if (!id) throw new DomainError('PLAN_REFERENCE_INVALID','A dependency references an unknown task'); return id; }
      this.store.issue(actor,root.workspaceId,d.issueId); return d.issueId;
    }));
    const graph = this.store.list<Issue>('issue',root.workspaceId).map(i => dependencies.has(i.id) ? { ...i,dependencies: dependencies.get(i.id)! } : i);
    validateDependencyGraph(graph);
    for (const task of tasks) {
      let child = this.store.get<Issue>('issue',refs.get(task.ref)!);
      this.setDependencies(actor,child,dependencies.get(child.id)!,graph);
      child = this.store.get<Issue>('issue',child.id);
      if (task.assigneeId !== undefined && (child.assignee !== task.assigneeId || child.harness !== task.harness)) this.mutate(actor,'issue_assign',{ workspaceId: root.workspaceId,issueId: child.id,expectedVersion: child.version,actorId: task.assigneeId,harness: task.harness });
    }
    const membershipChanges = tasks.filter(task => task.iterationId !== undefined).map(task => {
      const child = this.store.get<Issue>('issue',refs.get(task.ref)!);
      return { issueId: child.id,expectedVersion: child.version,iterationId: task.iterationId as string | null };
    });
    if (membershipChanges.length) this.iterations().changeMembership(actor,root.workspaceId,membershipChanges,a.memberships ?? [],a.reason);
    const latest = this.store.get<Issue>('issue',root.id); latest.aggregate = true;
    const children = planChildren(this.store,latest);
    if (new Set(a.integrationCriteria).size !== a.integrationCriteria.length) throw new DomainError('PLAN_DUPLICATE_CRITERION','List each integration criterion once');
    const plan: Plan = { id: randomUUID(),workspaceId: latest.workspaceId,issueId: latest.id,designId: latest.designId,mode: a.mode,actorId: actor.id,reason: a.reason,createdAt: new Date(this.now()).toISOString(),integrationCriteria: a.integrationCriteria,overlapReasons: a.overlapReasons,tasks: children.map(i => ({ issueId: i.id,scopeRevision: i.scopeRevision,title: i.title,description: i.description,criteria: i.criteria,dependencies: i.dependencies })),scopeHash: '',hash: '' };
    plan.scopeHash = planScope(this.store,latest,plan); plan.hash = hash(canonical({ ...plan,hash: undefined }));
    const coverage = planCoverage(this.store,latest,plan);
    if (plan.mode === 'READY' && !coverage.ready) {
      const unmapped = coverage.criteria.filter(row => !row.tasks.length && !row.integration).map(row => row.criterionId);
      const unexplained = coverage.criteria.filter(row => row.overlap && !row.overlapReason?.trim()).map(row => row.criterionId);
      throw new DomainError('PLAN_NOT_READY',`Resolve plan blockers before activation.${unmapped.length ? ` Unmapped: ${unmapped.slice(0,20).join(', ')}.` : ''}${unexplained.length ? ` Explain overlap: ${unexplained.slice(0,20).join(', ')}.` : ''}${coverage.unknown.length ? ` Unknown criteria: ${coverage.unknown.slice(0,20).join(', ')}.` : ''}`,409,{ blockers: coverage.blocking,unmapped,unexplained,unknown: coverage.unknown });
    }
    const old = currentPlan(this.store,latest);
    if (old?.scopeHash !== plan.scopeHash || old?.mode !== plan.mode) { this.assertParentMutable(latest); if (latest.candidate || latest.lease) { this.invalidate(latest); if (latest.state !== 'ON_HOLD') latest.state = 'IN_PROGRESS'; } }
    latest.planId = plan.id; this.store.put('plan',plan,latest.workspaceId);
    return { ...this.save(actor,'plan_apply',latest,{ planId: plan.id,mode: plan.mode,scopeHash: plan.scopeHash,reason: a.reason }),plan,coverage,taskIds: Object.fromEntries(refs) };
  }
  private grantScope(issue: Issue) {
    const scope = (i: Issue) => ({ id: i.id,scopeRevision: i.scopeRevision,description: i.description,criteria: i.criteria,dependencies: i.dependencies,artifactMode: i.artifactMode,artifactReason: i.artifactReason,...(i.scopeDecisionId ? { scopeDecisionId: i.scopeDecisionId } : {}) });
    return hash(canonical({ issue: scope(issue),designId: this.design(issue)?.id ?? null,gitBindingId: issue.designBindingId,planScopeHash: !issue.parentId ? currentPlan(this.store,issue)?.scopeHash : undefined,children: this.store.list<Issue>('issue',issue.workspaceId).filter(i => i.parentId === issue.id).map(scope).sort((a,b) => a.id.localeCompare(b.id)) }));
  }
  private decideScope(actor: Actor, child: Issue, a: Record<string,any>) {
    requireRole(actor,'human');
    const s = this.store;
    if (!child.parentId) throw new DomainError('CHILD_REQUIRED','Scope decisions apply to a child requirement');
    const root = s.issue(actor,child.workspaceId,child.parentId);
    version(root,a.expectedParentVersion);
    const design = this.design(root);
    if (!design || design.status !== 'APPROVED' || design.id !== a.designId || design.requirementDescription !== root.description) throw new DomainError('APPROVAL_STALE','Review scope against the current approved parent design');
    if (root.artifactMode !== 'artifact' && root.designBindingId !== s.get<Workspace>('workspace',root.workspaceId).gitBindingId) throw new DomainError('DESIGN_BINDING_STALE','Approve the current repository binding before amending scope');
    if ((child.scopeDecisionId ?? null) !== a.expectedDecisionId || this.grantScope(root) !== a.scopeHash || taskScopeHash(s,child) !== a.childScopeHash) throw new DomainError('SCOPE_CONTEXT_STALE','The displayed scope changed; reload the human review');
    if (s.list<Run>('run',root.workspaceId).some(r => [root.id,child.id].includes(r.issueId) && ownsIssueExecution(r))) throw new DomainError('RUN_EXISTS','Reconcile target and parent integration execution before amending scope');
    if (['DONE','ABANDONED'].includes(root.state) && !a.reopenParent) throw new DomainError('PARENT_REOPEN_REQUIRED','Explicitly reopen the closed parent and repeat integration acceptance');
    const previous = child.scopeDecisionId ? s.get<ScopeDecision>('scope_decision',child.scopeDecisionId) : null;
    if (a.action === 'RESTORE') {
      if (!previous || previous.action === 'RESTORE') throw new DomainError('SCOPE_RESTORE_UNAVAILABLE','This child has no current exclusion to restore');
      if (a.replacements.length) throw new DomainError('INVALID_INPUT','Restoring scope cannot specify replacements',400);
    } else {
      if (child.state !== 'ABANDONED') throw new DomainError('CHILD_DISPOSITION_REQUIRED','Explicitly abandon the child before reviewing exclusion or replacement');
      if (a.reopenChild) throw new DomainError('INVALID_INPUT','Only restoring scope may reopen a child',400);
      if (a.action === 'EXCLUDE' && a.replacements.length || a.action === 'REPLACE' && !a.replacements.length) throw new DomainError('REPLACEMENT_REQUIRED','Replacement decisions require named sibling tasks; exclusions do not');
    }
    if (new Set(a.replacements.map((r: any) => r.issueId)).size !== a.replacements.length) throw new DomainError('INVALID_INPUT','List each replacement once',400);
    const replacements = a.replacements.map((r: any) => {
      const replacement = s.issue(actor,root.workspaceId,r.issueId);
      if (replacement.parentId !== root.id || replacement.id === child.id || replacement.state === 'ABANDONED' || scopeState(s,replacement).status !== 'INCLUDED') throw new DomainError('REPLACEMENT_INVALID','Replacement must be an included sibling task');
      version(replacement,r.expectedVersion);
      if (taskScopeHash(s,replacement) !== r.scopeHash) throw new DomainError('SCOPE_CONTEXT_STALE','Replacement scope changed after review');
      return scopeBinding(s,replacement);
    });
    if (a.action === 'REPLACE' && child.criteria.some(c => !replacements.some((r: any) => r.criteria.includes(c)))) throw new DomainError('REPLACEMENT_COVERAGE_REQUIRED','Named replacements must cover every target criterion');
    const body = { id: randomUUID(),workspaceId: root.workspaceId,issueId: root.id,childId: child.id,designId: design.id,designHash: design.hash,action: a.action as ScopeDecision['action'],actorId: actor.id,reason: a.reason,createdAt: new Date(this.now()).toISOString(),previousDecisionId: child.scopeDecisionId ?? null,target: scopeBinding(s,child),replacements };
    const decision: ScopeDecision = { ...body,hash: hash(canonical(body)) };
    s.put('scope_decision',decision,root.workspaceId); child.scopeDecisionId = decision.id;
    if (a.action === 'RESTORE' && a.reopenChild) { this.invalidate(child); child.state = 'NOT_STARTED'; child.savedState = null; child.fence++; }
    const result = this.save(actor,'scope_decide',child,{ decisionId: decision.id,action: decision.action,reason: decision.reason });
    const closed = ['DONE','ABANDONED'].includes(root.state);
    this.invalidate(root);
    if (root.state !== 'ON_HOLD' && (closed || root.state !== 'ABANDONED')) root.state = 'IN_PROGRESS';
    this.save(actor,'scope_amended',root,{ childId: child.id,decisionId: decision.id,action: decision.action,reopened: closed,reason: decision.reason });
    return { ...result,decision,parent: this.display(root),coverage: planCoverage(s,root) };
  }
  private grantRequestStatus(request: GrantRequest, issue: Issue) {
    let requester: Actor | null = null;
    try { requester = this.store.get<Actor>('actor', request.requesterId); }
    catch (error) { if (!(error instanceof DomainError) || error.code !== 'NOT_FOUND') throw error; }
    return grantRequestStatus(request, issue, this.grantScope(issue), requester, this.now());
  }
  private createGrant(actor: Actor, i: Issue, args: Pick<Grant, 'granteeId' | 'action' | 'candidateId' | 'digest' | 'riskHash' | 'acknowledgedMinors' | 'expiresAt' | 'maxUses' | 'reason'>, extra: { requestId?: string } = {}) {
    const grant: Grant = {
      id: randomUUID(),workspaceId: i.workspaceId,issueId: i.id,grantorId: actor.id,scopeRevision: i.scopeRevision,
      designId: this.design(i)?.id ?? null,scopeHash: this.grantScope(i),...args,uses: 0,version: 1,createdAt: new Date(this.now()).toISOString()
    };
    this.store.put('grant',grant,i.workspaceId);
    return { ...this.save(actor,'grant_create',i,{ grantId: grant.id,granteeId: grant.granteeId,action: grant.action,reason: grant.reason,...extra },extra.requestId === undefined),grant };
  }
  private grantStatus(grant: Grant, issue: Issue) {
    if (grant.revokedAt !== undefined) return 'REVOKED';
    if (Date.parse(grant.expiresAt) <= this.now()) return 'EXPIRED';
    if (grant.uses >= grant.maxUses) return 'EXHAUSTED';
    if (grant.scopeHash !== this.grantScope(issue)) return 'STALE';
    if (grant.action === 'complete') {
      try {
        if (grant.candidateId !== issue.candidate?.id || grant.digest !== acceptanceDigest(this.store,issue)) return 'STALE';
        const risks = this.defects().visibleDecisionRisks(issue);
        if (grant.riskHash ? grant.riskHash !== risks.hash : risks.defects.length || risks.qaReport?.findings.length) return 'STALE';
      }
      catch { return 'STALE'; }
    }
    return 'AVAILABLE';
  }
  private bindDecisionRisks(issue: Issue, expected: unknown, requireQa: boolean) {
    const risks = this.defects().visibleDecisionRisks(issue);
    if (requireQa && !risks.qaReport) throw new DomainError('EVIDENCE_STALE', 'The current QA finding set is unavailable');
    if (risks.hash !== expected) throw new DomainError('DECISION_RISKS_STALE', 'Review the current risk packet before deciding', 409, { currentRiskHash: risks.hash });
    return {
      riskHash: risks.hash,
      acknowledgedMinors: risks.defects.filter(record => record.state === 'OPEN' && record.severity === 'MINOR')
        .map(({ id, version }) => ({ id, version }))
    };
  }
  private useGrant(actor: Actor, issue: Issue, action: Grant['action'], grantId?: string) {
    requireRole(actor,'lead','pm');
    if (!grantId) throw new DomainError('ROLE_DENIED','This lifecycle action requires an exact human grant',403);
    const grant = this.store.get<Grant>('grant',grantId);
    if (actor.runId || grant.granteeId !== actor.id || grant.workspaceId !== issue.workspaceId || grant.issueId !== issue.id || grant.action !== action) throw new DomainError('GRANT_DENIED','Grant does not authorize this agent, issue, or action',403);
    const status = this.grantStatus(grant,issue);
    if (status !== 'AVAILABLE') throw new DomainError(`GRANT_${status}`,'The human grant is no longer usable');
    grant.uses++; grant.version++; this.store.put('grant',grant,issue.workspaceId);
    this.store.event(issue.workspaceId,actor,'grant_used',grant.id,{ issueId: issue.id,grantorId: grant.grantorId,action,uses: grant.uses });
    return grant;
  }
  completeQa(actor: Actor, runId: string) {
    requireRole(actor,'qa');
    const run = this.store.get<Run>('run',runId); const issue = this.store.issue(actor,run.workspaceId,run.issueId);
    if (issue.state !== 'QA_TEST' || run.state !== 'RUNNING' || run.executionActorId !== actor.id || !run.providerSessionId || !run.reportId) throw new DomainError('QA_REPORT_REQUIRED','A stopped independent producer must have submitted a report for this QA gate');
    const report = this.store.get<QaReport>('qa_report',run.reportId); validateQaReport(this.store,issue,actor,report);
    const review = { id: randomUUID(), issueId: issue.id, workspaceId: issue.workspaceId, actorId: actor.id, sessionId: actor.sessionId, candidateId: report.candidateId, snapshotId: report.snapshotId, stage: 'QA', verdict: report.verdict, reportId: report.id, reason: report.summary, at: new Date(this.now()).toISOString() };
    this.store.put('review',review,issue.workspaceId);
    this.defects().recordQaFindings(actor,report.id);
    if (report.verdict === 'PASS') {
      this.defects().resolveLegacyQaPass(actor,report.id);
      issue.qaReview = review.id; issue.state = 'LEAD_REVIEW'; issue.stage = 'FINAL';
    } else if (report.verdict === 'FAIL') { issue.state = 'QA_REJECTED'; issue.stage = null; }
    return this.save(actor,'qa_review_completed',issue,{ reviewId: review.id, reportId: report.id, verdict: report.verdict });
  }
  closureBlockers(issue: Issue) {
    return this.closureAssessment(issue).blockers;
  }
  private closureAssessment(issue: Issue) {
    const s = this.store; const blockers: string[] = [];
    let digest: string | undefined;
    try { digest = acceptanceDigest(s,issue); } catch (error) { blockers.push(error instanceof DomainError ? error.code : 'EVIDENCE_STALE'); }
    const approved = digest && issue.acceptedDigest === digest
      ? s.list<any>('delivery_approval',issue.workspaceId).findLast(a => a.issueId === issue.id && a.candidateId === issue.candidate?.id && a.digest === digest && a.decision === 'ACCEPT' && s.get<Actor>('actor',a.actorId).role === 'human')
      : undefined;
    if (!approved) blockers.push('HUMAN_ACCEPTANCE_REQUIRED');
    if (ancestorHeldOrAbandoned(s, issue)) blockers.push('ANCESTOR_BLOCKED');
    if (issue.state !== 'USER_ACCEPTANCE') blockers.push('DELIVERY_NOT_READY');
    if (!issue.parentId && inScopeChildren(s,issue).some(c => c.state !== 'DONE')) blockers.push('CHILDREN_INCOMPLETE');
    if (issue.dependencies.some(id => s.get<Issue>('issue',id).state !== 'DONE')) blockers.push('DEPENDENCY_BLOCKED');
    if (s.list<Run>('run',issue.workspaceId).some(r => r.issueId === issue.id && ownsIssueExecution(r))) blockers.push('RUN_STILL_LIVE');
    const openDefects = s.list<any>('defect',issue.workspaceId).filter(d => d.issueId === issue.id && d.state === 'OPEN');
    if (openDefects.some(d => d.severity === 'BLOCKER' || d.severity === 'MAJOR')) blockers.push('UNRESOLVED_DEFECTS');
    const missingMinors = openDefects.filter(d => d.severity === 'MINOR' && !approved?.acknowledgedMinors?.some((risk: { id: string; version: number }) =>
      risk.id === d.id && risk.version === d.version)).map(({ id, version }) => ({ id, version }));
    if (missingMinors.length) blockers.push('MINOR_ACKNOWLEDGEMENT_REQUIRED');
    const workspace = s.get<Workspace>('workspace',issue.workspaceId);
    if ((issue.artifactMode ?? (workspace.commonDir && workspace.gitBindingId ? 'git' : 'artifact')) === 'git') {
      if (!issue.gitSubmissionId) blockers.push('GIT_VERIFICATION_REQUIRED');
      else {
        const git = s.get<GitSubmission>('git_submission',issue.gitSubmissionId);
        const entries = submissionEntries(git);
        if (git.workspaceId !== issue.workspaceId || git.issueId !== issue.id || git.candidateId !== issue.candidate?.id || git.snapshotId !== issue.candidate?.snapshotId || git.bindingId !== workspace.gitBindingId) blockers.push('GIT_EVIDENCE_STALE');
        else {
          if (entries.length > 1) blockers.push('MULTI_REPOSITORY_CLOSURE_UNSUPPORTED');
          if (git.state !== 'VERIFIED') blockers.push(git.errorCode ?? (['QUEUED','VERIFYING'].includes(git.state) ? 'GIT_VERIFICATION_PENDING' : 'GIT_VERIFICATION_REQUIRED'));
          else {
            const round = s.list<GitAttempt>('git_attempt',issue.workspaceId).filter(a => a.submissionId === git.id && a.attempt === git.attempt).map(a => normalizeLegacyAttempt(a,git));
            const primary = round.find(a => a.entryIndex === 0);
            if (!git.verifiedAt || !git.treeSha || git.treeSha !== git.expectedTreeSha || round.length !== entries.length || round.some(a => a.state !== 'VERIFIED') ||
              !primary || primary.id !== git.currentAttemptId || primary.state !== 'VERIFIED' || primary.submissionId !== git.id ||
              primary.workspaceId !== git.workspaceId || primary.issueId !== git.issueId || primary.repository !== entries[0]?.repository || primary.sha !== entries[0]?.sha ||
              primary.treeComparison !== true || primary.evidenceRole !== 'snapshot' || primary.treeSha !== git.treeSha || primary.expectedTreeSha !== git.expectedTreeSha) blockers.push('GIT_EVIDENCE_STALE');
          }
        }
      }
    }
    return { digest: digest ?? null, blockers: [...new Set(blockers)], unacknowledgedMinors: approved ? missingMinors : [] };
  }
  completeGit(attempt: GitAttempt) {
    return this.store.db.transaction(() => {
      const s = this.store; const git = s.get<GitSubmission>('git_submission',attempt.submissionId);
      if (git.state !== 'VERIFYING' || attempt.attempt !== git.attempt) return;
      const issue = s.get<Issue>('issue',git.issueId); const workspace = s.get<Workspace>('workspace',git.workspaceId);
      const current = issue.gitSubmissionId === git.id && issue.candidate?.id === git.candidateId && issue.candidate?.snapshotId === git.snapshotId && workspace.gitBindingId === git.bindingId;
      if (!current) { attempt.state = 'STALE'; attempt.errorCode = 'GIT_EVIDENCE_STALE'; }
      const entry = submissionEntries(git)[attempt.entryIndex];
      if (attempt.state === 'VERIFIED' && (!entry || attempt.sha !== entry.sha || attempt.repository !== entry.repository || (attempt.treeComparison && (!attempt.treeSha || attempt.treeSha !== attempt.expectedTreeSha)))) { attempt.state = 'FAILED'; attempt.errorCode = 'COMMIT_SNAPSHOT_MISMATCH'; }
      attempt.finishedAt ??= new Date(this.now()).toISOString();
      s.put('git_attempt',attempt,git.workspaceId);
      const entries = submissionEntries(git);
      const round = s.list<GitAttempt>('git_attempt',git.workspaceId).filter(a => a.submissionId === git.id && a.attempt === git.attempt).map(a => normalizeLegacyAttempt(a,git));
      if (round.length < entries.length || round.some(a => a.state === 'VERIFYING')) return;
      const primary = round.find(a => a.entryIndex === 0);
      const failing = round.find(a => a.state === 'FAILED' || a.state === 'STALE');
      const unavailable = round.find(a => a.state !== 'VERIFIED');
      git.rootTreeSha = primary?.rootTreeSha; git.treeSha = primary?.treeSha; git.expectedTreeSha = primary?.expectedTreeSha;
      if (round.every(a => a.state === 'VERIFIED')) { git.state = 'VERIFIED'; git.errorCode = undefined; git.verifiedAt = new Date(this.now()).toISOString(); }
      else if (failing) { git.state = 'FAILED'; git.errorCode = failing.errorCode; }
      else { git.state = 'UNAVAILABLE'; git.errorCode = unavailable?.errorCode; }
      s.put('git_submission',git,git.workspaceId);
      const actor = s.get<Actor>('actor',git.actorId);
      const readyToComplete = current && issue.state === 'USER_ACCEPTANCE' && !!issue.acceptedDigest && !this.closureBlockers(issue).length;
      s.event(git.workspaceId,actor,'git_verification_finished',git.id,{ attemptId: attempt.id,state: git.state,errorCode: git.errorCode,entries: round.map(a => ({ entryIndex: a.entryIndex,repository: a.repository,sha: a.sha,state: a.state,errorCode: a.errorCode,treeSha: a.treeSha })),performedBy: 'git-verifier',issueId: issue.id,readyToComplete });
    }).immediate();
  }
  private mutate(actor: Actor, op: Operation, a: Record<string, any>): Record<string, unknown> {
    const s = this.store;
    if (isIterationOperation(op)) return this.iterations().mutate(actor, op, a);
    if (op === 'workspace_register') {
      requireRole(actor, 'human');
      if (!isAbsolute(a.root) || !existsSync(a.root) || !statSync(a.root).isDirectory()) throw new DomainError('WORKSPACE_UNRESOLVED', 'Select an existing absolute directory');
      const root = realpathSync(a.root);
      const existing = s.list<Workspace>('workspace').find(w => w.root === root);
      if (existing) return { workspace: existing };
      let commonDir = null;
      try { commonDir = realpathSync(resolve(root, execFileSync('git', ['rev-parse', '--git-common-dir'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true }).trim())); } catch {}
      const w: Workspace = { id: randomUUID(), name: a.name, prefix: a.prefix, root, commonDir, sequence: 0 };
      if (a.bindRemote) {
        if (!commonDir) {
          if (!a.bindRemoteOptional) throw new DomainError('GIT_WORKSPACE_REQUIRED', 'Select a Git repository with a GitHub origin');
        } else {
          let binding: GitBinding | undefined;
          try {
            binding = inspectGitBinding(w, a.bindRemote, actor.id);
          } catch (error) {
            if (!a.bindRemoteOptional || !(error instanceof DomainError) || !['UNSUPPORTED_PROVIDER', 'GIT_BINDING_UNAVAILABLE', 'REPOSITORY_INVALID'].includes(error.code)) throw error;
          }
          if (binding) {
            s.put('git_binding', binding, w.id);
            w.gitBindingId = binding.id;
            s.put('workspace', w, w.id);
            s.event(w.id, actor, op, w.id, { name: w.name, bindingId: binding.id });
            return { workspace: w, binding };
          }
        }
      }
      s.put('workspace', w, w.id); s.event(w.id, actor, op, w.id, { name: w.name });
      return { workspace: w };
    }
    if (op === 'message_send') return new IssueMessages(s, this.now, this.consultAvailable).send(actor, a as MessageSend);
    const w = s.workspace(actor, a.workspaceId);
    if (op === 'join_request_decide') {
      requireRole(actor, 'human');
      return decideJoinRequest(s, actor, { workspaceId: w.id, requestId: a.requestId, expectedVersion: a.expectedVersion, decision: a.decision }, this.now());
    }
    if (op === 'agent_disable') {
      requireRole(actor, 'human');
      return disableAgent(s, actor, w.id, a.actorId, op, this.now(), a.reason);
    }
    if (['defect_propose','defect_report','defect_triage','defect_withdraw'].includes(op)) {
      const { idempotencyKey,...input } = a;
      if (op === 'defect_propose') return { defect: this.defects().propose(actor,input as any) };
      if (op === 'defect_report') return { defect: this.defects().report(actor,input as any) };
      if (op === 'defect_triage') return this.defects().triage(actor,input as any);
      return { defect: this.defects().withdraw(actor,input as any) };
    }
    if (op === 'inbox_settings_update') return updateInboxSettings(s,actor,{ workspaceId: w.id,expectedVersion: a.expectedVersion,agingThresholdHours: a.agingThresholdHours },this.now());
    if (op === 'wake_settings_update') return updateWakeSettings(s, actor, w.id, a.expectedVersion, a.enabled);
    if (op === 'automation_update') return updateAutomationSettings(s, actor, w.id, {
      expectedVersion: a.expectedVersion, enabled: a.enabled, seats: a.seats, ...(a.seatPools ? { seatPools: a.seatPools } : {}), limits: a.limits,
    }, (harness, role) => this.harnessVerification.status(harness, role), this.now);
    if (op === 'workspace_git_bind') {
      requireRole(actor,'human');
      if ((w.gitBindingId ?? null) !== a.expectedBindingId) throw new DomainError('VERSION_CONFLICT','Workspace Git binding changed; reload it before retrying');
      const binding = inspectGitBinding(w,a.remote,actor.id);
      if (w.gitBindingId) {
        const previous = s.get<GitBinding>('git_binding',w.gitBindingId);
        if (previous.repository === binding.repository && previous.subdirectory === binding.subdirectory) return { workspace: w,binding: previous };
      }
      const affected = s.list<Issue>('issue',w.id).filter(i => i.artifactMode !== 'artifact' && !['DONE','ABANDONED'].includes(i.state));
      if (affected.some(i => i.candidate || i.lease || (i.state === 'ON_HOLD' ? i.savedState?.state : i.state) !== 'NOT_STARTED' || this.design(i)?.status === 'APPROVED') || s.list<Run>('run',w.id).some(r => affected.some(i => i.id === r.issueId) && ownsIssueExecution(r))) throw new DomainError('REBIND_REQUIRES_SCOPE_RESET','Reset approved scope and reconcile execution before selecting the first or a replacement repository binding');
      s.put('git_binding',binding,w.id); w.gitBindingId = binding.id; s.put('workspace',w,w.id);
      for (const previous of affected) {
        const issue = s.get<Issue>('issue',previous.id);
        if (!issue.parentId) { const design = this.design(issue); if (design) this.draftDesign(actor,issue,{ content: design.content, humanSummary: design.humanSummary, agentSpec: design.agentSpec },design.criteria); else issue.designBindingId = binding.id; }
        else issue.designBindingId = binding.id;
        issue.acceptedDigest = undefined; this.save(actor,'scope_git_binding_set',issue,{ bindingId: binding.id,designId: this.design(issue)?.id });
      }
      s.event(w.id,actor,op,binding.id,{ repository: binding.repository,subdirectory: binding.subdirectory }); return { workspace: w,binding };
    }
    if (op === 'check_profile_create' || op === 'check_profile_propose') {
      if (!isAbsolute(a.command) || !existsSync(a.command) || !statSync(a.command).isFile() || /\.(cmd|bat|ps1|sh)$/i.test(a.command)) throw new DomainError('COMMAND_INVALID','Approve an absolute native executable; shell shims are not executed');
      const command = realpathSync(a.command);
      if (op === 'check_profile_propose') {
        const { name, args, timeoutMs, reason } = a;
        const runner = { command, args, timeoutMs };
        const runnerHash = hash(canonical(runner));
        const pending = listCheckProfiles(s,w.id).filter(profile => profile.state === 'PROPOSED');
        const duplicate = pending.find(profile => profile.command === command && profile.timeoutMs === timeoutMs && canonical(profile.args) === canonical(args));
        if (duplicate) throw new DomainError('RUNNER_PROPOSAL_PENDING','The same command already waits for the owner',409,{ profileId: duplicate.id });
        if (pending.length >= 5) throw new DomainError('RUNNER_PROPOSALS_PENDING_LIMIT','Wait for the owner to decide pending command proposals',429);
        const profile: CheckProfile = { id: randomUUID(), workspaceId: w.id, name, ...runner, hash: runnerHash, state: 'PROPOSED', version: 1, proposedBy: actor.principalId ?? actor.id, reason, createdAt: new Date(this.now()).toISOString() };
        s.put('check_profile',profile,w.id); s.event(w.id,actor,op,profile.id,{ name, ...runner },this.now()); return { profile };
      }
      const profile: CheckProfile = { id: randomUUID(), workspaceId: w.id, name: a.name, command, args: a.args, criteria: [...new Set<string>(a.criteria)], timeoutMs: a.timeoutMs, hash: hash(canonical({ command, args: a.args, criteria: a.criteria, timeoutMs: a.timeoutMs })) };
      s.put('check_profile',profile,w.id); s.event(w.id,actor,op,profile.id,{ profileHash: profile.hash }); return { profile };
    }
    if (op === 'check_profile_decide') {
      const profile = s.get<CheckProfile>('check_profile',a.profileId);
      if (profile.workspaceId !== w.id) throw new DomainError('NOT_FOUND','Check command not found',404);
      const currentVersion = profile.version ?? 1;
      if (currentVersion !== a.expectedVersion) throw new DomainError('VERSION_CONFLICT','Reload the check command before deciding',409,{ currentVersion });
      if (profile.state !== 'PROPOSED') throw new DomainError('INVALID_TRANSITION','The check command is no longer waiting for a decision');
      profile.state = a.decision === 'APPROVE' ? 'APPROVED' : 'REJECTED';
      profile.decidedBy = actor.id; profile.decidedAt = new Date(this.now()).toISOString(); profile.version = currentVersion + 1;
      s.put('check_profile',profile,w.id); s.event(w.id,actor,op,profile.id,{ decision: a.decision, name: profile.name },this.now()); return { profile };
    }
    if (op === 'run_interrupt' || op === 'run_reconcile') {
      requireRole(actor, ...(op === 'run_reconcile' ? ['human'] as const : ['human', 'lead', 'pm'] as const));
      const run = s.get<Run>('run', a.runId);
      if (run.workspaceId !== w.id) throw new DomainError('SCOPE_DENIED', 'Run belongs to another workspace', 403);
      if ((run.version ?? 1) !== a.expectedVersion) throw new DomainError('VERSION_CONFLICT', 'Run changed; reload before retrying');
      if (!(liveRunStates as readonly string[]).includes(run.state)) throw new DomainError('INVALID_TRANSITION', 'Run is already terminal');
      if (op === 'run_reconcile' && run.state !== 'UNCERTAIN') throw new DomainError('INVALID_TRANSITION', 'Only uncertain execution requires external reconciliation');
      if (op === 'run_interrupt') return { run: requestRunStop(s, actor, run, a.reason, this.now()) };
      {
        const checks = (['check','work_check'] as const).flatMap(kind => s.list<CheckRun | WorkCheckRun>(kind,w.id)
          .filter(check => check.runId === run.id && ['RUNNING','UNCERTAIN'].includes(check.state)).map(check => ({ kind, check })));
        for (const pid of [run.pid,...checks.map(({ check }) => check.pid)].filter((p): p is number => !!p)) {
          let alive = true;
          try { process.kill(pid, 0); } catch (error: any) { if (error.code === 'ESRCH') alive = false; }
          if (alive) throw new DomainError('RUN_STILL_LIVE', 'Recorded process still exists; inspect and stop the owned execution first');
        }
        for (const { kind, check } of checks) { check.state = 'FAILED'; check.errorCode = 'EXTERNAL_STOP_CONFIRMED'; check.finishedAt = new Date(this.now()).toISOString(); s.put(kind,check,w.id); }
        run.state = 'CANCELLED'; run.finishedAt = new Date(this.now()).toISOString();
        new IssueMessages(s).captureQaEvidence(run);
        if (run.executionActorId) s.revokeActor(run.executionActorId);
        const issue = s.get<Issue>('issue', run.issueId);
        if (run.kind !== 'qa' && issue.candidate?.runId === run.id) {
          s.put('candidate',issue.candidate,w.id); const held = issue.state === 'ON_HOLD'; const abandoned = issue.state === 'ABANDONED'; this.invalidate(issue);
          if (held) { issue.state = 'ON_HOLD'; issue.savedState = { state: 'NOT_STARTED',stage: null }; } else if (abandoned) issue.state = 'ABANDONED';
          this.save(actor,'candidate_invalidated',issue,{ runId: run.id,reason: a.reason });
        }
        if (issue.lease?.actorId === run.executionActorId) { issue.lease = null; if (issue.state === 'IN_PROGRESS') issue.state = 'NOT_STARTED'; this.save(actor, 'run_reconciled', issue, { runId: run.id, reason: a.reason }); }
      }
      run.stopReason = a.reason; run.version = (run.version ?? 1) + 1;
      s.put('run', run, w.id); s.event(w.id, actor, op, run.id, { state: run.state, reason: a.reason });
      return { run };
    }
    if (op === 'actor_enroll') {
      requireRole(actor, 'human');
      const enrolled: Actor = { id: randomUUID(), role: a.role, name: a.name, workspaceIds: [w.id], sessionId: randomUUID(), joinedVia: 'owner', joinedAt: new Date(this.now()).toISOString() };
      const token = s.token(enrolled);
      s.event(w.id, actor, op, enrolled.id, { role: a.role, name: a.name });
      return { actor: enrolled, token };
    }
    if (op === 'issue_create') {
      requireRole(actor, 'human', 'lead', 'pm');
      if (a.parentId) {
        const parent = s.issue(actor, w.id, a.parentId);
        version(parent, a.expectedParentVersion);
        if (issueDepth(s, parent) >= MAX_HIERARCHY_DEPTH - 1) throw new DomainError('HIERARCHY_LIMIT', `Requirements support at most ${MAX_HIERARCHY_DEPTH} hierarchy levels`);
        if (['DONE', 'ABANDONED'].includes(parent.state) || ancestorHeldOrAbandoned(s, parent)) throw new DomainError('PARENT_CLOSED', 'Reopen the parent before adding scope');
        this.assertParentMutable(parent);
        if (planChildren(s,parent).length >= 100) throw new DomainError('PLAN_SIZE_LIMIT','A requirement supports at most 100 tasks');
        if (actor.role !== 'human' && !/^\[(Feature|Fix|Refactor|Test|Docs|Research)\] [^:]+: .+ -> .+$/.test(a.title)) throw new DomainError('TITLE_FORMAT', 'Use [Type] Area: action -> outcome for the child suffix');
        const wasActive = parent.state !== 'NOT_STARTED';
        this.invalidate(parent); parent.aggregate = true; if (wasActive && parent.state !== 'ON_HOLD') parent.state = 'IN_PROGRESS';
        this.save(actor, 'scope_child_added', parent);
      }
      w.sequence++; s.put('workspace', w, w.id);
      const parent = a.parentId ? s.get<Issue>('issue',a.parentId) : null;
      const i: Issue = { id: randomUUID(), workspaceId: w.id, key: `${w.prefix}-${String(w.sequence).padStart(4, '0')}`, parentId: a.parentId ?? null, title: a.title, description: a.description, ...(a.agentSpec ? { agentSpec: a.agentSpec } : {}), criteria: [...new Set<string>(a.criteria)], version: 1, scopeRevision: 1, state: 'NOT_STARTED', stage: null, assignee: null, harness: null, dependencies: [], priority: a.priority ?? parent?.priority ?? 2, ...(a.autoRollup !== undefined ? { autoRollup: a.autoRollup } : {}), plannedStart: null, dueDate: null, designId: null, fence: 0, lease: null, candidate: null, initialReview: null, qaReview: null, finalReview: null, savedState: null };
      const gitDelivery = !!w.commonDir && !!w.gitBindingId;
      i.artifactMode = parent?.artifactMode ?? a.artifactMode ?? (gitDelivery ? 'git' : 'artifact');
      i.artifactReason = parent?.artifactReason ?? a.artifactReason ?? (!gitDelivery ? (w.commonDir ? 'Local Git workspace without GitHub binding' : 'Non-Git workspace delivery') : undefined);
      i.designBindingId = i.artifactMode === 'artifact' ? undefined : parent?.designBindingId ?? w.gitBindingId;
      if (a.artifactMode && parent?.artifactMode && a.artifactMode !== parent.artifactMode) throw new DomainError('ARTIFACT_MODE_MISMATCH','Child delivery mode follows the approved parent scope');
      if (i.artifactMode === 'artifact' && gitDelivery && !i.artifactReason) throw new DomainError('ARTIFACT_REASON_REQUIRED','Non-Git delivery in a Git workspace needs an explicit reviewed reason');
      s.put('issue', i, w.id); validateDependencyGraph(s.list<Issue>('issue',w.id)); s.event(w.id, actor, op, i.id, { key: i.key, version: 1 });
      return { issue: this.display(i) };
    }
    const i = s.issue(actor, w.id, a.issueId);
    if (op === 'work_heartbeat' || op === 'work_submit' || op === 'work_check_run') this.requireExecutionBinding(actor);
    version(i, a.expectedVersion);
    if (op === 'automation_resume') {
      if (!automationSettings(s, w.id).enabled) throw new DomainError('AUTOMATION_OFF', 'Turn automation on first', 409);
      if (i.state === 'DONE' || i.state === 'ABANDONED') throw new DomainError('INVALID_TRANSITION', 'This issue is closed', 409);
      const pauses = activePauses(s, w.id).filter(pause => pause.issueId === i.id);
      for (const pause of pauses) {
        pause.endedAt = new Date(this.now()).toISOString();
        pause.endedBy = actor.id;
        s.put('automation_pause', pause, w.id);
      }
      const pauseIds = pauses.map(pause => pause.id);
      return { ...this.save(actor, op, i, { pauseIds }), ended: pauseIds.length };
    }
    if (op === 'plan_apply') return this.applyPlan(actor,i,a);
    if (op === 'scope_decide') return this.decideScope(actor,i,a);
    if (op === 'work_reconcile') {
      requireRole(actor,'human');
      if (i.state === 'DONE') throw new DomainError('ISSUE_CLOSED','Explicitly reopen historical delivery before reconciling it');
      if (!this.unmanagedWork(i)) throw new DomainError('LEGACY_EXECUTION_REQUIRED','Use run reconciliation for managed executions; this issue has no unbound work');
      if (i.fence !== a.fence || (i.candidate?.id ?? null) !== a.candidateId) throw new DomainError('EVIDENCE_STALE','Confirm the exact legacy lease and candidate shown in the recovery packet');
      this.assertParentMutable(i);
      if (s.list<Run>('run',w.id).some(r => r.issueId === i.id && ownsIssueExecution(r))) throw new DomainError('RUN_EXISTS','Reconcile known active or uncertain execution before clearing unbound work');
      const oldLease = i.lease;
      this.invalidate(i); i.fence++; i.unmanagedExecution = undefined;
      const result = this.save(actor,op,i,{ reason: a.reason,externalStopConfirmedBy: actor.id,oldFence: a.fence,oldLease,candidateId: a.candidateId });
      this.childScopeChanged(actor,i);
      return result;
    }
    if (op === 'grant_request') {
      requireRole(actor,'lead','pm');
      if (actor.runId) throw new DomainError('ROLE_DENIED','Managed runs cannot request grants',403);
      if (i.state === 'DONE' || i.state === 'ABANDONED') throw new DomainError('INVALID_TRANSITION','Issue is already terminal');
      if (s.list<Issue>('issue', w.id).some(child => child.parentId === i.id && !['DONE', 'ABANDONED'].includes(child.state))) throw new DomainError('CHILD_DISPOSITION_REQUIRED', 'Resolve active children explicitly before abandoning the parent');
      if (s.list<GrantRequest>('grant_request',w.id).some(request => request.issueId === i.id && request.requesterId === actor.id &&
        request.action === a.action && this.grantRequestStatus(request,i) === 'PENDING')) throw new DomainError('GRANT_REQUEST_PENDING','A request is already waiting for the owner');
      if (s.list<Grant>('grant',w.id).some(grant => grant.issueId === i.id && grant.granteeId === actor.id &&
        grant.action === a.action && this.grantStatus(grant,i) === 'AVAILABLE')) throw new DomainError('GRANT_AVAILABLE','The agent already holds a usable grant');
      const now = this.now();
      const request: GrantRequest = {
        id: randomUUID(),workspaceId: w.id,issueId: i.id,requesterId: actor.id,action: a.action,reason: a.reason,
        scopeHash: this.grantScope(i),state: 'PENDING',version: 1,createdAt: new Date(now).toISOString(),
        expiresAt: new Date(now + grantRequestLifetimeMs).toISOString()
      };
      s.put('grant_request',request,w.id);
      return { ...this.save(actor,op,i,{ requestId: request.id,action: request.action,reason: request.reason },false),request: { ...request,status: 'PENDING' } };
    }
    if (op === 'grant_request_decide') {
      requireRole(actor,'human');
      const request = s.get<GrantRequest>('grant_request',a.requestId);
      if (request.workspaceId !== w.id || request.issueId !== i.id) throw new DomainError('NOT_FOUND','Grant request not found',404);
      if (request.version !== a.expectedRequestVersion) throw new DomainError('VERSION_CONFLICT','Grant request changed; reload before deciding',409,{ currentVersion: request.version });
      const status = this.grantRequestStatus(request,i);
      if (status === 'EXPIRED') throw new DomainError('GRANT_REQUEST_EXPIRED','The request has expired; the agent must ask again');
      if (status === 'STALE') throw new DomainError('GRANT_REQUEST_STALE','The issue changed after the request; the agent must ask again');
      if (status !== 'PENDING') throw new DomainError('INVALID_TRANSITION','Grant request is no longer pending');
      const now = this.now();
      request.state = a.decision === 'APPROVE' ? 'APPROVED' : 'REFUSED';
      request.decidedAt = new Date(now).toISOString();
      request.decidedBy = actor.id;
      if (a.note !== undefined) request.note = a.note;
      request.version++;
      let grant: Grant | undefined;
      if (request.state === 'APPROVED') {
        ({ grant } = this.createGrant(actor,i,{
          granteeId: request.requesterId,action: request.action,expiresAt: new Date(now + requestedGrantLifetimeMs).toISOString(),
          maxUses: 1,reason: request.reason
        },{ requestId: request.id }));
        request.grantId = grant.id;
      }
      s.put('grant_request',request,w.id);
      const event = { requestId: request.id,decision: a.decision,...(grant ? { grantId: grant.id } : {}),...(a.note === undefined ? {} : { note: a.note }) };
      return { ...this.save(actor,op,i,event,false),request: { ...request,status: request.state },...(grant ? { grant } : {}) };
    }
    if (op === 'grant_create') {
      requireRole(actor,'human');
      const grantee = s.get<Actor>('actor',a.granteeId);
      if (!['lead','pm'].includes(grantee.role) || grantee.runId || !grantee.workspaceIds.includes(w.id)) throw new DomainError('GRANTEE_INVALID','Choose a logical lead or PM in this workspace');
      if (grantee.disabledAt) throw new DomainError('ACTOR_DISABLED', 'This agent was disabled');
      const lifetime = Date.parse(a.expiresAt)-this.now();
      if (lifetime <= 0 || lifetime > 604800000) throw new DomainError('GRANT_EXPIRY_INVALID','A grant must expire in the next seven days');
      if (a.scopeHash !== this.grantScope(i)) throw new DomainError('GRANT_SCOPE_STALE','The issue or its child scope changed after the authorization view was loaded');
      let riskBinding: Pick<Grant, 'riskHash' | 'acknowledgedMinors'> = {};
      if (a.action === 'complete') {
        if (i.state !== 'USER_ACCEPTANCE' || a.candidateId !== i.candidate?.id || a.digest !== acceptanceDigest(s,i)) throw new DomainError('APPROVAL_STALE','Completion authority must bind the current reviewed delivery');
        riskBinding = this.bindDecisionRisks(i, a.riskHash, true);
      } else if (a.candidateId !== undefined || a.digest !== undefined || a.riskHash !== undefined) throw new DomainError('INVALID_INPUT','Delivery bindings apply only to completion grants',400);
      return this.createGrant(actor,i,{
        granteeId: grantee.id,action: a.action,candidateId: a.candidateId,digest: a.digest,...riskBinding,
        expiresAt: a.expiresAt,maxUses: a.maxUses,reason: a.reason
      });
    }
    if (op === 'grant_revoke') {
      requireRole(actor,'human');
      const grant = s.get<Grant>('grant',a.grantId);
      if (grant.workspaceId !== w.id || grant.issueId !== i.id) throw new DomainError('SCOPE_DENIED','Grant belongs to another issue',403);
      if (grant.version !== a.expectedGrantVersion) throw new DomainError('VERSION_CONFLICT','Grant use or revocation changed; reload before revoking');
      if (grant.revokedAt !== undefined) throw new DomainError('GRANT_REVOKED','Grant is already revoked');
      grant.revokedAt = new Date(this.now()).toISOString(); grant.revokedBy = actor.id; grant.revocationReason = a.reason; grant.version++;
      s.put('grant',grant,w.id);
      return { ...this.save(actor,op,i,{ grantId: grant.id,reason: a.reason }),grant };
    }
    if (op === 'git_submit' || op === 'git_retry') {
      requireRole(actor,'human','lead','pm');
      if (i.artifactMode === 'artifact' || !w.commonDir) throw new DomainError('GIT_MODE_REQUIRED','Commit evidence applies to Git-backed delivery');
      if (!['LEAD_REVIEW','QA_TEST','USER_ACCEPTANCE'].includes(i.state)) throw new DomainError('INVALID_TRANSITION','Attach commit evidence to a current submitted delivery');
      const snapshot = candidateSnapshot(s,i);
      if (!w.gitBindingId) throw new DomainError('GIT_BINDING_REQUIRED','The owner must bind the workspace GitHub remote first');
      const binding = s.get<GitBinding>('git_binding',w.gitBindingId);
      if (op === 'git_retry') {
        const git = s.get<GitSubmission>('git_submission',a.submissionId);
        if (i.gitSubmissionId !== git.id || git.snapshotId !== snapshot.id || git.candidateId !== i.candidate!.id || git.bindingId !== binding.id || git.workspaceId !== w.id || git.issueId !== i.id) throw new DomainError('GIT_EVIDENCE_STALE','Retry only the current candidate and repository mapping');
        if (!['FAILED','UNAVAILABLE'].includes(git.state)) throw new DomainError('INVALID_TRANSITION','Only failed or unavailable Git verification can be retried');
        git.state = 'QUEUED'; git.errorCode = undefined; s.put('git_submission',git,w.id);
        return { ...this.save(actor,op,i,{ submissionId: git.id }),git };
      }
      if (i.candidate!.id !== a.candidateId) throw new DomainError('EVIDENCE_STALE','Commit must map to the current candidate');
      const target = githubCommitUrl(a.commitUrl);
      if (target.repository !== binding.repository) throw new DomainError('COMMIT_REPOSITORY_MISMATCH','Commit repository differs from the owner-bound workspace remote');
      const entries: GitRepositoryEntry[] = [{ repository: target.repository,subdirectory: binding.subdirectory,sha: target.sha,url: target.url }];
      const seen = new Set([target.repository]);
      for (const additional of a.additionalCommits as { repository: string; commitUrl: string }[]) {
        const parsed = githubCommitUrl(additional.commitUrl);
        const repository = additional.repository.toLowerCase();
        if (parsed.repository !== repository) throw new DomainError('COMMIT_REPOSITORY_MISMATCH','Additional commit URL does not belong to its declared repository');
        if (seen.has(repository)) throw new DomainError('COMMIT_REPOSITORY_MISMATCH','Each changed repository needs one distinct commit entry');
        seen.add(repository);
        entries.push({ repository,subdirectory: '',sha: parsed.sha,url: parsed.url });
      }
      if (i.gitSubmissionId) { const previous = s.get<GitSubmission>('git_submission',i.gitSubmissionId); if (canonical(submissionEntries(previous)) === canonical(entries) && previous.snapshotId === snapshot.id && previous.bindingId === binding.id) return { issue: this.display(i),git: previous }; }
      const git: GitSubmission = { id: randomUUID(),workspaceId: w.id,issueId: i.id,candidateId: i.candidate!.id,snapshotId: snapshot.id,bindingId: binding.id,entries,actorId: actor.id,createdAt: new Date(this.now()).toISOString(),state: 'QUEUED',attempt: 0 };
      s.put('git_submission',git,w.id); i.gitSubmissionId = git.id; i.acceptedDigest = undefined;
      return { ...this.save(actor,op,i,{ submissionId: git.id,acceptanceInvalidated: true }),git };
    }
    if (op === 'delivery_complete') {
      requireRole(actor,'human','lead','pm');
      if (i.state !== 'USER_ACCEPTANCE') throw new DomainError('INVALID_TRANSITION','Completion requires the final user acceptance gate');
      let grant: Grant | undefined;
      if (a.grantId) {
        grant = this.useGrant(actor,i,'complete',a.grantId);
        const approval = { id: randomUUID(),issueId: i.id,actorId: grant.grantorId,executedBy: actor.id,grantId: grant.id,source: 'delegated_close',candidateId: grant.candidateId,digest: grant.digest,riskHash: grant.riskHash,acknowledgedMinors: grant.acknowledgedMinors,decision: 'ACCEPT',reason: grant.reason,at: new Date(this.now()).toISOString() };
        s.put('delivery_approval',approval,w.id); i.acceptedDigest = grant.digest;
      }
      const blockers = this.closureBlockers(i);
      if (blockers.length) throw new DomainError('CLOSURE_BLOCKED', 'Completion needs every closure check to pass; nothing was changed', 409, { blockers });
      i.state = 'DONE';
      const saved = this.save(actor,op,i,{ closureBlocked: blockers,...(grant ? { grantId: grant.id,grantorId: grant.grantorId } : {}) });
      this.rollupCompletedAncestors(actor, s.get<Issue>('issue', i.id));
      return { ...saved, closureBlocked: blockers };
    }
    if (op === 'qa_configure') {
      requireRole(actor,'human','lead','pm');
      if (!this.qaConfigurable(i)) throw new DomainError('INVALID_TRANSITION','QA assignment is frozen after acceptance gates');
      if (s.list<Run>('run',w.id).some(r => r.issueId === i.id && r.kind === 'qa' && ownsIssueExecution(r))) throw new DomainError('RUN_EXISTS','Reconcile the current QA run first');
      const reviewer = s.get<Actor>('actor',a.actorId);
      if (reviewer.role !== 'qa' || reviewer.runId || !reviewer.workspaceIds.includes(w.id) || reviewer.id === i.assignee) throw new DomainError('REVIEW_INDEPENDENCE_REQUIRED','Select an independent logical QA actor in this workspace');
      if (reviewer.disabledAt) throw new DomainError('ACTOR_DISABLED', 'This agent was disabled');
      const profileIds: string[] = a.checkProfileIds.length ? a.checkProfileIds : [BUILTIN_RUNNER_PREFIX + w.id];
      for (const profileId of profileIds) {
        const profile = getCheckProfile(s,profileId);
        if (profile.workspaceId !== w.id) throw new DomainError('SCOPE_DENIED','Check profile belongs to another workspace',403);
        if (!profileApproved(profile)) throw new DomainError('PROFILE_NOT_APPROVED','Use an approved check command',409,{ profileId });
      }
      if (this.dispatchAvailable && !this.dispatchAvailable(a.harness)) throw new DomainError('HARNESS_NOT_VERIFIED', 'This harness has not been verified on this computer', 409, { harness: a.harness });
      i.qaAssignee = reviewer.id; i.qaHarness = a.harness; i.checkProfileIds = [...new Set(profileIds)];
      const run = i.state === 'QA_TEST' ? queueQa(s, i, automatedActor(s, actor)) : null;
      return { ...this.save(actor,op,i,{ runId: run?.id }), run };
    }
    if (op === 'qa_check_run' || op === 'qa_report_submit') {
      requireRole(actor,'qa');
      if (!actor.runId || i.state !== 'QA_TEST') throw new DomainError('REVIEW_INDEPENDENCE_REQUIRED','Captured QA evidence requires a managed independent review');
      const run = s.get<Run>('run',actor.runId); const snapshot = candidateSnapshot(s,i);
      if (run.kind !== 'qa' || run.state !== 'RUNNING' || run.executionActorId !== actor.id || run.snapshotId !== snapshot.id || i.qaAssignee !== (actor.principalId ?? actor.id)) throw new DomainError('SCOPE_DENIED','QA execution does not own the current assignment',403);
      if (op === 'qa_check_run') {
        if (!(run.checkProfileIds ?? []).includes(a.profileId)) throw new DomainError('SCOPE_DENIED','Check profile is not approved for this run',403);
        const profile = getCheckProfile(s,a.profileId);
        const criteria = [...new Set<string>(a.criteria)];
        for (const criterionId of criteria) if (!i.criteria.includes(criterionId)) throw new DomainError('CRITERION_UNKNOWN','Name only criteria of this issue',409,{ criterionId });
        let entry: string | undefined;
        if (usesCheckEntry(profile)) {
          if (a.check === undefined) throw new DomainError('CHECK_ENTRY_REQUIRED','Name the check file inside your acceptance folder',400);
          resolveCheckEntry(run.executionRoot!,i.key,a.check);
          entry = a.check.replaceAll('\\','/');
        } else if (a.check !== undefined) throw new DomainError('CHECK_ENTRY_UNSUPPORTED','This command takes no check file',400);
        const testFiles = new Map(acceptanceFiles(run.executionRoot!,i.key).map(({ path, hash }) => [path, { path, hash }]));
        for (let path of a.testFiles as string[]) {
          path = path.replaceAll('\\','/');
          if (!path.startsWith('.qa/') || path.split('/').includes('..') || statSync(inside(run.executionRoot!,path)).size > 2097152) throw new DomainError('ARTIFACT_POLICY','QA test sources belong under .qa and must be at most 2 MiB');
          testFiles.set(path,{ path, hash: hash(readFileSync(inside(run.executionRoot!,path))) });
        }
        const check: CheckRun = { id: randomUUID(), workspaceId: w.id, issueId: i.id, runId: run.id, actorId: actor.id, sessionId: actor.sessionId, candidateId: i.candidate!.id, snapshotId: snapshot.id, profileId: profile.id, profileHash: profile.hash, state: 'QUEUED', criteria, ...(entry === undefined ? {} : { check: entry }), testFiles: [...testFiles.values()], createdAt: new Date(this.now()).toISOString() };
        s.put('check',check,w.id); this.save(actor,op,i,{ checkId: check.id }); return { check, issue: this.display(i) };
      }
      const report: QaReport = { id: randomUUID(), workspaceId: w.id, issueId: i.id, runId: run.id, actorId: actor.id, sessionId: actor.sessionId, candidateId: a.candidateId, snapshotId: snapshot.id, verdict: a.verdict, results: a.results, findings: a.findings, summary: a.summary, messageIds: new IssueMessages(s).qaEvidence(run) };
      validateQaReport(s,i,actor,report);
      const files = copyAcceptanceBack(s,w,i,run.executionRoot!);
      s.put('qa_report',report,w.id); run.reportId = report.id; run.version++; s.put('run',run,w.id);
      recordHandoff(s, {
        workspaceId: w.id, issueId: i.id, stage: 'QA_REPORT', actor, verdict: report.verdict,
        title: `Independent QA report (${report.verdict})`, body: report.summary,
        criteria: report.results.map(r => ({ id: r.criterionId, result: r.result, reason: r.reason })),
        refId: report.id, now: this.now,
      });
      return { ...this.save(actor,op,i,{ reportId: report.id, acceptanceFiles: files }), report, reviewPendingStop: true };
    }
    if (op === 'delivery_decide') {
      requireRole(actor,'human');
      if (i.state !== 'USER_ACCEPTANCE' || i.candidate?.id !== a.candidateId || acceptanceDigest(s,i) !== a.digest) throw new DomainError('APPROVAL_STALE','Accept only the current reviewed delivery digest');
      if (a.decision === 'REJECT' && !a.reason.trim()) throw new DomainError('INVALID_INPUT', 'Give a reason for the rejection', 400);
      const risk = this.bindDecisionRisks(i, a.riskHash, true);
      const approval = { id: randomUUID(), issueId: i.id, actorId: actor.id, candidateId: i.candidate!.id, digest: a.digest, riskHash: risk.riskHash,...(a.decision === 'ACCEPT' ? { acknowledgedMinors: risk.acknowledgedMinors } : {}), decision: a.decision, reason: a.reason, at: new Date(this.now()).toISOString() };
      s.put('delivery_approval',approval,w.id);
      if (a.decision === 'REJECT') {
        this.defects().classifyRejection(actor,w.id,i.id,approval.id,{ classification: a.classification,...(a.classification === 'DEFECT' && a.findings !== undefined ? { findings: a.findings } : {}) });
        i.state = 'USER_REJECTED'; i.acceptedDigest = undefined;
      }
      else {
        i.acceptedDigest = a.digest;
        const children = inScopeChildren(s,i);
        if (!i.parentId && children.some(c => c.state !== 'DONE')) throw new DomainError('CHILDREN_INCOMPLETE','Parent acceptance requires every in-scope child to be implemented');
        if (!i.initialReview || !i.qaReview || !i.finalReview || this.design(i)?.status !== 'APPROVED') throw new DomainError('EVIDENCE_MISSING','Current design, lead reviews, and QA are required');
        if (!this.closureBlockers(i).length) i.state = 'DONE';
      }
      const saved = this.save(actor,op,i,{ approvalId: approval.id, reason: a.reason });
      if (i.state === 'DONE') this.rollupCompletedAncestors(actor, s.get<Issue>('issue', i.id));
      return { ...saved, approval, closureBlocked: i.state === 'USER_ACCEPTANCE' ? this.closureBlockers(i) : [] };
    }
    const scopeChanged = op === 'issue_update' && ((a.description !== undefined && a.description !== i.description) || (a.agentSpec !== undefined && a.agentSpec !== (i.agentSpec ?? '')) || (a.criteria !== undefined && canonical(a.criteria) !== canonical(i.criteria)));
    if (['issue_assign', 'dependency_add', 'dependency_set', 'design_set'].includes(op) || scopeChanged) {
      if (s.list<Run>('run', w.id).some(r => (r.issueId === i.id || ((op === 'design_set' || (scopeChanged && !i.parentId)) && s.get<Issue>('issue', r.issueId).parentId === i.id)) && ownsIssueExecution(r))) throw new DomainError('RUN_EXISTS', 'Reconcile queued, live, or uncertain executions before changing their assignment or scope');
    }
    if (op === 'issue_update') {
      requireRole(actor, 'human', 'lead', 'pm');
      if (['DONE', 'ABANDONED'].includes(i.state)) throw new DomainError('ISSUE_CLOSED', 'Reopen before editing');
      if (actor.role !== 'human' && a.title !== undefined && i.parentId && !/^\[(Feature|Fix|Refactor|Test|Docs|Research)\] [^:]+: .+ -> .+$/.test(a.title)) throw new DomainError('TITLE_FORMAT', 'Invalid task suffix');
      if (a.criteria !== undefined && (!i.parentId || new Set(a.criteria).size !== a.criteria.length)) throw new DomainError('PARENT_DESIGN_REQUIRED','Edit parent criteria through a design revision; task mappings must be unique');
      const start = a.plannedStart === undefined ? i.plannedStart : a.plannedStart; const end = a.dueDate === undefined ? i.dueDate : a.dueDate;
      if (start && end && start > end) throw new DomainError('SCHEDULE_INVALID','The due date cannot precede the planned start');
      if (scopeChanged) {
        this.assertParentMutable(i); i.scopeRevision++; if (a.description !== undefined) i.description = a.description;
        if (a.agentSpec !== undefined) i.agentSpec = a.agentSpec || undefined;
        const previous = this.design(i);
        if (!i.parentId && previous) this.draftDesign(actor,i,{ content: previous.content, humanSummary: previous.humanSummary, agentSpec: previous.agentSpec, testPlan: previous.testPlan },previous.criteria);
        else this.invalidate(i);
      }
      for (const key of ['title', 'description', 'criteria', 'priority', 'autoRollup', 'plannedStart', 'dueDate', 'estimate'] as const) if (a[key] !== undefined) (i as any)[key] = a[key];
      if (a.agentSpec !== undefined) i.agentSpec = a.agentSpec || undefined;
      let result: { issue: ReturnType<Workflow['display']> };
      if (a.iterationId !== undefined && (i.iterationId ?? null) !== a.iterationId) {
        this.iterations().changeMembership(actor,w.id,[{ issueId: i.id,expectedVersion: i.version,iterationId: a.iterationId }],a.memberships ?? [],'Issue planning metadata update', updated => {
          i.iterationId = updated.iterationId;
          this.save(actor,op,i,{ metadataOnly: !scopeChanged });
        });
        result = { issue: this.display(s.get<Issue>('issue',i.id)) };
      } else result = this.save(actor, op, i);
      if (scopeChanged) this.childScopeChanged(actor,s.get<Issue>('issue',i.id)); return result;
    }
    if (op === 'design_set') {
      requireRole(actor, 'human', 'lead');
      if (i.parentId) throw new DomainError('PARENT_DESIGN_REQUIRED', 'Design revisions belong to the parent requirement');
      if (['DONE', 'ABANDONED'].includes(i.state)) throw new DomainError('ISSUE_CLOSED', 'Reopen before changing scope');
      const design = this.draftDesign(actor,i,{ content: a.content, humanSummary: a.humanSummary, agentSpec: a.agentSpec, testPlan: a.testPlan },a.criteria);
      return this.save(actor, op, i, { designId: design.id });
    }
    if (op === 'design_submit' || op === 'design_decide') {
      requireRole(actor, ...(op === 'design_decide' ? ['human'] as const : ['human', 'lead'] as const));
      if (!i.designId || i.parentId) throw new DomainError('DESIGN_REQUIRED', 'Create a parent design first');
      const d = s.get<Design>('design', i.designId);
      if (op === 'design_submit') {
        if (d.status !== 'DRAFT' && d.status !== 'CHANGES_REQUESTED') throw new DomainError('INVALID_TRANSITION', 'Design is not editable');
        d.status = 'IN_REVIEW';
        recordHandoff(s, {
          workspaceId: w.id, issueId: i.id, stage: 'DESIGN', actor, verdict: 'SUBMITTED',
          title: 'Design submitted', body: d.humanSummary ?? d.content, testPlan: d.testPlan, refId: d.id, now: this.now,
        });
      }
      else {
        if (a.designId !== d.id || a.designHash !== d.hash) throw new DomainError('APPROVAL_STALE', 'Design revision changed');
        if (d.requirementDescription !== i.description) throw new DomainError('DESIGN_SCOPE_STALE','Create a current scope-bound design revision before approving it');
        if (d.status !== 'IN_REVIEW') throw new DomainError('INVALID_TRANSITION', 'Design is not awaiting a decision');
        if (a.decision === 'CHANGES_REQUESTED' && !a.reason.trim()) throw new DomainError('INVALID_INPUT', 'Give a reason for requesting changes', 400);
        const risk = this.bindDecisionRisks(i, a.riskHash, false);
        if (a.decision === 'APPROVED') prepareAcceptance(s,w,i,d.id);
        d.status = a.decision;
        s.put('approval', { id: randomUUID(), actorId: actor.id, designId: d.id, hash: d.hash, riskHash: risk.riskHash, decision: a.decision, reason: a.reason, at: new Date(this.now()).toISOString() }, w.id);
      }
      s.put('design', d, w.id);
      return this.save(actor, op, i, { designId: d.id, decision: d.status });
    }
    if (op === 'issue_assign') {
      requireRole(actor, 'human', 'lead', 'pm');
      if (!this.assignable(i)) throw new DomainError('ASSIGNMENT_ACTIVE', 'Reconcile active work before reassigning');
      if ((a.actorId === null) !== (a.harness === null)) throw new DomainError('ASSIGNMENT_INVALID','Select a worker and harness together, or clear both');
      const assigned = a.actorId ? s.get<Actor>('actor', a.actorId) : null;
      if (assigned && (assigned.role !== 'worker' || assigned.runId || !assigned.workspaceIds.includes(w.id))) throw new DomainError('SCOPE_DENIED', 'Assignment requires a logical worker in this workspace');
      if (assigned?.disabledAt) throw new DomainError('ACTOR_DISABLED', 'This agent was disabled');
      if (a.harness !== null && this.dispatchAvailable && !this.dispatchAvailable(a.harness)) throw new DomainError('HARNESS_NOT_VERIFIED', 'This harness has not been verified on this computer', 409, { harness: a.harness });
      i.assignee = assigned?.id ?? null; i.harness = a.harness; i.lease = null;
      return this.save(actor, op, i);
    }
    if (op === 'dependency_add' || op === 'dependency_set') return this.setDependencies(actor,i,op === 'dependency_add' ? [...new Set([...i.dependencies,a.dependsOn])] : a.dependsOn);
    if (op === 'work_dispatch' || op === 'work_claim') {
      requireRole(actor, ...(op === 'work_claim' ? ['worker'] as const : ['human', 'lead', 'pm'] as const));
      if (!['NOT_STARTED', 'LEAD_REJECTED', 'QA_REJECTED', 'USER_REJECTED'].includes(i.state) && !this.integrationIdle(i)) throw new DomainError('INVALID_TRANSITION', 'Issue cannot be started from its current state');
      const blockers = this.readiness(i).blocking;
      if (blockers.length) throw new DomainError('NOT_READY', 'Resolve readiness blockers first', 409, { blockers });
      if (this.design(i)?.id !== a.designId || i.scopeRevision !== a.scopeRevision) throw new DomainError('APPROVAL_STALE', 'Acknowledge the current design and task scope');
      if (op === 'work_dispatch') {
        if (s.list<Run>('run', w.id).some(r => r.issueId === i.id && ownsIssueExecution(r))) throw new DomainError('RUN_EXISTS', 'A live or uncertain dispatch already owns this task');
        const base = this.reworkBase(i, w, a.start);
        const run: Run = { id: randomUUID(), issueId: i.id, workspaceId: w.id, actorId: i.assignee!, harness: i.harness!,kind: 'implementation',state: 'QUEUED', version: 1, createdAt: new Date(this.now()).toISOString(), designId: a.designId, scopeRevision: a.scopeRevision, base, ...(automatedActor(s, actor) ? { automation: true as const } : {}) };
        s.put('run', run, w.id); this.save(actor, op, i, { runId: run.id, base });
        return { run, issue: this.display(i) };
      }
      this.implementationRun(actor,i,['STARTING']);
      i.fence++; i.lease = { actorId: actor.id, expiresAt: this.now() + 300000, fence: i.fence }; i.state = 'IN_PROGRESS'; i.stage = null;
      if (i.parentId) {
        for (const anc of ancestors(s, i)) {
          if (anc.state === 'NOT_STARTED') { anc.state = 'IN_PROGRESS'; this.save(actor, 'child_started', anc); }
        }
      }
      return this.save(actor, op, i);
    }
    if (op === 'work_heartbeat' || op === 'work_submit' || op === 'work_check_run') {
      requireRole(actor, 'worker');
      if (i.state !== 'IN_PROGRESS' || i.lease?.actorId !== actor.id || i.lease.fence !== a.fence) throw new DomainError('STALE_FENCE', 'Run does not own the current implementation lease');
      if (i.lease.expiresAt <= this.now()) throw new DomainError('LEASE_EXPIRED', 'Reconcile execution before renewing or submitting');
      const run = this.implementationRun(actor,i,['RUNNING']);
      if (this.readiness(i,false).blocking.length) throw new DomainError('NOT_READY', 'Work is blocked by a changed requirement or hold');
      if (op === 'work_heartbeat') { i.lease.expiresAt = this.now() + 300000; return this.save(actor, op, i, {}, false); }
      const checks = s.list<WorkCheckRun>('work_check',w.id).filter(check => check.runId === run.id);
      if (op === 'work_check_run') {
        const profile = getCheckProfile(s,a.profileId);
        if (profile.workspaceId !== w.id) throw new DomainError('SCOPE_DENIED','Check profile belongs to another workspace',403);
        if (!profileApproved(profile)) throw new DomainError('PROFILE_NOT_APPROVED','Use an approved check command',409,{ profileId: profile.id });
        if (usesCheckEntry(profile)) throw new DomainError('CHECK_ENTRY_UNSUPPORTED','This command needs a QA check file; use a fixed command',409);
        const previous = checks.find(check => ['QUEUED','RUNNING','UNCERTAIN'].includes(check.state));
        if (previous) throw new DomainError('CHECK_IN_PROGRESS','Wait for the previous work check to settle',409,{ checkId: previous.id });
        if (checks.length >= 50) throw new DomainError('CHECK_LIMIT','This run reached 50 work checks',409);
        const check: WorkCheckRun = {
          id: randomUUID(), workspaceId: w.id, issueId: i.id, runId: run.id, actorId: actor.id, sessionId: actor.sessionId,
          profileId: profile.id, profileHash: profile.hash, state: 'QUEUED', createdAt: new Date(this.now()).toISOString(),
        };
        s.put('work_check',check,w.id);
        this.save(actor,op,i,{ checkId: check.id },false);
        return { check, issue: this.display(i) };
      }
      const pending = checks.find(check => check.state === 'QUEUED' || check.state === 'RUNNING');
      if (pending) throw new DomainError('CHECK_IN_PROGRESS','Wait for the work check to finish before submitting',409,{ checkId: pending.id });
      if (!run.providerSessionId) throw new DomainError('PROVIDER_ID_REQUIRED','Submission requires the actual provider session identity');
      const root = run.executionRoot!;
      const files = (a.files as string[]).map(path => {
        if (isAbsolute(path)) throw new DomainError('PATH_DENIED', 'Use workspace-relative artifact paths', 403);
        const file = inside(root, path);
        if (!statSync(file).isFile() || statSync(file).size > 2 * 1024 * 1024) throw new DomainError('ARTIFACT_LIMIT', 'Artifacts must be files of at most 2 MiB');
        return { path: relative(root, file), hash: hash(readFileSync(file)) };
      });
      const integration = integrationManifest(s,i);
      i.candidate = { id: randomUUID(), workerId: actor.id, sessionId: actor.sessionId, designId: this.design(i)!.id, files, hash: hash(canonical(files)), summary: a.summary, ...(a.humanSummary ? { humanSummary: a.humanSummary } : {}), executionRoot: root,runId: run.id,baseSha: run.baseSha,digestPolicy: 4,...(integration ? { integration } : {}) };
      s.put('candidate',i.candidate,w.id);
      i.initialReview = null; i.qaReview = null; i.finalReview = null; i.lease = null; i.state = 'LEAD_REVIEW'; i.stage = 'PRE_QA';
      i.gitSubmissionId = undefined; i.acceptedDigest = undefined;
      recordHandoff(s, {
        workspaceId: w.id, issueId: i.id, stage: 'DELIVERY', actor, verdict: 'SUBMITTED',
        title: 'Implementation delivered', body: a.humanSummary ?? a.summary,
        files: files.map(f => f.path), refId: i.candidate.id, now: this.now,
      });
      return this.save(actor, op, i, { candidateId: i.candidate.id, artifactHash: i.candidate.hash });
    }
    if (op === 'review_submit') {
      if (!i.candidate || i.candidate.id !== a.candidateId) throw new DomainError('EVIDENCE_STALE', 'Review must reference the current candidate');
      if (this.unmanagedWork(i)) throw new DomainError('EXECUTION_BINDING_REQUIRED','Reconcile the old unbound candidate before dispatching a fresh reviewed implementation');
      if (i.candidate.runId && (liveRunStates as readonly string[]).includes(s.get<Run>('run', i.candidate.runId).state)) throw new DomainError('RUN_STILL_LIVE', 'Confirm execution stopped before reviewing its artifacts');
      candidateSnapshot(s,i);
      validateIntegration(s,i);
      if (i.candidate.sessionId === actor.sessionId) throw new DomainError('REVIEW_INDEPENDENCE_REQUIRED', 'Implementer cannot review its own delivery');
      if (i.state === 'LEAD_REVIEW') requireRole(actor, 'lead');
      else if (i.state === 'QA_TEST') requireRole(actor, 'qa');
      else throw new DomainError('INVALID_TRANSITION', 'Issue is not awaiting a review');
      if (i.state === 'QA_TEST') throw new DomainError('EVIDENCE_MISSING', 'Use an assigned QA report with captured test evidence; narrative review cannot move the QA gate');
      if (i.state === 'LEAD_REVIEW' && i.stage === 'FINAL' && (!i.initialReview || !i.qaReview)) throw new DomainError('EVIDENCE_MISSING', 'Final review requires current initial and independent QA evidence');
      const review = { id: randomUUID(), issueId: i.id, workspaceId: w.id, actorId: actor.id, sessionId: actor.sessionId, candidateId: i.candidate.id, snapshotId: i.candidate.snapshotId, stage: i.stage ?? 'QA', verdict: a.verdict, reason: a.reason, ...(a.humanSummary ? { humanSummary: a.humanSummary } : {}), at: new Date(this.now()).toISOString() };
      s.put('review', review, w.id);
      recordHandoff(s, {
        workspaceId: w.id, issueId: i.id,
        stage: review.stage === 'FINAL' ? 'FINAL_REVIEW' : 'PRE_QA_REVIEW',
        actor, verdict: review.verdict,
        title: review.stage === 'FINAL' ? `Final lead review (${review.verdict})` : `Initial lead review (${review.verdict})`,
        body: review.humanSummary ?? review.reason, refId: review.id, now: this.now,
      });
      if (a.verdict === 'FAIL') { i.state = 'LEAD_REJECTED'; i.stage = null; }
      else if (i.stage === 'PRE_QA') { i.initialReview = review.id; i.state = 'QA_TEST'; i.stage = null; const run = queueQa(s, i, automatedActor(s, actor)); if (run) s.event(w.id,actor,'qa_dispatched',run.id,{ candidateId: i.candidate.id }); }
      else { i.finalReview = review.id; i.state = 'USER_ACCEPTANCE'; i.stage = null; }
      return this.save(actor, op, i, { reviewId: review.id, verdict: review.verdict, reason: review.reason });
    }
    if (op === 'issue_transition') {
      const grant = actor.role === 'human' && !a.grantId ? null : this.useGrant(actor,i,a.action,a.grantId);
      if (a.action === 'hold') {
        if (['DONE', 'ABANDONED', 'ON_HOLD'].includes(i.state)) throw new DomainError('INVALID_TRANSITION', 'Only active issues can be held');
        i.savedState = { state: i.state, stage: i.stage }; i.state = 'ON_HOLD';
      } else if (a.action === 'resume') {
        if (i.state !== 'ON_HOLD' || !i.savedState) throw new DomainError('INVALID_TRANSITION', 'Issue is not on hold');
        i.state = i.savedState.state; i.stage = i.savedState.stage; i.savedState = null;
        if (i.state === 'IN_PROGRESS') { i.state = 'NOT_STARTED'; i.lease = null; }
      } else if (a.action === 'abandon') {
        if (['DONE', 'ABANDONED'].includes(i.state)) throw new DomainError('INVALID_TRANSITION', 'Issue is already terminal');
        if (s.list<Issue>('issue', w.id).some(child => child.parentId === i.id && !['DONE', 'ABANDONED'].includes(child.state))) throw new DomainError('CHILD_DISPOSITION_REQUIRED', 'Resolve active children explicitly before abandoning the parent');
        i.state = 'ABANDONED'; i.lease = null;
      } else {
        if (!['DONE', 'ABANDONED'].includes(i.state)) throw new DomainError('INVALID_TRANSITION', 'Only terminal issues can reopen');
        if (i.scopeDecisionId && scopeState(s,i).decision?.action !== 'RESTORE') throw new DomainError('SCOPE_RESTORE_REQUIRED','A human must restore this excluded scope before reopening the child');
        this.invalidate(i); i.state = 'NOT_STARTED';
        if (i.parentId) {
          for (const anc of ancestors(s, i)) {
            if (anc.state === 'DONE' || anc.candidate || anc.lease) { this.invalidate(anc); if (!['ON_HOLD','ABANDONED'].includes(anc.state)) anc.state = 'IN_PROGRESS'; this.save(actor,'child_reopened',anc,{ childId: i.id }); }
          }
        }
      }
      return this.save(actor, op, i, { reason: a.reason,...(grant ? { grantId: grant.id,grantorId: grant.grantorId } : {}) });
    }
    throw new DomainError('CAPABILITY_UNSUPPORTED', 'Operation is not implemented', 501);
  }
}
