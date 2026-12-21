import { useCallback, useEffect, useRef, useState } from 'react';
import type { AutomationPause, SeatRole } from '../src/contracts';
import { ApiError, command, errorText, harnessName, mutation, type ModelCatalogView, type WakeSettingsData, type WorkspaceData } from './api';
import { efforts, resumeInput, roles, seatOptions, settingsInput, toggleEnabledInput, type AutomationData } from './automation-model';
import { useCodeText } from './CardKit';
import { Field } from './components';
import { useText } from './Preferences';
import { pauseLabels } from './sentences';

const FLAT_SEAT_META: Record<SeatRole, { title: string; subtitle: string; step: string }> = {
  pm: {
    step: '1',
    title: 'Lead coordinator (PM)',
    subtitle: 'Aligns on your idea, splits multi-level requirements and priorities, and dispatches work.'
  },
  lead: {
    step: '2',
    title: 'Design owner (Lead)',
    subtitle: 'Refines each requirement design & test plan, reviews implementations, and gives final sign-off before you accept.'
  },
  worker: {
    step: '3',
    title: 'Developer (Worker)',
    subtitle: 'Implements the approved design, runs self-checks, and writes the delivery report back to the issue board.'
  },
  qa: {
    step: '4',
    title: 'Independent QA',
    subtitle: 'Verifies the sealed delivery independently and posts the test report back to the issue board.'
  },
};

function SeatFields({ role, data, catalog, onClear }: {
  onClear(): void;
  role: SeatRole;
  data: AutomationData;
  catalog?: ModelCatalogView;
}) {
  const t = useText();
  const seat = data.settings.seats[role];
  const { pairs, verified } = seatOptions(data, [], role);
  const [harness, setHarness] = useState<string>(seat?.harness ?? '');
  const [model, setModel] = useState(seat?.model ?? '');
  const [effort, setEffort] = useState<string>(seat?.effort ?? '');
  const invalidHarness = Boolean(harness && !verified.some(pair => pair.harness === harness));
  const occupied = Boolean(harness);
  const seatProblems = data.seatProblems[role].filter(code => code !== 'ACTOR_MISSING' && code !== 'SEAT_ACTOR_INVALID');
  const unavailable = invalidHarness || (seat && harness === seat.harness && seatProblems.length > 0);
  const suggestedModels = catalog?.harnesses.find(entry => entry.id === harness)?.models ?? [];
  const ideOnlyTools = (catalog?.harnesses ?? []).filter(entry => entry.installed && entry.automationSupported === false);
  const hasSavedCustomModel = Boolean(model && !suggestedModels.some(item => item.id === model));
  const meta = FLAT_SEAT_META[role];

  function clear() {
    onClear();
    setHarness('');
    setModel('');
    setEffort('');
  }

  function selectHarness(nextHarness: string) {
    if (!nextHarness) {
      clear();
      return;
    }
    setHarness(nextHarness);
    const nextModels = catalog?.harnesses.find(entry => entry.id === nextHarness)?.models ?? [];
    if (model && !nextModels.some(item => item.id === model)) {
      setModel('');
    }
  }

  return (
    <fieldset className="automation-seat">
      <legend>
        <span className="seat-step">{meta.step}</span>
        {t(meta.title)}
      </legend>
      <p className="seat-desc dim">{t(meta.subtitle)}</p>
      <div className="seat-fields seat-fields-3">
        <Field label={t('AI tool')}>
          <select
            name={role + '-harness'}
            value={invalidHarness ? '' : harness}
            onChange={e => selectHarness(e.target.value)}
          >
            <option value="">{t('Unassigned')}</option>
            {verified.map(pair => (
              <option key={pair.harness} value={pair.harness}>
                {harnessName(pair.harness)}
                {pair.reason === 'INSTALLED_LOCAL' ? '' : ''}
              </option>
            ))}
            {ideOnlyTools.length > 0 && (
              <optgroup label={t('IDE chat only (use workspace_connect)')}>
                {ideOnlyTools.map(entry => (
                  <option key={entry.id} value="" disabled>
                    {entry.name} ({t('IDE chat only')})
                  </option>
                ))}
              </optgroup>
            )}
          </select>
        </Field>
        <Field label={t('Model (optional)')}>
          <select
            name={role + '-model'}
            disabled={!occupied}
            value={model}
            onChange={e => setModel(e.target.value)}
          >
            <option value="">{t('Auto (default model)')}</option>
            {hasSavedCustomModel && <option value={model}>{model}</option>}
            {suggestedModels.map(item => (
              <option key={item.id} value={item.id}>
                {item.label && item.label !== item.id ? `${item.label} (${item.id})` : item.id}
              </option>
            ))}
          </select>
        </Field>
        <Field label={t('Effort (optional)')}>
          <select name={role + '-effort'} disabled={!occupied} value={effort} onChange={e => setEffort(e.target.value)}>
            <option value="">{t('Auto')}</option>
            {efforts.filter(value => value !== 'off' || harness === 'dsh').map(value => (
              <option key={value} value={value}>{value}</option>
            ))}
          </select>
        </Field>
      </div>
      <div className="ws-grp-h">
        {!verified.length && <span className="muted">{t('No installed execution tool detected for this role.')}</span>}
        {unavailable && <span>{harnessName(harness)} · {t('Saved seat unavailable. Replace it or clear it.')} {seatProblems.join(' · ')}</span>}
        {occupied && <button type="button" className="btn sm" onClick={clear}>{t('Clear seat')}</button>}
      </div>
      <details>
        <summary>{t('Verification and commands')} ({verified.length}/{pairs.length})</summary>
        <p>{t('Verification starts a real run and may cost money. Reload after recording the result.')}</p>
        {pairs.map(pair => (
          <div className="pair-status" key={pair.harness}>
            <b>{harnessName(pair.harness)}</b> · {t(
              pair.status === 'PASS'
                ? (pair.reason === 'INSTALLED_LOCAL' ? 'Ready (installed locally)' : 'Verified')
                : pair.status === 'FAIL'
                  ? 'Failed'
                  : pair.reason?.startsWith('STALE')
                    ? 'Verification expired'
                    : 'Not verified'
            )} {pair.reason && pair.reason !== 'INSTALLED_LOCAL' ? pair.reason : ''}
            <div>{t('Recorded version')} {pair.version ?? '—'} · {t('Current version')} {pair.currentVersion ?? '—'}</div>
            {pair.status !== 'PASS' && <code>agiledev verify-harness {pair.harness} {role} --record</code>}
          </div>
        ))}
      </details>
    </fieldset>
  );
}

export default function Automation({ data, online, onSaved }: { data: WorkspaceData; online: boolean; onSaved(): void }) {
  const t = useText();
  const codeText = useCodeText();
  const workspaceId = data.workspace.id;
  const [snapshot, setSnapshot] = useState<AutomationData>();
  const [catalog, setCatalog] = useState<ModelCatalogView>();
  const [catalogBusy, setCatalogBusy] = useState(false);
  const [wake, setWake] = useState<WakeSettingsData | null>(null);
  const [wakeBusy, setWakeBusy] = useState(false);
  const [wakeError, setWakeError] = useState<string | null>(null);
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

  const loadWake = useCallback(async () => {
    try {
      const result = await command<WakeSettingsData>('wake_settings_get', { workspaceId });
      setWake(result);
      setWakeError(null);
    } catch (failure) {
      setWakeError(failure instanceof ApiError ? failure.code : 'SERVICE_UNAVAILABLE');
    }
  }, [workspaceId]);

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
      if (next && Array.isArray(next.harnesses)) {
        setCatalog(next);
        if (refreshNow) setNotice('Local AI tools rescanned.');
      } else if (refreshNow) {
        setError('Could not refresh local AI tools.');
      }
    } catch (failure) {
      if (refreshNow) setError(errorText(failure));
    } finally {
      setCatalogBusy(false);
    }
  }

  useEffect(() => { void loadCatalog(false); }, []);
  useEffect(() => {
    void refresh();
    void loadWake();
    return () => { request.current++; };
  }, [workspaceId, loadWake]);

  async function toggleWake() {
    if (!wake || wakeBusy || !online) return;
    setWakeBusy(true);
    setWakeError(null);
    try {
      const result = await mutation<{ settings: WakeSettingsData['settings'] }>('wake_settings_update', {
        workspaceId,
        expectedVersion: wake.settings.version,
        enabled: !wake.settings.enabled,
      });
      setWake(current => current ? { ...current, settings: result.settings } : current);
      onSaved();
    } catch (failure) {
      if (failure instanceof ApiError && failure.code === 'VERSION_CONFLICT') {
        await loadWake();
      }
      setWakeError(failure instanceof ApiError ? failure.code : 'SERVICE_UNAVAILABLE');
    } finally {
      setWakeBusy(false);
    }
  }

  async function submitInput(input: ReturnType<typeof settingsInput> | ReturnType<typeof resumeInput>, isResume = false) {
    if (!input || busy || !online) return;
    try {
      setBusy(true);
      setNotice('');
      setError('');
      await mutation(isResume ? 'automation_resume' : 'automation_update', input);
      setNotice(isResume ? 'Automation resumed.' : 'Automation settings saved.');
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

  async function save(form?: FormData, pause?: AutomationPause) {
    if (!snapshot || busy || !online) return;
    try {
      const input = pause ? resumeInput(snapshot.settings, pause) : settingsInput(snapshot.settings, form);
      await submitInput(input, Boolean(pause));
    } catch (failure) {
      setError(errorText(failure));
    }
  }

  async function toggleMasterSwitch() {
    if (!snapshot || busy || !online) return;
    const nextEnabled = !snapshot.settings.enabled;
    await submitInput(toggleEnabledInput(snapshot.settings, nextEnabled), false);
  }

  function markDirty() {
    setDirty(true);
    setNotice('');
  }

  const settings = snapshot?.settings;
  const locked = busy || !online;
  const pauses = settings?.enabled ? snapshot?.pauses ?? [] : [];
  const missing = roles.filter(role => pauses.some(pause => pause.reason === 'SEAT_UNAVAILABLE' && pause.detail.role === role));
  const installedTools = (catalog?.harnesses ?? []).filter(entry => entry.installed);
  const notInstalledTools = (catalog?.harnesses ?? []).filter(entry => !entry.installed);

  return (
    <section className="automation" aria-busy={busy}>
      {settings && (
        <div className={`auto-hero${settings.enabled ? ' is-on' : ''}`}>
          <div className="auto-hero-copy">
            <div className="auto-hero-head">
              <span className={`auto-dot${settings.enabled ? ' on' : ''}`} aria-hidden="true" />
              <h2>{t(settings.enabled ? 'Automatic flow is ON' : 'Automatic flow is OFF')}</h2>
              <span className={`chip ${settings.enabled ? 'ok' : ''}`}>
                {t(settings.enabled ? 'Running' : 'Paused')}
              </span>
            </div>
            <p className="auto-flow-line">
              {t('You ↔ Lead coordinator → Design owner → Developer → Independent QA → Your final acceptance')}
            </p>
            <p className="dim">
              {t(settings.enabled
                ? 'Requirements advance automatically from design to coding, independent QA, and final review. Turning off stops new steps while existing runs finish.'
                : 'Turn this switch on so each requirement runs its own isolated handoff board automatically after you assign tools below.')}
            </p>
          </div>
          <div className="auto-hero-actions">
            <button
              type="button"
              role="switch"
              className="auto-switch"
              aria-checked={settings.enabled}
              aria-label={t('Enable automation')}
              disabled={locked}
              onClick={() => void toggleMasterSwitch()}
            >
              <span className="auto-switch-thumb" />
            </button>
            <button
              type="button"
              className="btn sm"
              disabled={locked}
              onClick={() => { setNotice(''); void refresh(); }}
            >
              {t(dirty ? 'Discard edits and reload' : 'Reload')}
            </button>
          </div>
        </div>
      )}

      {error && <p className="error" role="alert">{t(error)}</p>}
      {notice && <p role="status">{t(notice)}</p>}

      {catalog && (
        <details className="catalog-box" open>
          <summary>
            <b>{t('Detected local AI tools & models')}</b>
            {' '}({installedTools.length}/{catalog.harnesses.length})
          </summary>
          <p className="dim auto-connect-tip">
            {t('Once your local AI tools are connected, opening a new chat in any IDE for a workspace open in AgileDev automatically lets it register as the lead agent and coordinate planning with you.')}
          </p>
          <div className="catalog-bar">
            <small className="muted mono">{catalog.catalogDir}</small>
            <button type="button" className="btn sm" disabled={catalogBusy || !online} onClick={() => void loadCatalog(true)}>
              {t(catalogBusy ? 'Scanning…' : 'Rescan')}
            </button>
          </div>
          <div className="catalog-grid">
            {installedTools.map(entry => (
              <div className="catalog-item" key={entry.id}>
                <div className="catalog-head">
                  <b>{entry.name}</b>
                  <span className={`chip ${entry.automationSupported ? (entry.authStatus === 'LOGIN_REQUIRED' ? 'warn' : 'ok') : ''}`}>
                    {t(
                      entry.authStatus === 'LOGIN_REQUIRED'
                        ? 'Login required'
                        : entry.automationSupported
                          ? 'Auto-run ready'
                          : 'IDE chat only'
                    )}
                  </span>
                </div>
                <small className="muted">
                  {entry.detectedPaths && entry.detectedPaths.length > 0 ? entry.detectedPaths[0] : (entry.version ?? '—')}
                  {entry.models.length > 0 ? ` · ${entry.models.length} ${t('models')}` : ''}
                </small>
                {entry.models.length > 0 && (
                  <div className="catalog-models">
                    {entry.models.slice(0, 6).map(item => (
                      <code key={item.id} className="catalog-pill" title={`${item.label} (${item.tier})`}>{item.id}</code>
                    ))}
                    {entry.models.length > 6 && <small className="muted">+{entry.models.length - 6}</small>}
                  </div>
                )}
              </div>
            ))}
          </div>
          {notInstalledTools.length > 0 && (
            <p className="muted catalog-missing">
              {t('Not detected in user folder')}: {notInstalledTools.map(item => item.name).join(' · ')}
            </p>
          )}
        </details>
      )}

      {snapshot && settings && (
        <>
          {missing.length > 0 && (
            <div className="srow">
              <div>
                <b>{missing.map(role => t(FLAT_SEAT_META[role].title)).join(' · ')}</b>
                <p>{t(pauseLabels.SEAT_UNAVAILABLE)}</p>
              </div>
            </div>
          )}
          {pauses.filter(pause => pause.reason !== 'SEAT_UNAVAILABLE').map(pause => {
            const issue = data.issues.find(item => item.id === pause.issueId);
            return (
              <div className="srow srow-wrap" key={pause.id}>
                <div className="sl">
                  <b>{issue?.title ?? pause.issueId ?? data.workspace.name}</b>
                  <p>{t(pauseLabels[pause.reason])}</p>
                  {pause.issueId && <details><summary>{t('Details')}</summary><code>{JSON.stringify(pause.detail)}</code></details>}
                </div>
                {resumeInput(settings, pause) && (
                  <button className="btn" disabled={locked || dirty} onClick={() => void save(undefined, pause)}>
                    {t('Resume automation')}
                  </button>
                )}
              </div>
            );
          })}

          <form
            key={revision}
            onChange={markDirty}
            onSubmit={e => { e.preventDefault(); void save(new FormData(e.currentTarget)); }}
          >
            <fieldset disabled={locked}>
              <input type="hidden" name="enabled" value={settings.enabled ? 'on' : ''} disabled={!settings.enabled} />
              <div className="auto-seats-head">
                <h3>{t('Role assignments')}</h3>
                <small className="dim">{t('Just pick an AI tool for each role. Model and effort default to Auto and are optional.')}</small>
              </div>
              {roles.map(role => (
                <SeatFields key={role} role={role} onClear={markDirty} data={snapshot} catalog={catalog} />
              ))}

              <details className="auto-advanced">
                <summary>{t('Advanced limits & agent wake')}</summary>
                <div className="seat-fields limits">
                  <Field label={t('Rework rounds (0–10)')}>
                    <input type="number" name="reworkRounds" min={0} max={10} required defaultValue={settings.limits.reworkRounds} />
                  </Field>
                  <Field label={t('Runs per 24 hours (1–500)')}>
                    <input type="number" name="dailyRuns" min={1} max={500} required defaultValue={settings.limits.dailyRuns} />
                  </Field>
                </div>
                <div className="srow">
                  <div className="sl">
                    <b>{t('Let agents wake each other')}</b>
                    <small>{t("Uses the other agent's quota. At most 3 times per issue per day, 10 minutes each.")}</small>
                  </div>
                  <button
                    type="button"
                    className="sw"
                    role="switch"
                    disabled={!wake || wakeBusy || !online}
                    aria-checked={Boolean(wake?.settings.enabled)}
                    aria-label={t('Let agents wake each other')}
                    onClick={() => void toggleWake()}
                  />
                </div>
                {wakeError ? <p className="error" role="alert">{codeText(wakeError)}</p> : null}
              </details>

              <div className="auto-save-bar">
                <button className="btn primary" type="submit">{t('Save automation')}</button>
                {dirty && <span className="muted">{t('Unsaved seat changes')}</span>}
              </div>
            </fieldset>
          </form>
        </>
      )}
    </section>
  );
}
