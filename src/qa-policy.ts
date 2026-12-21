import { Actor, CheckRun, DomainError, GitSubmission, IntegrationManifest, Issue, QaReport, Run, Snapshot, Workspace, ownsIssueExecution } from './contracts.js';
import { Store, canonical, hash } from './store.js';
import { verifySnapshot } from './snapshots.js';
import { submissionEntries } from './git.js';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { inside } from './paths.js';
import { currentPlan, isAggregate, planChildren, planCoverage } from './planning.js';
import { isDisabled } from './identities.js';
import { inScopeChildren, scopeState } from './scope.js';
import { rootIssue } from './hierarchy.js';
import { getCheckProfile, prepareAcceptance, profileApproved } from './acceptance.js';

export function candidateSnapshot(store: Store, issue: Issue) {
  if (!issue.candidate?.snapshotId) throw new DomainError('SNAPSHOT_REQUIRED','Seal the complete delivery before QA or acceptance');
  if (!issue.candidate.runId || issue.unmanagedExecution) throw new DomainError('EXECUTION_BINDING_REQUIRED','Legacy unbound candidates cannot enter QA or delivery acceptance');
  const producer = store.get<Run>('run',issue.candidate.runId);
  const actor = store.get<Actor>('actor',issue.candidate.workerId);
  if (producer.state !== 'SUCCEEDED' || (producer.kind !== undefined && producer.kind !== 'implementation') || !producer.providerSessionId || producer.issueId !== issue.id || producer.workspaceId !== issue.workspaceId || producer.executionActorId !== actor.id || producer.executionRoot !== issue.candidate.executionRoot || producer.actorId !== actor.principalId || actor.runId !== producer.id || actor.sessionId !== issue.candidate.sessionId) throw new DomainError('EXECUTION_EVIDENCE_REQUIRED','Reviewed artifacts require a successfully stopped bound implementation producer');
  const snapshot = store.get<Snapshot>('snapshot',issue.candidate.snapshotId);
  if (snapshot.issueId !== issue.id || snapshot.candidateId !== issue.candidate.id || snapshot.workspaceId !== issue.workspaceId) throw new DomainError('EVIDENCE_STALE','Snapshot does not belong to this candidate');
  verifySnapshot(snapshot); return snapshot;
}
export function integrationManifest(store: Store, issue: Issue): IntegrationManifest | undefined {
  if (!isAggregate(store,issue)) return undefined;
  const coverage = planCoverage(store,issue); const plan = currentPlan(store,issue);
  if (!plan || !coverage.ready) throw new DomainError('PLAN_NOT_READY','Integration requires current complete criterion coverage',409,{ blockers: coverage.blocking });
  const children = inScopeChildren(store,issue);
  if (children.some(child => child.state !== 'DONE')) throw new DomainError('CHILDREN_INCOMPLETE','Finish every in-scope child before preparing integration');
  const leafChildren = (node: Issue): Issue[] => {
    if (node.candidate?.snapshotId) return [node];
    const subs = inScopeChildren(store, node);
    return subs.length ? subs.flatMap(leafChildren) : [node];
  };
  const manifest = children.flatMap(leafChildren).map(child => {
    const digest = acceptanceDigest(store,child);
    if (child.acceptedDigest !== digest || !store.list<any>('delivery_approval',issue.workspaceId).some(a => a.issueId === child.id && a.digest === digest && a.decision === 'ACCEPT' && store.get<Actor>('actor',a.actorId).role === 'human')) throw new DomainError('CHILD_ACCEPTANCE_STALE','Integration requires each exact accepted child snapshot');
    const snapshot = store.get<Snapshot>('snapshot',child.candidate!.snapshotId!);
    const git = child.gitSubmissionId ? store.get<GitSubmission>('git_submission',child.gitSubmissionId) : null;
    if (child.artifactMode === 'git' && (!git || git.state !== 'VERIFIED' || git.candidateId !== child.candidate!.id || git.snapshotId !== snapshot.id)) throw new DomainError('GIT_EVIDENCE_STALE','Integration requires historical verified child commits');
    return { issueId: child.id,candidateId: child.candidate!.id,snapshotId: snapshot.id,snapshotHash: snapshot.hash,digest,...(git ? { commitUrl: submissionEntries(git)[0]?.url } : {}) };
  }).sort((a,b) => a.issueId.localeCompare(b.issueId));
  const excluded = planChildren(store,issue).map(child => ({ child,scope: scopeState(store,child) })).filter(v => v.scope.status === 'EXCLUDED').map(({ child,scope }) => ({ issueId: child.id,decisionId: scope.decision!.id,decisionHash: scope.decision!.hash,replacementIds: scope.decision!.replacements.map(r => r.issueId).sort() })).sort((a,b) => a.issueId.localeCompare(b.issueId));
  const body = { planScopeHash: plan.scopeHash,children: manifest,...(excluded.length ? { excluded } : {}) };
  return { planId: plan.id,...body,hash: hash(canonical(body)) };
}
export function validateIntegration(store: Store, issue: Issue) {
  const current = integrationManifest(store,issue);
  if (current && (!issue.candidate?.integration || issue.candidate.integration.hash !== current.hash || issue.candidate.integration.planScopeHash !== current.planScopeHash || hash(canonical({ planScopeHash: issue.candidate.integration.planScopeHash,children: issue.candidate.integration.children,...(issue.candidate.integration.excluded ? { excluded: issue.candidate.integration.excluded } : {}) })) !== current.hash)) throw new DomainError('INTEGRATION_STALE','Integration must reference the current accepted child manifest and ready plan');
  return current;
}
export function queueQa(store: Store, issue: Issue, automated = false) {
  if (!issue.qaAssignee || !issue.qaHarness || !issue.checkProfileIds?.length || isDisabled(store, issue.qaAssignee)) return null;
  const snapshot = candidateSnapshot(store,issue);
  validateIntegration(store,issue);
  if (store.list<Run>('run',issue.workspaceId).some(r => r.issueId === issue.id && ownsIssueExecution(r))) throw new DomainError('RUN_EXISTS','Reconcile live execution before QA dispatch');
  for (const profileId of issue.checkProfileIds) {
    const profile = getCheckProfile(store,profileId);
    if (profile.workspaceId !== issue.workspaceId) throw new DomainError('SCOPE_DENIED','Check profile belongs to another workspace',403);
    if (!profileApproved(profile)) throw new DomainError('PROFILE_NOT_APPROVED','Use an approved check command',409,{ profileId });
  }
  prepareAcceptance(store,store.get<Workspace>('workspace',issue.workspaceId),issue,issue.candidate!.designId);
  const run: Run = { id: randomUUID(), issueId: issue.id, workspaceId: issue.workspaceId, actorId: issue.qaAssignee, harness: issue.qaHarness, kind: 'qa', candidateId: issue.candidate!.id, snapshotId: snapshot.id, state: 'QUEUED', version: 1, createdAt: new Date().toISOString(), designId: issue.candidate!.designId, scopeRevision: issue.scopeRevision, checkProfileIds: [...issue.checkProfileIds], ...(automated ? { automation: true as const } : {}) };
  store.put('run',run,issue.workspaceId); return run;
}
export function qaChecksPending(checks: Pick<CheckRun, 'state'>[]) {
  return checks.some(check => ['QUEUED','RUNNING','UNCERTAIN'].includes(check.state));
}

export function validateQaReport(store: Store, issue: Issue, actor: Actor, report: QaReport) {
  const snapshot = candidateSnapshot(store,issue);
  validateIntegration(store,issue);
  const run = store.get<Run>('run',report.runId);
  if (run.kind !== 'qa' || run.state !== 'RUNNING' || actor.runId !== run.id || run.executionActorId !== actor.id || report.actorId !== actor.id || report.sessionId !== actor.sessionId || issue.qaAssignee !== (actor.principalId ?? actor.id) || report.snapshotId !== snapshot.id || report.candidateId !== issue.candidate!.id || report.sessionId === issue.candidate!.sessionId || run.candidateId !== issue.candidate!.id) throw new DomainError('REVIEW_INDEPENDENCE_REQUIRED','Report must come from this independent assigned QA run');
  verifySnapshot(snapshot,run.executionRoot!,true);
  if (new Set(report.results.map(r => r.criterionId)).size !== issue.criteria.length || report.results.length !== issue.criteria.length || report.results.some(r => !issue.criteria.includes(r.criterionId))) throw new DomainError('QA_COVERAGE_REQUIRED','Report every assigned criterion exactly once');
  const checks = store.list<CheckRun>('check',issue.workspaceId).filter(c => c.runId === run.id);
  if (qaChecksPending(checks)) throw new DomainError('CHECKS_PENDING','All checks must be settled before reporting');
  for (const result of report.results) {
    for (const id of result.evidenceIds) {
      const check = store.get<CheckRun>('check',id);
      if (check.runId !== run.id || check.snapshotId !== snapshot.id || check.actorId !== actor.id || !check.criteria.includes(result.criterionId)) throw new DomainError('EVIDENCE_STALE','Test evidence belongs to another run, snapshot, or criterion');
      if (result.result === 'PASS' && check.state !== 'PASSED') throw new DomainError('EVIDENCE_MISSING','A failed or incomplete check is not passing evidence');
      for (const file of check.testFiles) if (hash(readFileSync(inside(run.executionRoot!,file.path))) !== file.hash) throw new DomainError('EVIDENCE_STALE','Referenced QA test source changed; run a fresh check');
    }
    if (['PASS','FAIL'].includes(result.result) && !result.evidenceIds.length) throw new DomainError('EVIDENCE_MISSING','Passing and failing criteria require captured test evidence; use BLOCKED or NOT_RUN when unavailable');
  }
  if (report.findings.some(f => !issue.criteria.includes(f.criterionId))) throw new DomainError('QA_COVERAGE_REQUIRED','Findings must identify an assigned criterion');
  const referenced = new Set(report.results.flatMap(r => r.evidenceIds));
  if (report.verdict === 'PASS' && (report.results.some(r => r.result !== 'PASS') || report.findings.some(f => f.severity === 'BLOCKER' || f.severity === 'MAJOR') || (run.checkProfileIds ?? []).some(id => !checks.some(c => c.profileId === id && c.state === 'PASSED' && referenced.has(c.id))))) throw new DomainError('EVIDENCE_MISSING','QA cannot pass with missing checks, failed criteria, or BLOCKER/MAJOR findings');
  if (report.verdict === 'FAIL' && (!report.findings.length || !report.results.some(r => r.result === 'FAIL'))) throw new DomainError('FINDING_REQUIRED','QA rejection requires a failed criterion and reproducible finding');
}
export function acceptanceDigest(store: Store, issue: Issue) {
  const snapshot = candidateSnapshot(store,issue);
  for (const [id,stage] of [[issue.initialReview,'PRE_QA'],[issue.qaReview,'QA'],[issue.finalReview,'FINAL']]) {
    if (!id) throw new DomainError('EVIDENCE_MISSING','Current lead and QA reviews are required');
    const review = store.get<any>('review',id);
    if (review.issueId !== issue.id || review.candidateId !== issue.candidate!.id || review.snapshotId !== snapshot.id || review.stage !== stage || review.verdict !== 'PASS') throw new DomainError('EVIDENCE_STALE','Review does not approve the current snapshot');
    if (stage === 'QA') { const report = store.get<QaReport>('qa_report',review.reportId); if (report.verdict !== 'PASS' || report.snapshotId !== snapshot.id || store.get<Run>('run',report.runId).state !== 'SUCCEEDED') throw new DomainError('EVIDENCE_STALE','Independent QA has not completed successfully'); }
  }
  const root = rootIssue(store, issue);
  const design = root.designId ? store.get<any>('design',root.designId) : null;
  if (!design || design.status !== 'APPROVED' || design.id !== issue.candidate!.designId) throw new DomainError('APPROVAL_STALE','The candidate must match the current approved design');
  if (design.requirementDescription !== root.description) throw new DomainError('DESIGN_SCOPE_STALE','Current acceptance requires a design bound to the requirement scope');
  const workspace = store.get<Workspace>('workspace',issue.workspaceId);
  if (issue.artifactMode !== 'artifact' && root.designBindingId && root.designBindingId !== workspace.gitBindingId) throw new DomainError('DESIGN_BINDING_STALE','Approve the reopened scope against its current repository binding');
  const git = issue.gitSubmissionId ? store.get<GitSubmission>('git_submission',issue.gitSubmissionId) : null;
  const integration = validateIntegration(store,issue);
  const policy = issue.candidate!.digestPolicy ?? (integration ? 3 : 2);
  const gitSegment = git ? (policy >= 4
    ? { id: git.id,bindingId: git.bindingId,entries: submissionEntries(git) }
    : { id: git.id,bindingId: git.bindingId,sha: submissionEntries(git)[0]?.sha,repository: submissionEntries(git)[0]?.repository,subdirectory: submissionEntries(git)[0]?.subdirectory }) : null;
  return hash(canonical({ policyVersion: policy, designId: issue.candidate!.designId, scopeRevision: issue.scopeRevision, candidateId: issue.candidate!.id, snapshotHash: snapshot.hash, initialReview: issue.initialReview, qaReview: issue.qaReview, finalReview: issue.finalReview, artifactMode: issue.artifactMode, gitBindingId: issue.artifactMode === 'artifact' ? null : workspace.gitBindingId ?? null, git: gitSegment,...(integration ? { integrationHash: integration.hash } : {}) }));
}
