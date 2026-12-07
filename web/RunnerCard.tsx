import { useState } from 'react';
import { command } from './api';
import { Bar, CardFrame, Recorded, useCard, useCtrlEnter, useSentence, type CardProps } from './CardKit';
import { formatAge, runnerCardState } from './card-model';
import type { InboxData } from './Decisions';
import { runnerLabels } from './locales';
import { useDateText, usePreferences } from './Preferences';

export function RunnerCard({ entry, gone, hasNext, onNext }: CardProps) {
  const { locale, t } = usePreferences();
  const render = useSentence();
  const dateText = useDateText();
  const [done, setDone] = useState<'APPROVE' | 'REJECT' | null>(null);
  const card = useCard({
    entryId: entry.id,
    async load() {
      const data = await command<InboxData>('inbox_list', { workspaceId: entry.workspaceId, kind: 'RUNNER_PROPOSAL', offset: 0, limit: 100 });
      const current = data.entries.find(row => row.target.requestId === entry.target.requestId);
      return { current: current ?? entry, pending: !!current };
    },
    describe: ({ current, pending }) => runnerCardState(current, pending),
  });
  const current = card.data?.current ?? entry;
  const runner = current.runner;
  const finished = gone || card.data?.pending === false;
  const locked = card.busy || !card.ready || !card.online || card.changed || finished || !!done;
  const submit = async (decision: 'APPROVE' | 'REJECT') => {
    if (locked || !runner) return;
    const result = await card.decide('check_profile_decide', ({ version }) => ({
      workspaceId: entry.workspaceId, profileId: runner.profileId, expectedVersion: version, decision,
    }));
    if (result) setDone(decision);
  };
  useCtrlEnter(locked ? null : () => void submit('APPROVE'));
  if (!runner) return null;
  const age = formatAge(current.ageMs);
  const ageText = age ? t(age.key).replace('{count}', String(age.count ?? '')) : t('Age unavailable');
  const recorded = t(done === 'APPROVE' ? 'Approved.' : done === 'REJECT' ? 'Rejected.' : 'This proposal is no longer waiting (decided elsewhere).');
  return (
    <CardFrame
      entry={current}
      kindLabel={t('Check command')}
      title={render({ key: '{name} proposes a check command', values: { name: runner.proposerName } })}
      who={`${ageText} · ${entry.workspaceName}`}
      audit={[[ 'Request ID', runner.profileId ], [ 'Request version', current.target.requestVersion ]]}
      bar={done || finished ? <Recorded recorded={recorded} next={null} onNext={onNext} hasNext={hasNext} /> : (
        <Bar changed={card.changed} onSeeChanges={card.seeChanges} error={card.error}>
          <p className="muted">{t('Approve only a command you recognize. Once approved, QA and workers can ask the service to run it.')}</p>
          <div className="bar-row">
            <button type="button" disabled={locked} onClick={() => void submit('REJECT')}>{t('Reject')}</button>
            <button type="button" className="primary" disabled={locked} onClick={() => void submit('APPROVE')}>{t('Approve')}</button>
          </div>
        </Bar>
      )}
    >
      <dl className="metadata join-metadata">
        <div className="audit-row"><dt>{t('Command')}</dt><dd className="mono">{[runner.command, ...runner.args].join(' ')}</dd></div>
        <div className="audit-row"><dt>{runnerLabels.reason[locale]}</dt><dd>{runner.reason}</dd></div>
        <div className="audit-row"><dt>{t('Timeout')}</dt><dd>{render({ key: '{seconds} seconds', values: { seconds: runner.timeoutMs / 1000 } })}</dd></div>
        <div className="audit-row"><dt>{runnerLabels.proposedAt[locale]}</dt><dd>{dateText(runner.proposedAt)}</dd></div>
      </dl>
    </CardFrame>
  );
}
