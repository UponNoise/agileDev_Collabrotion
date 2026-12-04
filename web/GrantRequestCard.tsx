import { useState } from 'react';
import { command } from './api';
import { Bar, CardFrame, Markdown, Recorded, Section, WhoWhen, useCard, useCtrlEnter, useSentence } from './CardKit';
import type { CardProps } from './CardKit';
import { grantRequestCardState, joinAuditRows } from './card-model';
import type { InboxData } from './Decisions';
import { useDateText, usePreferences } from './Preferences';
import { kindSentence } from './sentences';
import { ROLE_LABEL } from './work-model';

export function GrantRequestCard({ entry, gone, hasNext, onNext }: CardProps) {
  const { t } = usePreferences();
  const render = useSentence();
  const dateText = useDateText();
  const [done, setDone] = useState<'APPROVE' | 'REFUSE' | null>(null);
  const card = useCard({
    entryId: entry.id,
    async load() {
      const data = await command<InboxData>('inbox_list', { kind: 'GRANT_REQUEST', offset: 0, limit: 100 });
      const current = data.entries.find(row => row.target.requestId === entry.target.requestId) ?? entry;
      return { current };
    },
    describe: ({ current }) => grantRequestCardState({ id: entry.id, target: current.target }),
  });
  const current = card.data?.current ?? entry;
  const request = current.grantRequest;
  const locked = card.busy || !card.ready || !card.online || card.changed || gone || !!done;
  const submit = async (decision: 'APPROVE' | 'REFUSE') => {
    if (locked || !request) return;
    const result = await card.decide('grant_request_decide', ({ version }) => ({
      workspaceId: current.workspaceId, issueId: current.issueId, expectedVersion: version,
      requestId: request.requestId, expectedRequestVersion: current.target.requestVersion, decision,
    }));
    if (result) setDone(decision);
  };
  useCtrlEnter(locked ? null : () => void submit('APPROVE'));
  if (!request) return null;
  const { requesterName, requesterRole, reason, expiresAt } = request;
  const recorded = done === 'APPROVE'
    ? render({ key: 'Allowed. {name} can abandon it once within the next 24 hours.', values: { name: requesterName } })
    : t(done === 'REFUSE' ? 'Refused.' : 'This request is no longer pending (decided or expired).');
  return (
    <CardFrame
      entry={current}
      kindLabel={render(kindSentence('GRANT_REQUEST'))}
      title={render({ key: '{name} asks to abandon {key}', values: { name: requesterName, key: current.key } })}
      who={<WhoWhen entry={current} fallbackName={requesterName} />}
      audit={joinAuditRows(current, dateText(expiresAt))}
      bar={done || gone ? <Recorded recorded={recorded} next={null} onNext={onNext} hasNext={hasNext} /> : (
        <Bar changed={card.changed} onSeeChanges={card.seeChanges} error={card.error}>
          <p className="muted">{render({ key: 'If you allow it, {name} can abandon this issue once within 24 hours.', values: { name: requesterName } })}</p>
          <div className="bar-row">
            <button type="button" disabled={locked} onClick={() => void submit('REFUSE')}>{t('Refuse')}</button>
            <button type="button" className="primary" disabled={locked} onClick={() => void submit('APPROVE')}>{t('Allow')}</button>
          </div>
        </Bar>
      )}
    >
      <Section title={t('Reason')}><Markdown source={reason} /></Section>
      <dl className="metadata join-metadata">
        <div className="audit-row"><dt>{t('Requirement')}</dt><dd>{current.title}</dd></div>
        <div className="audit-row"><dt>{t('Requested by')}</dt><dd>{requesterName} · {t(ROLE_LABEL[requesterRole])}</dd></div>
        <div className="audit-row"><dt>{t('Requested action')}</dt><dd>{t('Abandon')}</dd></div>
      </dl>
    </CardFrame>
  );
}
