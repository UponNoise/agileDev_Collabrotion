import { useEffect, useRef, useState } from 'react';
import type { Actor, AutomationPause, SeatRole } from '../src/contracts';
import { ApiError, command, errorText, harnessName, mutation, type ModelCatalogView, type WorkspaceData } from './api';
import { efforts, resumeInput, roles, seatOptions, settingsInput, type AutomationData } from './automation-model';
import { Field } from './components';
import { useText } from './Preferences';
import { pauseLabels } from './sentences';
import { ROLE_LABEL } from './work-model';

function SeatFields({ role, data, actors, catalog, onClear }: { onClear(): void; role: SeatRole; data: AutomationData; actors: Actor[]; catalog?: ModelCatalogView }) {
  const t = useText();
  const seat = data.settings.seats[role];
  const { agents, pairs, verified } = seatOptions(data, actors, role);
  const [actor, setActor] = useState(seat?.actorId ?? '');
  const [harness, setHarness] = useState<string>(seat?.harness ?? '');
  const [model, setModel] = useState(seat?.model ?? '');
  const [effort, setEffort] = useState<string>(seat?.effort ?? '');
  const invalidActor = actor && !agents.some(agent => agent.id === actor);
  const invalidHarness = harness && !verified.some(pair => pair.harness === harness);
  const occupied = !!(actor || harness);
  const unavailable = invalidActor || invalidHarness || (seat && actor === seat.actorId && harness === seat.harness && data.seatProblems[role].length > 0);
  const suggestedModels = catalog?.harnesses.find(entry => entry.id === harness)?.models ?? [];
  const datalistId = `catalog-models-${role}`;
  function clear() {
    onClear();
    setActor('');
    setHarness('');
    setModel('');
    setEffort('');
  }
  return <fieldset className="automation-seat">
    <legend>{t(ROLE_LABEL[role])}</legend>
    <div className="seat-fields">
      <Field label={t('Agent')}>
        <select name={role} value={invalidActor ? '' : actor} required={occupied} onChange={e => e.target.value ? setActor(e.target.value) : clear()}>
          <option value="">{t('Unassigned')}</option>
          {agents.map(agent => <option key={agent.id} value={agent.id}>{agent.name}</option>)}
        </select>
      </Field>
      <Field label={t('Harness')}>
        <select name={role + '-harness'} value={invalidHarness ? '' : harness} required={occupied}
          onChange={e => e.target.value ? setHarness(e.target.value) : clear()}>
          <option value="">{t('Unassigned')}</option>
          {verified.map(pair => <option key={pair.harness} value={pair.harness}>{harnessName(pair.harness)}</option>)}
        </select>
      </Field>
      <Field label={t('Model')}>
        <input name={role + '-model'} list={datalistId} disabled={!occupied} placeholder={t('Default')} value={model} onChange={e => setModel(e.target.value)}
          maxLength={80} pattern="[A-Za-z0-9][A-Za-z0-9._:\/\-]{0,79}" title={t('Start with a letter or digit. Use letters, digits or . _ : / -')} />
        {suggestedModels.length ? (
          <datalist id={datalistId}>
            {suggestedModels.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}
          </datalist>
        ) : null}
      </Field>
      <Field label={t('Effort')}>
        <select name={role + '-effort'} disabled={!occupied} value={effort} onChange={e => setEffort(e.target.value)}>
          <option value="">{t('Default')}</option>
          {efforts.map(value => <option key={value}>{value}</option>)}
        </select>
      </Field>
    </div>
    <div className="ws-grp-h">
      {!agents.length && <span>{t('Add an agent of this role in Agents.')}</span>}
      {!verified.length && <span>{t('No verified harness.')}</span>}
      {unavailable && <span>{harnessName(harness)} · {t('Saved seat unavailable. Replace it or clear it.')} {data.seatProblems[role].join(' · ')}</span>}
      {occupied && <button type="button" className="btn sm" onClick={clear}>{t('Clear seat')}</button>}
    </div>
    <details>
      <summary>{t('Verification and commands')} ({verified.length}/{pairs.length})</summary>
      <p>{t('Verification starts a real run and may cost money. Reload after recording the result.')}</p>
      {pairs.map(pair => <div className="pair-status" key={pair.harness}>
        <b>{harnessName(pair.harness)}</b> · {t(pair.status === 'PASS' ? 'Verified' : pair.status === 'FAIL' ? 'Failed' :
          pair.reason?.startsWith('STALE') ? 'Verification expired' : 'Not verified')} {pair.reason}
        <div>{t('Recorded version')} {pair.version ?? '—'} · {t('Current version')} {pair.currentVersion ?? '—'}</div>
        {pair.status !== 'PASS' && <code>agiledev verify-harness {pair.harness} {role} --record</code>}
      </div>)}
    </details>
  </fieldset>;
}

export default function Automation({ data, online, onSaved }: { data: WorkspaceData; online: boolean; onSaved(): void }) {
  const t = useText();
  const workspaceId = data.workspace.id;
  const [snapshot, setSnapshot] = useState<AutomationData>();
  const [catalog, setCatalog] = useState<ModelCatalogView>();
  const [catalogBusy, setCatalogBusy] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [dirty, setDirty] = useState(false);
  const [revision, setRevision] = useState(0);
  const request = useRef(0);

  const cursor = useRef(data.cursor);
  useEffect(() => {
    if (cursor.current !== data.cursor && !dirty && !busy && !error) {
      cursor.current = data.cursor;
      void refresh();
    }
  }, [data.cursor, dirty, busy, error]);

  async function refresh() {
    const id = ++request.current;
    setBusy(true);
    try {
      const next = await command<AutomationData>('automation_get', { workspaceId });
      if (id !== request.current || next.settings.workspaceId !== workspaceId) return;
      setSnapshot(next);
      setRevision(value => value + 1);
      setDirty(false);
      setError('');
    } catch (failure) {
      if (id === request.current) setError(errorText(failure));
    } finally {
      if (id === request.current) setBusy(false);
    }
  }
  async function loadCatalog(refreshNow = false) {
    setCatalogBusy(true);
    try {
      const next = await command<ModelCatalogView>('catalog_get', { refresh: refreshNow });
      setCatalog(next);
    } catch {
      // Catalog discovery is advisory; keep automation settings usable even if unavailable.
    } finally {
      setCatalogBusy(false);
    }
  }
  useEffect(() => { void loadCatalog(false); }, []);

  useEffect(() => { void refresh(); return () => { request.current++; }; }, [workspaceId]);

  async function save(form?: FormData, pause?: AutomationPause) {
    if (!snapshot || busy || !online) return;
    try {
      const input = pause ? resumeInput(snapshot.settings, pause) : settingsInput(snapshot.settings, form);
      if (!input) return;
      setBusy(true);
      setNotice('');
      await mutation(pause ? 'automation_resume' : 'automation_update', input);
      setNotice(pause ? 'Automation resumed.' : 'Automation settings saved.');
      onSaved();
      setSnapshot(undefined);
      await refresh();
    } catch (failure) {
      const code = failure instanceof ApiError ? failure.code : '';
      if (code === 'VERSION_CONFLICT') setError('Settings or issue changed. Reload and review before trying again.');
      else if (['HARNESS_NOT_VERIFIED', 'ACTOR_DISABLED', 'SEAT_ACTOR_INVALID'].includes(code)) {
        setError('A selected seat is unavailable. Reload to check verification or clear the seat.');
      } else setError(errorText(failure));
      setBusy(false);
    }
  }

  function markDirty() {
    setDirty(true);
    setNotice('');
  }

  const settings = snapshot?.settings;
  const locked = busy || !online;
  const pauses = settings?.enabled ? snapshot?.pauses ?? [] : [];
  const missing = roles.filter(role => pauses.some(pause => pause.reason === 'SEAT_UNAVAILABLE' && pause.detail.role === role));
  return <section className="automation" aria-busy={busy}>
    <div className="ws-grp-h">
      <h2>{t('Automation')} {settings && (settings.enabled ? t('On') : t('Off'))}</h2>
      <button className="btn sm" disabled={locked} onClick={() => { setNotice(''); void refresh(); }}>
        {t(dirty ? 'Discard edits and reload' : 'Reload')}
      </button>
      {settings?.enabled && <button className="btn sm" disabled={locked} onClick={() => void save()}>{t('Turn off without edits')}</button>}
    </div>
    {error && <p role="alert">{t(error)}</p>}
    <p role="status">{t(notice)}</p>
    {settings?.enabled && <p>{t('Turning off stops new automatic steps. Existing runs continue.')}</p>}
    {catalog && (
      <details className="catalog-box">
        <summary>
          <b>{t('Detected local AI tools & models')}</b>
          {' '}({catalog.harnesses.filter(item => item.installed).length}/{catalog.harnesses.length})
        </summary>
        <div className="catalog-bar">
          <small className="muted mono">{catalog.catalogDir}</small>
          <button type="button" className="btn sm" disabled={catalogBusy || !online} onClick={() => void loadCatalog(true)}>
            {t(catalogBusy ? 'Scanning…' : 'Rescan')}
          </button>
        </div>
        <div className="catalog-grid">
          {catalog.harnesses.map(entry => (
            <div className="catalog-item" key={entry.id}>
              <div className="catalog-head">
                <b>{entry.name}</b>
                <span className={`chip ${entry.installed ? (entry.authStatus === 'LOGIN_REQUIRED' ? 'warn' : 'ok') : ''}`}>
                  {t(!entry.installed ? 'Not installed' : entry.authStatus === 'READY' ? 'Ready' : entry.authStatus === 'LOGIN_REQUIRED' ? 'Login required' : 'Installed')}
                </span>
              </div>
              <small className="muted">
                {entry.version ?? '—'} · {entry.models.length} {t('models')}
              </small>
              {entry.models.length > 0 && (
                <div className="catalog-models">
                  {entry.models.slice(0, 8).map(item => (
                    <code key={item.id} className="catalog-pill" title={`${item.label} (${item.tier})`}>{item.id}</code>
                  ))}
                  {entry.models.length > 8 && <small className="muted">+{entry.models.length - 8}</small>}
                </div>
              )}
            </div>
          ))}
        </div>
      </details>
    )}
    {snapshot && settings && <>
      {missing.length > 0 && <div className="srow">
        <div><b>{missing.map(role => t(ROLE_LABEL[role])).join(' · ')}</b>
          <p>{t(pauseLabels.SEAT_UNAVAILABLE)}</p>
        </div>
      </div>}
      {pauses.filter(pause => pause.reason !== 'SEAT_UNAVAILABLE').map(pause => {
        const issue = data.issues.find(item => item.id === pause.issueId);
        return <div className="srow srow-wrap" key={pause.id}>
          <div className="sl"><b>{issue?.title ?? pause.issueId ?? data.workspace.name}</b>
            <p>{t(pauseLabels[pause.reason])}</p>
            {pause.issueId && <details><summary>{t('Details')}</summary><code>{JSON.stringify(pause.detail)}</code></details>}
          </div>
          {resumeInput(settings, pause) && <button className="btn" disabled={locked || dirty}
            onClick={() => void save(undefined, pause)}>{t('Resume automation')}</button>}
        </div>;
      })}
      <form key={revision} onChange={markDirty}
        onSubmit={e => { e.preventDefault(); void save(new FormData(e.currentTarget)); }}>
        <fieldset disabled={locked}>
          <label className="check-row"><input type="checkbox" name="enabled" defaultChecked={settings.enabled} />{t('Enable automation')}</label>
          <p className="dim">{t('After enabling, your actions on requirements can start paid runs. Empty seats pause steps that need them. Assigned developers and QA can still run.')}</p>
          <div className="seat-fields limits">
            <Field label={t('Rework rounds (0–10)')}><input type="number" name="reworkRounds" min={0} max={10} required defaultValue={settings.limits.reworkRounds} /></Field>
            <Field label={t('Runs per 24 hours (1–500)')}><input type="number" name="dailyRuns" min={1} max={500} required defaultValue={settings.limits.dailyRuns} /></Field>
          </div>
          {roles.map(role => <SeatFields key={role} role={role} onClear={markDirty} actors={data.actors} data={snapshot} catalog={catalog} />)}
          <button className="btn primary" type="submit">{t('Save automation')}</button>
        </fieldset>
      </form>
    </>}
  </section>;
}
