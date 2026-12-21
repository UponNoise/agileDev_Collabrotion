import type {
  Actor,
  AutomationPause,
  AgentRole,
  CheckProfile,
  CheckRun,
  Coverage,
  Design,
  GitAttempt,
  GitRepositoryEntry,
  GitSubmission,
  Harness,
  Issue,
  InboxKind,
  JoinHarness,
  Plan,
  Run,
  ScopeState,
  Snapshot,
  Workspace
} from '../src/contracts';
import type { DecisionRiskView, DefectObservation, DefectRecord, DefectSeverity } from '../src/defect-contracts';

export type DisplayIssue = Issue & { url: string; titleSuffix: string; iterationId?: string | null; legacyIterationLabel?: string | null; scope?: { status: ScopeState['status']; decisionId: string | null; action: string | null; blocking: string[] } };
export type View = 'backlog' | 'board' | 'reviews' | 'runs' | 'settings' | 'decisions';
export interface InboxSettings {
  workspaceId: string; version: number; agingThresholdHours: number; updatedAt: string | null; updatedBy: string | null;
}
type ActorIdentity = Pick<Actor, 'id' | 'name'>;
export interface InboxEntry {
  id: string; kind: InboxKind; workspaceId: string; workspaceName: string; issueId: string; key: string; title: string; url: string;
  target: { issueVersion: number; revisionHash: string | null; designId?: string; designHash?: string; candidateId?: string | null; digest?: string | null; runId?: string; runVersion?: number; fence?: number; parentId?: string; parentVersion?: number; decisionId?: string | null; messageId?: string; defectId?: string; defectVersion?: number; requestId?: string; requestVersion?: number };
  automation?: Pick<AutomationPause, 'reason' | 'detail'>;
  join?: { requestId: string; name: string; role: AgentRole; harness: JoinHarness; entry: boolean; requestedAt: string; expiresAt: string; existing: Pick<Actor, 'id' | 'name' | 'role'>[] };
  runner?: { profileId: string; name: string; command: string; args: string[]; timeoutMs: number; reason: string; proposerId: string; proposerName: string; proposedAt: string };
  grantRequest?: { requestId: string; action: 'abandon'; requesterId: string; requesterName: string; requesterRole: AgentRole; reason: string; requestedAt: string; expiresAt: string };
  question?: { body: string; senderId: string; senderName: string };
  defect?: { key: string; proposedSeverity: DefectSeverity; reporterId: string | null; reporterName: string | null; summary: string; confirmable: boolean };
  pendingBy: ActorIdentity | null;
  abandonment?: { by: ActorIdentity; at: string; reason: string; granted: boolean } | null;
  blocking: boolean; status: 'WAITING' | 'BLOCKED' | 'READY_TO_COMPLETE'; blockers: string[]; nextAction: string;
  pendingSince: string | null; pendingSequence: number | null; ageMs: number | null; ageProvenance: 'AUDIT_EVENT' | 'UNAVAILABLE'; clockSkew: boolean;
}
export interface UiStatus { authenticated: boolean; ownerClaimed: boolean; actor?: Actor; csrf?: string }
export interface GitEntryView extends GitRepositoryEntry { attempt: GitAttempt | null }
export type GitSubmissionView = Omit<GitSubmission, 'entries'> & { entries: GitEntryView[] };
export interface WorkspaceData {
  workspace: Workspace;
  cursor: number;
  total: number;
  nextOffset: number | null;
  issues: DisplayIssue[];
  statusCounts: Record<string, number>;
  activeRuns: (Pick<Run, 'id' | 'issueId' | 'state' | 'actorId' | 'harness' | 'createdAt'> & { kind: NonNullable<Run['kind']>; startedAt: string | null })[];
  actors: Actor[];
  profiles: CheckProfile[];
  designs: Pick<Design, 'id' | 'issueId' | 'status'>[];
  connections: { id: string; actorId: string; client: { name: string; version: string }; initializedAt: string }[];
  dispatchHarnesses?: string[];
}
export interface WakeSettingsData {
  settings: { workspaceId: string; enabled: boolean; version: number };
  modes: { harness: Harness; fresh: 'AVAILABLE' | 'UNVERIFIED'; resume: 'UNVERIFIED'; queue: 'UNVERIFIED' }[];
}
export type TranscriptKind = 'status' | 'thought' | 'message' | 'tool_call' | 'tool_result' | 'file_diff' | 'error';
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
export interface CatalogModelView {
  id: string;
  label: string;
  effort: string | null;
  tier: 'frontier' | 'workhorse' | 'fast';
  recommendedRoles: string[];
  tags: string[];
}
export interface HarnessCatalogView {
  id: string;
  name: string;
  installed: boolean;
  version: string | null;
  authStatus: 'READY' | 'LOGIN_REQUIRED' | 'UNKNOWN';
  discoverySource: string;
  automationSupported?: boolean;
  detectedPaths?: string[];
  lastSeenAt?: string | null;
  models: CatalogModelView[];
  updatedAt: string;
}
export interface McpSetupView {
  serverName: string;
  command: string;
  args: string[];
  env: Record<string, string>;
}
export interface ModelCatalogView {
  version: 1;
  catalogDir: string;
  updatedAt: string;
  mcpSetup?: McpSetupView;
  harnesses: HarnessCatalogView[];
}
export interface IssueMessageView {
  id: string;
  workspaceId: string;
  issueId: string;
  sender: { actorId: string; principalId: string; role: Actor['role']; runId?: string };
  recipient: { kind: 'owner' } | { kind: 'actor'; actorId: string; role: Exclude<Actor['role'], 'human'> };
  kind: 'QUESTION' | 'REPLY' | 'NOTE';
  body: string;
  replyTo: string | null;
  createdAt: string;
  delivery?: { runId: string; harness: Harness; mode: 'fresh'; state: string; reason?: string };
}
export interface LastRejectionView {
  stage: 'PRE_QA' | 'QA' | 'FINAL' | 'USER';
  at: string;
  reason: string | null;
  findingCount: number;
  evidenceKind: string | null;
  evidenceId: string | null;
  candidateId: string;
}
export interface IssueHandoffView {
  id: string;
  workspaceId: string;
  issueId: string;
  stage: 'DESIGN' | 'DELIVERY' | 'PRE_QA_REVIEW' | 'QA_REPORT' | 'FINAL_REVIEW' | 'ALERT';
  actorId: string;
  actorName: string;
  role: Actor['role'];
  verdict?: 'SUBMITTED' | 'PASS' | 'FAIL' | 'BLOCKED';
  title: string;
  body: string;
  testPlan?: string;
  files?: string[];
  criteria?: { id: string; result: string; reason?: string }[];
  refId?: string;
  createdAt: string;
}
export interface IssueData {
  issue: DisplayIssue;
  parent: Issue | null;
  design: Design | null;
  revision: number | null;
  designHistory: Design[];
  deliveryDigest: string | null;
  decisionRisks?: DecisionRiskView;
  designRisks?: DecisionRiskView;
  authorizationScopeHash: string;
  git: GitSubmissionView | null;
  closureBlocked: string[];
  defects?: { observation: DefectObservation };
  readiness: { ready: boolean; blocking: string[] };
  executionRecovery: { required: boolean; fence: number; candidateId: string | null };
  lastRejection?: LastRejectionView | null;
  discussion?: { visibleCount: number; pendingCount: number; questions: { id: string; senderId: string; senderRole: string; preview: string }[] } | null;
  planning: {
    planId: string | null;
    ready: boolean;
    status: string;
    blocking: string[];
    children: Coverage['children'];
  } | null;
  nextActions: { operation: string; args: Record<string, unknown> }[];
  history: {
    sequence: number;
    actorId: string;
    actorName: string;
    operation: string;
    targetId: string;
    data: unknown;
    at: string;
  }[];
  nextAfter: number | null;
  evidence: { kind: string; id: string; state?: string; verdict?: string; createdAt?: string }[];
  checks: CheckRun[];
  runs: Run[];
  handoffs?: IssueHandoffView[];
  snapshot: Omit<Snapshot, 'root'> | null;
}
export interface PlanData {
  issue: DisplayIssue;
  plan: Plan | null;
  coverage: Coverage & { totalCriteria: number; nextOffset: number | null };
  children: DisplayIssue[];
  history: Pick<Plan, 'id' | 'mode' | 'createdAt' | 'hash'>[];
}
export interface ScopeData {
  issue: DisplayIssue;
  design: Design | null;
  scopeHash: string;
  children: { issue: DisplayIssue; scopeHash: string; scope: ScopeState }[];
  total: number;
  nextOffset: number | null;
}
export class ApiError extends Error {
  constructor(
    public code: string,
    message: string,
    public status: number
  ) {
    super(message);
  }
}
let csrf: string | null = null;
export function setCsrf(value: string | null) {
  csrf = value;
}
export async function request<T>(path: string, body?: unknown): Promise<T> {
  const response = await fetch(path, {
    method: body === undefined ? 'GET' : 'POST',
    credentials: 'same-origin',
    cache: 'no-store',
    redirect: 'error',
    signal: AbortSignal.timeout(10000),
    headers:
      body === undefined ? {} : { 'content-type': 'application/json', ...(csrf ? { 'x-csrf-token': csrf } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const data = await response.json();
  if (!response.ok || data.ok === false)
    throw new ApiError(
      data.error?.code ?? 'REQUEST_FAILED',
      data.error?.message ?? 'The local request failed',
      response.status
    );
  return data;
}
export async function command<T>(operation: string, input: object): Promise<T> {
  return (await request<{ result: T }>(`/api/command/${operation}`, input)).result;
}
export const loadIssue = (workspaceId: string, issueId: string) =>
  command<IssueData>('ui_issue', { workspaceId, issueId, limit: 1 });
export type { DefectRecord };
export const mutation = <T>(operation: string, input: object) =>
  command<T>(operation, {
    ...input,
    idempotencyKey: (input as Record<string, unknown>).idempotencyKey ?? crypto.randomUUID()
  });
export const formKey = (data: FormData) => ({ idempotencyKey: String(data.get('idempotencyKey')) });
export const lines = (value: FormDataEntryValue | null) =>
  String(value ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
export const errorText = (error: unknown) =>
  error instanceof ApiError
    ? `${error.code}: ${error.message}`
    : 'The local service could not be reached. Your input has been kept.';
export const dateText = (value?: string | number | null) => (value ? new Date(value).toLocaleString() : 'Not recorded');
export const harnessName = (value?: string | null) =>
  value === 'codex' ? 'Codex' : value === 'dsh' ? 'DSH' : value === 'claude-code' ? 'Claude Code' : value === 'agy' ? 'Antigravity' : '—';
export function stateLabel(issue: Issue, designs: WorkspaceData['designs'] = []) {
  if (
    issue.state === 'NOT_STARTED' &&
    !issue.parentId &&
    designs.find((d) => d.id === issue.designId)?.status === 'IN_REVIEW'
  )
    return 'Design review';
  if (issue.state === 'LEAD_REVIEW') return issue.stage === 'FINAL' ? 'Final lead review' : 'Initial lead review';
  return (
    (
      {
        NOT_STARTED: 'Not started',
        IN_PROGRESS: 'In development',
        LEAD_REJECTED: 'Lead rejected',
        QA_TEST: 'QA testing',
        QA_REJECTED: 'QA rejected',
        USER_ACCEPTANCE: 'User acceptance',
        USER_REJECTED: 'User rejected',
        ON_HOLD: 'On hold',
        ABANDONED: 'Abandoned',
        DONE: 'Implemented'
      } as Record<string, string>
    )[issue.state] ?? issue.state
  );
}
