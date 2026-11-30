import { useDateText } from './Preferences';
import { useText } from './Preferences';
import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import type { Grant, Issue, Workspace } from '../src/contracts';
import { ApiError, command, errorText, formKey, harnessName, lines, mutation } from './api';
import type { IssueData, ScopeData, WorkspaceData } from './api';
import { AsyncForm, Field, Modal, Status } from './components';
import { harnessChoices } from './harness-options';
import { isActiveAgent } from './work-model';
import { PlanningForm } from './Planning';

type ReviewedMutation = (operation: string, input: object) => Promise<unknown>;

export type IssueDialog = {
  id: string;
  kind:
    | 'create'
    | 'design'
    | 'assignment'
    | 'qa'
    | 'transition'
    | 'restore'
    | 'dispatch'
    | 'git'
    | 'grants'
    | 'decomposition'
    | 'scope'
    | 'plan';
  packet?: IssueData;
  refreshed?: boolean;
  parent?: Issue;
  pickWorkspace?: boolean;
  defaultWorkspaceId?: string;
  action?: 'hold' | 'resume' | 'abandon' | 'reopen';
};
export function IssueForm({
  dialog,
  workspace,
  workspaces,
  onClose,
  onSaved,
  onReload,
  onCreated
}: {
  dialog: IssueDialog;
  workspace: WorkspaceData | null;
  workspaces: readonly Workspace[];
  onClose(): void;
  onSaved(): void;
  onReload(packet: IssueData): void;
  onCreated?(issue: Issue): void;
}) {
  const t = useText();
  const packet = dialog.packet;
  const issue = packet?.issue;
  const root = packet?.parent ?? issue;
  const base = issue
    ? { workspaceId: issue.workspaceId, issueId: issue.id, expectedVersion: issue.version }
    : { workspaceId: workspace?.workspace.id };
  const done = () => {
    onSaved();
    onClose();
  };
  const reloadNotice = dialog.refreshed ? (
    <p className="notice" role="status">{t('Review the updated evidence before deciding again.')}</p>
  ) : null;
  const reviewedMutation: ReviewedMutation = async (operation, input) => {
    try {
      return await mutation(operation, input);
    } catch (error) {
      if (issue && error instanceof ApiError && ['VERSION_CONFLICT', 'APPROVAL_STALE', 'DECISION_RISKS_STALE'].includes(error.code)) {
        const current = await command<IssueData>('ui_issue', { workspaceId: issue.workspaceId, issueId: issue.id });
        onReload(current);
      }
      throw error;
    }
  };
  const footer = (label: string) => (
    <footer className="form-footer">
      <button type="button" onClick={onClose}>
        {t('Cancel')}
      </button>
      <button className="primary" type="submit">
        {t(label)}
      </button>
    </footer>
  );
  if (dialog.kind === 'create' && !dialog.parent) {
    const defaultWorkspace = workspaces.find(item => item.id === dialog.defaultWorkspaceId) ?? workspace?.workspace ?? workspaces[0];
    if (!defaultWorkspace) return null;
    return (
      <Modal title={t('New requirement')} subtitle={dialog.pickWorkspace ? undefined : defaultWorkspace.name} onClose={onClose}>
        <AsyncForm
          onDone={done}
          onSave={async (data) => {
            const selected = dialog.pickWorkspace ? workspaces.find(item => item.id === data.get('workspaceId')) : defaultWorkspace;
            if (!selected) throw new Error(t('Workspace unavailable'));
            const result = await mutation<{ issue: Issue }>('issue_create', {
              workspaceId: selected.id,
              ...formKey(data),
              title: String(data.get('title')),
              description: String(data.get('description') ?? ''),
              ...(!selected.commonDir
                ? { artifactMode: 'artifact', artifactReason: 'Non-Git workspace delivery' }
                : {})
            });
            onCreated?.(result.issue);
          }}
        >
          <div className="form-body">
            {dialog.pickWorkspace ? <Field label={t('Workspace')}>
              <select name="workspaceId" defaultValue={defaultWorkspace.id} required>
                {workspaces.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
              </select>
            </Field> : null}
            <Field label={t('Title')}>
              <input
                name="title"
                maxLength={300}
                required
                autoFocus
                placeholder={t('What should this requirement achieve?')}
              />
            </Field>
            <Field label={t('What you want (optional)')}>
              <textarea name="description" rows={5} />
            </Field>
          </div>
          {footer('Create')}
        </AsyncForm>
      </Modal>
    );
  }
  if (!workspace) return null;
  if (dialog.kind === 'create')
    return (
      <Modal
        title={t('New task')}
        subtitle={dialog.parent?.title}
        onClose={onClose}
      >
        <AsyncForm
          onDone={done}
          onSave={(data) =>
            mutation('issue_create', {
              workspaceId: workspace.workspace.id,
              ...formKey(data),
              ...(dialog.parent
                ? { parentId: dialog.parent.id, expectedParentVersion: dialog.parent.version }
                : {}),
              title: String(data.get('title')),
              description: String(data.get('description')),
              criteria: lines(data.get('criteria'))
            })
          }
        >
          <div className="form-body">
            <p className="notice">
              {t('New issues start as Not started. Assignment and dates are optional.')}
            </p>
            <Field
              label={t('Title')}
              hint={t('Use [Type] Area: action -> outcome. The parent prefix is added automatically.')}
            >
              <input
                name="title"
                maxLength={300}
                required
                placeholder={t('[Feature] Area: action -> outcome')}
              />
            </Field>
            <Field label={t('Requirement description')}>
              <textarea name="description" rows={5} />
            </Field>
            <Field
              label={t('Acceptance criteria')}
              hint={t('One criterion ID per line. Tasks reference the parent design criteria.')}
            >
              <textarea name="criteria" rows={3} />
            </Field>
          </div>
          {footer(t('Create task'))}
        </AsyncForm>
      </Modal>
    );
  if (!packet || !issue || !root) return null;
  if (dialog.kind === 'restore')
    return <RestoreScopeForm issue={issue} onClose={onClose} onSaved={onSaved} />;
  if (dialog.kind === 'decomposition')
    return <PlanningForm packet={packet} onClose={onClose} onSaved={onSaved} />;
  if (dialog.kind === 'grants')
    return <GrantForm packet={packet} workspace={workspace} onClose={onClose} onSaved={onSaved} reviewedMutation={reviewedMutation} reloadNotice={reloadNotice} />;
  if (dialog.kind === 'scope')
    return (
      <Modal title={t('Edit requirement scope')} subtitle={issue.key} onClose={onClose}>
        <AsyncForm
          onDone={done}
          onSave={(data) =>
            mutation('issue_update', {
              ...base,
              ...formKey(data),
              description: String(data.get('description')),
              ...(issue.parentId ? { criteria: lines(data.get('criteria')) } : {})
            })
          }
        >
          <div className="form-body">
            <p className="notice">
              {t(
                'Scope changes invalidate current delivery evidence. A top-level requirement also receives a new draft design. Active execution must be reconciled first.'
              )}
            </p>
            <Field label={t('Requirement description')}>
              <textarea
                name="description"
                required
                maxLength={65536}
                rows={8}
                defaultValue={issue.description}
              />
            </Field>
            {issue.parentId ? (
              <Field
                label={t('Mapped parent criteria')}
                hint={t('One approved parent criterion ID per line.')}
              >
                <textarea name="criteria" rows={3} defaultValue={issue.criteria.join('\n')} />
              </Field>
            ) : null}
          </div>
          {footer('Save scope')}
        </AsyncForm>
      </Modal>
    );
  if (dialog.kind === 'plan')
    return (
      <Modal title={t('Edit plan')} subtitle={issue.key} onClose={onClose}>
        <AsyncForm
          onDone={done}
          onSave={(data) =>
            mutation('issue_update', {
              ...base,
              ...formKey(data),
              title: String(data.get('title')),
              priority: Number(data.get('priority')),
              plannedStart: data.get('start') || null,
              dueDate: data.get('due') || null,
              estimate: data.get('estimate')
                ? {
                    value: Number(data.get('estimate')),
                    unit: String(data.get('unit')),
                    confidence: String(data.get('confidence'))
                  }
                : null
            })
          }
        >
          <div className="form-body">
            <Field label={t('Title')}>
              <input name="title" required maxLength={300} defaultValue={issue.titleSuffix} />
            </Field>
            <Field label={t('Priority')}>
              <select name="priority" defaultValue={issue.priority}>
                {[0, 1, 2, 3, 4].map((value) => (
                  <option value={value} key={value}>
                    {value === 0 ? t('0 · Highest') : String(value)}
                  </option>
                ))}
              </select>
            </Field>
            <Field label={t('Planned start')}>
              <input type="date" name="start" defaultValue={issue.plannedStart ?? ''} />
            </Field>
            <Field label={t('Due date')}>
              <input type="date" name="due" defaultValue={issue.dueDate ?? ''} />
            </Field>
            <Field label={t('Iteration ID')} hint={t('Saving this plan preserves iteration membership.')}>
              <input readOnly value={issue.iterationId ?? t('Not set')} />
            </Field>
            <Field label={t('Legacy iteration label')} hint={t('Historical labels are read-only and do not create iteration records.')}>
              <input readOnly value={issue.legacyIterationLabel ?? issue.iteration ?? t('Not set')} />
            </Field>
            <Field label={t('Estimate')} hint={t('Optional forecast, not measured effort.')}>
              <input
                name="estimate"
                type="number"
                min="0.01"
                max="100000"
                step="any"
                defaultValue={issue.estimate?.value ?? ''}
              />
            </Field>
            <Field label={t('Estimate unit')}>
              <select name="unit" defaultValue={issue.estimate?.unit ?? 'hours'}>
                <option value="hours">{t('Hours')}</option>
                <option value="points">{t('Points')}</option>
              </select>
            </Field>
            <Field label={t('Estimate confidence')}>
              <select name="confidence" defaultValue={issue.estimate?.confidence ?? 'low'}>
                <option value="low">{t('Low')}</option>
                <option value="medium">{t('Medium')}</option>
                <option value="high">{t('High')}</option>
              </select>
            </Field>
            <p className="muted">{t('These metadata fields preserve current artifact approvals.')}</p>
          </div>
          {footer('Save plan')}
        </AsyncForm>
      </Modal>
    );
  if (dialog.kind === 'design')
    return (
      <Modal title={t('Edit design')} subtitle={`${root.key} · ${root.title}`} onClose={onClose}>
        <AsyncForm
          onDone={done}
          onSave={(data) =>
            mutation('design_set', {
              workspaceId: issue.workspaceId,
              issueId: root.id,
              expectedVersion: root.version,
              ...formKey(data),
              content: String(data.get('content')),
              criteria: lines(data.get('criteria'))
            })
          }
        >
          <div className="form-body">
            <p className="notice">
              {t(
                'Saving creates a new revision and invalidates affected approvals. Active execution must be reconciled first.'
              )}
            </p>
            <Field label={t('Proposed design')}>
              <textarea name="content" required rows={10} defaultValue={packet.design?.content ?? ''} />
            </Field>
            <Field label={t('Acceptance criteria')} hint={t('One criterion ID per line.')}>
              <textarea
                name="criteria"
                required
                rows={4}
                defaultValue={(packet.design?.criteria ?? root.criteria).join('\n')}
              />
            </Field>
          </div>
          {footer('Save draft')}
        </AsyncForm>
      </Modal>
    );
  if (dialog.kind === 'assignment')
    return (
      <Modal title={t('Assign worker')} subtitle={issue.key} onClose={onClose}>
        <AsyncForm
          onDone={done}
          onSave={(data) =>
            mutation('issue_assign', {
              ...base,
              ...formKey(data),
              actorId: String(data.get('actorId')),
              harness: String(data.get('harness'))
            })
          }
        >
          <div className="form-body">
            <Field label={t('Worker')}>
              <select name="actorId" required defaultValue={issue.assignee ?? ''}>
                <option value="" disabled>
                  {t('Select an enrolled worker')}
                </option>
                {workspace.actors
                  .filter((a) => isActiveAgent(a) && a.role === 'worker')
                  .map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.name}
                    </option>
                  ))}
              </select>
            </Field>
            <Field label={t('Harness')}>
              <select name="harness" defaultValue={issue.harness ?? 'codex'}>
                {harnessChoices(workspace.dispatchHarnesses, issue.harness).map((option) => (
                  <option key={option.value} value={option.value}>
                    {t(option.label)}
                  </option>
                ))}
              </select>
            </Field>
            <p className="muted">
              {t('Create logical agents in Settings. Assignment does not start a model run.')}
            </p>
          </div>
          {footer('Save assignment')}
        </AsyncForm>
      </Modal>
    );
  if (dialog.kind === 'qa')
    return (
      <Modal title={t('Configure independent QA')} subtitle={issue.key} onClose={onClose}>
        <AsyncForm
          onDone={done}
          onSave={(data) => {
            const profiles = data.getAll('profiles').map(String);
            if (!profiles.length)
              throw new ApiError('CHECK_REQUIRED', 'Select at least one approved check profile', 400);
            return mutation('qa_configure', {
              ...base,
              ...formKey(data),
              actorId: String(data.get('actorId')),
              harness: String(data.get('harness')),
              checkProfileIds: profiles
            });
          }}
        >
          <div className="form-body">
            <Field label={t('QA reviewer')}>
              <select name="actorId" required defaultValue={issue.qaAssignee ?? ''}>
                <option value="" disabled>
                  {t('Select an independent reviewer')}
                </option>
                {workspace.actors
                  .filter((a) => isActiveAgent(a) && a.role === 'qa')
                  .map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.name}
                    </option>
                  ))}
              </select>
            </Field>
            <Field label={t('QA harness')}>
              <select name="harness" defaultValue={issue.qaHarness ?? 'dsh'}>
                {harnessChoices(workspace.dispatchHarnesses, issue.qaHarness).map((option) => (
                  <option key={option.value} value={option.value}>
                    {t(option.label)}
                  </option>
                ))}
              </select>
            </Field>
            <h3>{t('Approved check profiles')}</h3>
            {workspace.profiles.map((profile) => (
              <label className="check-row" key={profile.id}>
                <input
                  type="checkbox"
                  name="profiles"
                  value={profile.id}
                  defaultChecked={issue.checkProfileIds?.includes(profile.id)}
                />
                <span>
                  {profile.name}
                  <small>{profile.criteria.join(', ')}</small>
                </span>
              </label>
            ))}
            {!workspace.profiles.length ? (
              <p className="muted">{t('Approve a test command in Settings first.')}</p>
            ) : null}
            <p className="muted">
              {t('Configuring QA while this issue waits in QA testing queues a real reviewer run.')}
            </p>
          </div>
          {footer('Save QA configuration')}
        </AsyncForm>
      </Modal>
    );
  if (dialog.kind === 'transition' && dialog.action) {
    const actions = {
      hold: ['Hold issue', 'Why put this on hold?'], resume: ['Resume issue', 'Why resume now?'],
      abandon: ['Abandon issue', 'Why abandon this?'], reopen: ['Reopen issue', 'Why reopen this?']
    };
    const [title, placeholder] = actions[dialog.action];
    const note = dialog.action === 'hold' && !issue.parentId ? t('Pausing this requirement also pauses new task dispatches under it.')
      : dialog.action === 'abandon' && issue.parentId ? t('Once abandoned, this task cannot be dispatched and enters Needs you to exclude or replace its scope.')
      : dialog.action === 'reopen' && packet.parent?.state === 'DONE' ? t('Reopening a task under a completed requirement also reopens the requirement and invalidates its acceptance.')
      : t('This records a lifecycle decision. Stopping or uncertain execution is tracked separately.');
    return (
      <Modal
        title={t(title)}
        subtitle={issue.key}
        onClose={onClose}
      >
        <AsyncForm
          onDone={done}
          onSave={(data) =>
            mutation('issue_transition', {
              ...base,
              ...formKey(data),
              action: dialog.action,
              reason: String(data.get('reason'))
            })
          }
        >
          <div className="form-body">
            <p className="muted">
              {note}
            </p>
            <Field label={t('Reason')}>
              <textarea name="reason" rows={4} required placeholder={t(placeholder)} />
            </Field>
          </div>
          <footer className="form-footer">
            <button type="button" onClick={onClose}>{t('Cancel')}</button>
            <button className={dialog.action === 'abandon' ? 'btn danger' : 'btn primary'} type="submit">{t('Confirm decision')}</button>
          </footer>
        </AsyncForm>
      </Modal>
    );
  }
  if (dialog.kind === 'dispatch')
    return (
      <Modal title={t('Dispatch worker')} subtitle={issue.key} onClose={onClose}>
        <AsyncForm
          onDone={done}
          onSave={(data) =>
            mutation('work_dispatch', {
              ...base,
              ...formKey(data),
              designId: packet.design?.id,
              scopeRevision: issue.scopeRevision,
              ...(data.get('fromWorkspace') ? { start: 'workspace' } : {})
            })
          }
        >
          <div className="form-body">
            {(issue.candidate ? packet.lastRejection?.candidateId === issue.candidate.id : issue.state.endsWith('_REJECTED')) && (
              <label className="check">
                <input type="checkbox" name="fromWorkspace" /> {t('Start over from the workspace instead of the returned delivery')}
              </label>
            )}
            <p>
              {t('Starts a real ')}
              {harnessName(issue.harness)}
              {t(' run using its configured account. The service prepares an isolated execution directory.')}
            </p>
            <p className="notice">
              {t(
                'Only approved, assigned, unblocked work can start. Queued does not mean running or delivered.'
              )}
            </p>
          </div>
          {footer(`Dispatch ${harnessName(issue.harness)}`)}
        </AsyncForm>
      </Modal>
    );
  if (dialog.kind === 'git')
    return (
      <Modal title={t('Attach final commits')} subtitle={issue.key} onClose={onClose}>
        <AsyncForm
          onDone={done}
          onSave={(data) =>
            mutation('git_submit', {
              ...base,
              ...formKey(data),
              candidateId: issue.candidate!.id,
              commitUrl: String(data.get('url')),
              additionalCommits: String(data.get('additional') ?? '')
                .split(/\r?\n/)
                .map((line) => line.trim())
                .filter(Boolean)
                .map((line) => {
                  const separator = line.search(/\s+/);
                  return { repository: line.slice(0, separator), commitUrl: line.slice(separator + 1) };
                })
                .filter((entry) => entry.repository && entry.commitUrl)
            })
          }
        >
          <div className="form-body">
            <p className="notice">
              {t(
                'The full commit must belong to the owner-bound repository and match the complete reviewed snapshot. Changing the mapping invalidates delivery acceptance.'
              )}
            </p>
            <Field label={t('Primary GitHub commit URL')}>
              <input
                name="url"
                type="url"
                required
                defaultValue={packet.git?.entries[0]?.url}
                placeholder="https://github.com/owner/repository/commit/FULL_SHA"
              />
            </Field>
            <Field
              label={t('Additional changed repositories')}
              hint={t(
                'Optional. One entry per line: owner/repository followed by its canonical commit URL. Recorded as reference-only evidence; multi-repository closure stays blocked.'
              )}
            >
              <textarea
                name="additional"
                rows={3}
                placeholder={'owner/repo https://github.com/owner/repo/commit/FULL_SHA'}
              />
            </Field>
          </div>
          {footer('Queue verification')}
        </AsyncForm>
      </Modal>
    );
  return null;
}

function RestoreScopeForm({
  issue,
  onClose,
  onSaved
}: {
  issue: Issue;
  onClose(): void;
  onSaved(): void;
}) {
  const t = useText();
  const [data, setData] = useState<ScopeData | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    let active = true;
    command<ScopeData>('scope_get', { workspaceId: issue.workspaceId, issueId: issue.id, limit: 100 })
      .then((result) => {
        if (active) setData(result);
      })
      .catch((failure) => {
        if (active) setError(errorText(failure));
      });
    return () => {
      active = false;
    };
  }, [issue.id, issue.workspaceId]);
  const target = data?.children.find((child) => child.issue.id === issue.id) ?? null;
  const parentClosed = !!data && ['DONE', 'ABANDONED'].includes(data.issue.state);
  return (
    <Modal title={t('Restore to the scope')} subtitle={issue.key} onClose={onClose}>
      {error ? (
        <p className="error" role="alert">
          {t(error)}
        </p>
      ) : null}
      {!data && !error ? <p className="muted">{t('Loading the current parent and task scope…')}</p> : null}
      {data && target ? (
        <AsyncForm
          onDone={() => {
            onSaved();
            onClose();
          }}
          onSave={(form) =>
            mutation('scope_decide', {
              workspaceId: issue.workspaceId,
              issueId: issue.id,
              expectedVersion: target.issue.version,
              expectedParentVersion: data.issue.version,
              designId: data.design?.id,
              expectedDecisionId: target.issue.scopeDecisionId ?? null,
              scopeHash: data.scopeHash,
              childScopeHash: target.scopeHash,
              action: 'RESTORE',
              replacements: [],
              reason: String(form.get('reason')),
              reopenParent: parentClosed ? form.get('reopenParent') === 'on' : false,
              reopenChild: false,
              ...formKey(form)
            })
          }
        >
          <div className="form-body">
            <p className="muted">
              {t('It stays abandoned. Decide its scope again afterwards, or reopen it.')}
            </p>
            {parentClosed ? (
              <label className="check-row">
                <input type="checkbox" name="reopenParent" required />
                <span>{t('Reopen the closed requirement; its acceptance will be invalidated.')}</span>
              </label>
            ) : null}
            <Field label={t('Reason')}>
              <textarea name="reason" rows={4} required />
            </Field>
          </div>
          <footer className="form-footer">
            <button type="button" onClick={onClose}>
              {t('Cancel')}
            </button>
            <button type="submit" className="primary">
              {t('Restore to the scope')}
            </button>
          </footer>
        </AsyncForm>
      ) : null}
    </Modal>
  );
}

function RiskEvidence({ risks }: { risks?: IssueData['decisionRisks'] }) {
  const t = useText();
  if (!risks) return null;
  const findings = risks.qaReport?.findings ?? [];
  if (!risks.defects.length && !findings.length) return null;
  return (
    <section aria-label={t('Risks included in this decision')}>
      <h3>{t('Risks included in this decision')}</h3>
      {[...risks.defects, ...findings].map(risk => (
        <section className="evidence-block" key={risk.id}>
          <h4>{'key' in risk ? `${risk.key} · ${t(risk.state)}` : t('Independent QA')} · {t(risk.severity)}</h4>
          <dl className="metadata">
            <dt>{t('Acceptance criteria')}</dt><dd>{'criterionIds' in risk ? risk.criterionIds.join(', ') : risk.criterionId}</dd>
            <dt>{t('Expected behavior')}</dt><dd>{risk.expected}</dd>
            <dt>{t('Actual behavior')}</dt><dd>{risk.actual}</dd>
            <dt>{t('Reproduction steps')}</dt><dd>{risk.reproduce}</dd>
          </dl>
        </section>
      ))}
    </section>
  );
}

function DeliveryEvidence({ packet }: { packet: IssueData }) {
  const t = useText();
  const issue = packet.issue;
  return (
    <>
      <RiskEvidence risks={packet.decisionRisks} />
      <dl className="metadata">
        <dt>{t('Digest')}</dt>
        <dd className="mono">{packet.deliveryDigest}</dd>
        <dt>{t('Snapshot SHA-256')}</dt>
        <dd className="mono">{packet.snapshot?.hash ?? t('Unavailable')}</dd>
        <dt>{t('Initial lead')}</dt>
        <dd className="mono">{issue.initialReview}</dd>
        <dt>{t('Independent QA')}</dt>
        <dd className="mono">{issue.qaReview}</dd>
        <dt>{t('Final lead')}</dt>
        <dd className="mono">{issue.finalReview}</dd>
        <dt>{issue.artifactMode === 'artifact' ? t('Artifact mode') : t('Commit')}</dt>
        <dd>
          {issue.artifactMode === 'artifact' ? (
            (issue.artifactReason ?? t('Reviewed artifact delivery'))
          ) : packet.git ? (
            packet.git.entries.map((entry, index) => (
              <a key={`${entry.repository}-${entry.sha}`} className="mono" href={entry.url} target="_blank" rel="noreferrer">
                {entry.repository} @ {entry.sha.slice(0, 8)}
                {index > 0 || entry.attempt?.evidenceRole === 'reference' ? t(' (reference-only)') : ''}
              </a>
            ))
          ) : (
            'No verified commit attached'
          )}
        </dd>
      </dl>
      <h3>{t('Worker handoff')}</h3>
      <div className="prose">{issue.candidate?.summary}</div>
      {issue.candidate?.integration ? (
        <details>
          <summary>
            {t('Accepted child manifest (')}
            {issue.candidate.integration.children.length}
            {t(' children)')}
          </summary>
          <dl className="metadata">
            <dt>{t('Plan scope hash')}</dt>
            <dd className="mono">{issue.candidate.integration.planScopeHash}</dd>
            <dt>{t('Integration hash')}</dt>
            <dd className="mono">{issue.candidate.integration.hash}</dd>
          </dl>
          {issue.candidate.integration.children.map((child) => (
            <section className="evidence-block" key={child.issueId}>
              <a href={`/w/${issue.workspaceId}/issues/${child.issueId}`}>{t('Open accepted child')}</a>
              <dl className="metadata">
                <dt>{t('Candidate')}</dt>
                <dd className="mono">{child.candidateId}</dd>
                <dt>{t('Snapshot')}</dt>
                <dd className="mono">{child.snapshotId}</dd>
                <dt>{t('Digest')}</dt>
                <dd className="mono">{child.digest}</dd>
              </dl>
              {child.commitUrl ? (
                <a href={child.commitUrl} target="_blank" rel="noreferrer">
                  {t('Verified child commit')}
                </a>
              ) : null}
            </section>
          ))}
          {issue.candidate.integration.excluded?.map((child) => (
            <section className="evidence-block" key={child.issueId}>
              <a href={`/w/${issue.workspaceId}/issues/${child.issueId}`}>{t('Excluded abandoned task')}</a>
              <dl className="metadata">
                <dt>{t('Human decision')}</dt>
                <dd className="mono">{child.decisionId}</dd>
                <dt>{t('Decision hash')}</dt>
                <dd className="mono">{child.decisionHash}</dd>
                <dt>{t('Replacement tasks')}</dt>
                <dd>
                  {child.replacementIds.length
                    ? child.replacementIds.map((id) => (
                        <a key={id} href={`/w/${issue.workspaceId}/issues/${id}`}>
                          {id}{' '}
                        </a>
                      ))
                    : t('Excluded without a named replacement; approved criteria remain required')}
                </dd>
              </dl>
            </section>
          ))}
        </details>
      ) : null}
      <details>
        <summary>
          {t('Full manifest (')}
          {packet.snapshot?.files.length ?? 0}
          {t(' files)')}
        </summary>
        <pre className="json">
          {packet.snapshot?.files.map((file) => `${file.mode} ${file.path}\n${file.hash}`).join('\n\n')}
        </pre>
      </details>
      {packet.closureBlocked.length ? (
        <>
          <h3>{t('Closure checks')}</h3>
          <ul className="delivery-blockers">
            {packet.closureBlocked.map((code) => (
              <li key={code}>{code}</li>
            ))}
          </ul>
        </>
      ) : null}
    </>
  );
}

function GrantForm({
  packet,
  workspace,
  onClose,
  onSaved,
  reviewedMutation,
  reloadNotice
}: {
  packet: IssueData;
  workspace: WorkspaceData;
  onClose(): void;
  onSaved(): void;
  reviewedMutation: ReviewedMutation;
  reloadNotice: ReactNode;
}) {
  const dateText = useDateText();
  const t = useText();
  const issue = packet.issue;
  const [action, setAction] = useState<Grant['action']>(
    issue.state === 'USER_ACCEPTANCE'
      ? 'complete'
      : issue.state === 'ON_HOLD'
        ? 'resume'
        : ['DONE', 'ABANDONED'].includes(issue.state)
          ? 'reopen'
          : 'hold'
  );
  const [openedAt] = useState(Date.now);
  const [section, setSection] = useState('create');
  const [offset, setOffset] = useState(0);
  const [page, setPage] = useState<{
    grants: (Grant & { status: string })[];
    total: number;
    nextOffset: number | null;
  } | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    let active = true;
    setPage(null);
    setError('');
    command<{ grants: (Grant & { status: string })[]; total: number; nextOffset: number | null }>(
      'grant_list',
      {
        workspaceId: issue.workspaceId,
        issueId: issue.id,
        offset
      }
    )
      .then((result) => {
        if (active) setPage(result);
      })
      .catch((failure) => {
        if (active) setError(errorText(failure));
      });
    return () => {
      active = false;
    };
  }, [issue.id, issue.workspaceId, offset]);
  const done = () => {
    onSaved();
    onClose();
  };
  return (
    <Modal title={t('Human authorization')} subtitle={`${issue.key} · ${issue.title}`} onClose={onClose}>
      <nav className="tabs" aria-label={t('Authorization sections')}>
        <button aria-current={section === 'create' ? 'page' : undefined} onClick={() => setSection('create')}>
          {t('Create authorization')}
        </button>
        <button
          aria-current={section === 'history' ? 'page' : undefined}
          onClick={() => setSection('history')}
        >
          {t('Grant history')}
        </button>
      </nav>
      <div hidden={section !== 'create'}>
        <AsyncForm
          onDone={done}
          onSave={(data) =>
            (action === 'complete' ? reviewedMutation : mutation)('grant_create', {
              workspaceId: issue.workspaceId,
              issueId: issue.id,
              expectedVersion: issue.version,
              ...formKey(data),
              granteeId: String(data.get('granteeId')),
              action,
              scopeHash: packet.authorizationScopeHash,
              expiresAt: new Date(openedAt + Number(data.get('minutes')) * 60000).toISOString(),
              maxUses: Number(data.get('uses')),
              reason: String(data.get('reason')),
              ...(action === 'complete'
                ? { candidateId: issue.candidate?.id, digest: packet.deliveryDigest, riskHash: packet.decisionRisks?.hash }
                : {})
            })
          }
        >
          <div className="form-body">
            {reloadNotice}
            <p className="notice">
              {t(
                'Authorize one agent and one action on this exact issue. A parent hold also pauses descendant work; direct child actions require separate grants. Scope changes invalidate unused authority.'
              )}
            </p>
            <h3>{t('Authorized scope')}</h3>
            <div className="prose">{issue.description || t('Draft scope is empty.')}</div>
            <dl className="metadata">
              <dt>{t('Scope revision')}</dt>
              <dd>{issue.scopeRevision}</dd>
              <dt>{t('Design revision')}</dt>
              <dd className="mono">{packet.design?.id ?? t('No design yet')}</dd>
              <dt>{t('Issue / child scope hash')}</dt>
              <dd className="mono">{packet.authorizationScopeHash}</dd>
            </dl>
            <Field label={t('Delegate to')}>
              <select name="granteeId" required defaultValue="">
                <option disabled value="">
                  {t('Select a lead or PM')}
                </option>
                {workspace.actors
                  .filter((actor) => isActiveAgent(actor) && ['lead', 'pm'].includes(actor.role))
                  .map((actor) => (
                    <option key={actor.id} value={actor.id}>
                      {actor.name} ({t(actor.role)})
                    </option>
                  ))}
              </select>
            </Field>
            <Field label={t('Allowed action')}>
              <select
                name="action"
                value={action}
                onChange={(event) => setAction(event.target.value as Grant['action'])}
              >
                {(['hold', 'resume', 'abandon', 'reopen', 'complete'] as const).map((value) => (
                  <option
                    key={value}
                    value={value}
                    disabled={
                      value === 'complete' && (issue.state !== 'USER_ACCEPTANCE' || !packet.deliveryDigest)
                    }
                  >
                    {value === 'complete'
                      ? t('Accept this snapshot and close when all guards pass')
                      : t(value[0].toUpperCase() + value.slice(1))}
                  </option>
                ))}
              </select>
            </Field>
            <Field label={t('Expires after')}>
              <select name="minutes" defaultValue="60">
                <option value="15">{t('15 minutes')}</option>
                <option value="60">{t('1 hour')}</option>
                <option value="1440">{t('1 day')}</option>
                <option value="10080">{t('7 days')}</option>
              </select>
            </Field>
            <Field label={t('Maximum uses')}>
              <input name="uses" type="number" min="1" max="10" required defaultValue="1" />
            </Field>
            {action === 'complete' ? (
              <>
                <p className="notice">
                  {t(
                    'This authorizes acceptance of the exact delivery below. The agent must still satisfy all closure checks before the grant is consumed.'
                  )}
                </p>
                <DeliveryEvidence packet={packet} />
                {packet.decisionRisks?.defects.some(defect => defect.state === 'OPEN' && defect.severity === 'MINOR')
                  ? <p className="notice">{t('This authorization acknowledges the open minor findings shown above.')}</p> : null}
              </>
            ) : null}
            <Field label={t('Authorization reason')}>
              <textarea name="reason" required rows={3} />
            </Field>
          </div>
          <footer className="form-footer">
            <button type="button" onClick={onClose}>
              {t('Cancel')}
            </button>
            <button
              className="primary"
              type="submit"
              disabled={action === 'complete' && (!packet.deliveryDigest || !packet.decisionRisks?.qaReport)}
            >
              {t('Create authorization')}
            </button>
          </footer>
        </AsyncForm>
      </div>
      <section className="form-body" hidden={section !== 'history'}>
        <h3>{t('Recorded grants')}</h3>
        {error ? (
          <p className="error" role="alert">
            {t(error)}
          </p>
        ) : null}
        {page ? (
          <>
            <p className="muted">
              {page.total}
              {t(' grants · Showing ')}
              {page.grants.length ? offset + 1 : 0}–{offset + page.grants.length}
            </p>
            {page.grants.map((grant) => (
              <section className="evidence-block" key={grant.id}>
                <h3>
                  {grant.action} ·{' '}
                  {workspace.actors.find((actor) => actor.id === grant.granteeId)?.name ?? grant.granteeId}
                </h3>
                <p>
                  <Status value={grant.status} /> · {grant.uses}/{grant.maxUses}
                  {t(' uses')}
                </p>
                <p className="muted">
                  {t('Expires ')}
                  {dateText(grant.expiresAt)}
                </p>
                <p>{grant.reason}</p>
                <p className="mono">{grant.id}</p>
                {grant.status === 'AVAILABLE' ? (
                  <AsyncForm
                    onDone={done}
                    onSave={(data) =>
                      mutation('grant_revoke', {
                        workspaceId: issue.workspaceId,
                        issueId: issue.id,
                        expectedVersion: issue.version,
                        ...formKey(data),
                        grantId: grant.id,
                        expectedGrantVersion: grant.version,
                        reason: String(data.get('reason'))
                      })
                    }
                  >
                    <Field label={`${t('Revocation reason')} ${grant.id}`}>
                      <input name="reason" required />
                    </Field>
                    <button type="submit">{t('Revoke authorization')}</button>
                  </AsyncForm>
                ) : null}
              </section>
            ))}
            <div className="action-group">
              <button disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - 20))}>
                {t('Previous grants')}
              </button>
              <button disabled={page.nextOffset === null} onClick={() => setOffset(page.nextOffset!)}>
                {t('Next grants')}
              </button>
            </div>
          </>
        ) : !error ? (
          <p className="muted">{t('Loading grants…')}</p>
        ) : null}
      </section>
    </Modal>
  );
}
