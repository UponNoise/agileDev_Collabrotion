import { useCallback, useEffect, useState } from 'react';
import type { Run } from '../src/contracts';
import { command, errorText, harnessName, type TranscriptEvent, type TranscriptPage } from './api';
import { Modal } from './components';
import { useDateText, useText } from './Preferences';

const LIVE_RUN_STATES = new Set<Run['state']>(['QUEUED', 'STARTING', 'RUNNING', 'STOPPING']);

function runKindText(kind: Run['kind'], t: (key: string) => string) {
  if (kind === 'lead') return t('Lead decision');
  if (kind === 'pm') return t('Planning and dispatch');
  if (kind === 'consult') return t('Answering');
  if (kind === 'qa') return t('Independent QA');
  return t('Development');
}

function EventItem({ event }: { event: TranscriptEvent }) {
  const t = useText();
  const dateText = useDateText();

  if (event.kind === 'thought') {
    return (
      <li className="tr-item tr-thought">
        <details>
          <summary>
            <span className="chip">{t('Thinking')}</span>
            <small className="muted mono">{dateText(event.at)}</small>
          </summary>
          <pre className="tr-pre">{event.text}</pre>
        </details>
      </li>
    );
  }

  if (event.kind === 'tool_call') {
    return (
      <li className="tr-item tr-tool">
        <div className="tr-head">
          <span className="chip">{t('Tool call')}</span>
          <code className="tr-tool-name">{event.tool ?? 'tool'}</code>
          <small className="muted mono">{dateText(event.at)}</small>
        </div>
        {event.args ? (
          <details className="tr-details">
            <summary>{t('Arguments')}</summary>
            <pre className="tr-pre">{event.args}</pre>
          </details>
        ) : null}
      </li>
    );
  }

  if (event.kind === 'tool_result') {
    return (
      <li className={`tr-item tr-tool-res${event.error ? ' tr-err' : ''}`}>
        <div className="tr-head">
          <span className={`chip ${event.error ? 'crit' : 'ok'}`}>{t(event.error ? 'Tool error' : 'Tool result')}</span>
          {event.tool ? <code className="tr-tool-name">{event.tool}</code> : null}
          {event.title ? <small className="muted mono">{event.title}</small> : null}
          <small className="muted mono">{dateText(event.at)}</small>
        </div>
        {event.error ? <p className="tr-err-text">{event.error}</p> : null}
        {event.text ? (
          <details className="tr-details" open={Boolean(event.error)}>
            <summary>{t('Output')}</summary>
            <pre className="tr-pre">{event.text}</pre>
          </details>
        ) : null}
      </li>
    );
  }

  if (event.kind === 'file_diff') {
    return (
      <li className="tr-item tr-diff">
        <div className="tr-head">
          <span className="chip ok">{t('File changed')}</span>
          <code className="tr-tool-name">{event.path}</code>
          {event.title ? <small className="muted">{event.title}</small> : null}
          <small className="muted mono">{dateText(event.at)}</small>
        </div>
      </li>
    );
  }

  if (event.kind === 'error') {
    return (
      <li className="tr-item tr-err">
        <div className="tr-head">
          <span className="chip crit">{t('Error')}</span>
          {event.title ? <b>{event.title}</b> : null}
          <small className="muted mono">{dateText(event.at)}</small>
        </div>
        {event.error ? <p className="tr-err-text">{event.error}</p> : null}
        {event.text ? <pre className="tr-pre">{event.text}</pre> : null}
      </li>
    );
  }

  if (event.kind === 'status') {
    return (
      <li className="tr-item tr-status">
        <span className="muted">{event.title ?? t('Status')}</span>
        {event.text ? <code className="muted">{event.text}</code> : null}
        <small className="muted mono">{dateText(event.at)}</small>
      </li>
    );
  }

  return (
    <li className="tr-item tr-msg">
      <div className="tr-head">
        <span className="chip">{t('Message')}</span>
        {event.title ? <b>{event.title}</b> : null}
        <small className="muted mono">{dateText(event.at)}</small>
      </div>
      {event.text ? <pre className="tr-pre">{event.text}</pre> : null}
    </li>
  );
}

export function RunTranscriptDrawer({
  run,
  issueLabel,
  onClose,
}: {
  run: Run;
  issueLabel?: string;
  onClose(): void;
}) {
  const t = useText();
  const dateText = useDateText();
  const [page, setPage] = useState<TranscriptPage | null>(null);
  const [events, setEvents] = useState<TranscriptEvent[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const load = useCallback(async (offset = 0, append = false) => {
    setBusy(true);
    try {
      const result = await command<TranscriptPage>('run_transcript_get', {
        workspaceId: run.workspaceId,
        runId: run.id,
        offset,
        limit: 100,
      });
      setPage(result);
      setEvents(prev => (append ? [...prev, ...result.events] : result.events));
      setError('');
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setBusy(false);
    }
  }, [run.id, run.workspaceId]);

  useEffect(() => {
    setPage(null);
    setEvents([]);
    void load(0, false);
  }, [load]);

  const live = LIVE_RUN_STATES.has(page?.state ?? run.state);
  useEffect(() => {
    if (!live) return;
    const timer = setInterval(() => { void load(0, false); }, 2500);
    return () => clearInterval(timer);
  }, [live, load]);

  const modelLabel = [
    run.modelSettings?.model?.value,
    run.modelSettings?.reasoningEffort?.value,
  ].filter(Boolean).join(' · ');

  const subtitle = [
    issueLabel,
    runKindText(run.kind, t),
    harnessName(run.harness),
    modelLabel || null,
  ].filter(Boolean).join(' · ');

  return (
    <Modal title={t('Session transcript')} subtitle={subtitle} onClose={onClose}>
      <div className="tr-drawer">
        <div className="tr-meta">
          <span className={`chip ${run.state === 'SUCCEEDED' ? 'ok' : run.state === 'FAILED' || run.state === 'UNCERTAIN' ? 'crit' : ''}`}>
            {live ? <span className="live" aria-hidden="true" /> : null}
            {page?.state ?? run.state}
          </span>
          <small className="muted">{t('Run started')}: {dateText(run.startedAt ?? run.createdAt)}</small>
          {run.providerSessionId ? <code className="muted tr-sid" title={run.providerSessionId}>{run.providerSessionId}</code> : null}
          <span className="grow" />
          <button type="button" className="btn sm" disabled={busy} onClick={() => void load(0, false)}>
            {t('Reload')}
          </button>
        </div>

        {error ? <p className="error" role="alert">{error}</p> : null}
        {page?.truncated ? <p className="notice">{t('Transcript reached the retention limit; earlier events are shown.')}</p> : null}

        {events.length ? (
          <ol className="tr-list">
            {events.map(event => <EventItem key={`${event.seq}-${event.at}`} event={event} />)}
          </ol>
        ) : busy ? (
          <p className="muted" role="status">{t('Loading…')}</p>
        ) : (
          <p className="muted">{t('No session events recorded for this run yet.')}</p>
        )}

        {page && page.nextOffset !== null ? (
          <div className="tr-more">
            <button type="button" className="btn sm" disabled={busy} onClick={() => void load(page.nextOffset!, true)}>
              {t('Load more')} ({events.length}/{page.total})
            </button>
          </div>
        ) : null}
      </div>
    </Modal>
  );
}
