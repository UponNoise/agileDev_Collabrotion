import { useCallback, useEffect, useRef, useState } from 'react';
import type { AutomationPause, Seat, SeatRole } from '../src/contracts';
import { ApiError, command, errorText, harnessName, mutation, type ModelCatalogView, type WakeSettingsData, type WorkspaceData } from './api';
import {
  efforts,
  initialSeatPools,
  poolsUpdateInput,
  resumeInput,
  roles,
  seatOptions,
  toggleEnabledInput,
  type AutomationData,
  type DraftSeatRow,
} from './automation-model';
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

function SeatPoolSection({
  role,
  rows,
  data,
  catalog,
  onChange,
}: {
  role: SeatRole;
  rows: DraftSeatRow[];
  data: AutomationData;
  catalog?: ModelCatalogView;
  onChange(next: DraftSeatRow[]): void;
}) {
  const t = useText();
  const { pairs, verified } = seatOptions(data, [], role);
  const connectedIds = catalog ? new Set(catalog.harnesses.map(item => item.id)) : null;
  const selectablePairs = connectedIds && connectedIds.size > 0
    ? verified.filter(pair => connectedIds.has(pair.harness) || rows.some(row => row.harness === pair.harness))
    : verified;
  const meta = FLAT_SEAT_META[role];
  const configuredCount = rows.filter(row => Boolean(row.harness)).length;
  const seatProblems = data.seatProblems[role].filter(code => code !== 'ACTOR_MISSING' && code !== 'SEAT_ACTOR_INVALID');

  function updateRow(index: number, patch: Partial<DraftSeatRow>) {
    const next = rows.map((row, idx) => {
      if (idx !== index) return row;
      const updated: DraftSeatRow = { ...row, ...patch };
      if (patch.harness !== undefined && patch.harness !== row.harness) {
        // Switching harness clears old actor binding and incompatible model
        delete updated.actorId;
        const nextModels = catalog?.harnesses.find(entry => entry.id === patch.harness)?.models ?? [];
        if (updated.model && !nextModels.some(item => item.id === updated.model)) {
          updated.model = '';
        }
        if (updated.effort === 'off' && patch.harness !== 'dsh') {
          updated.effort = '';
        }
      } else if (patch.model !== undefined && patch.model !== row.model) {
        delete updated.actorId;
      } else if (patch.effort !== undefined && patch.effort !== row.effort) {
        delete updated.actorId;
      }
      return updated;
    });
    onChange(next);
  }

  function addRow() {
    if (rows.length >= 12) return;
    onChange([...rows, { key: `${role}-${Date.now()}-${rows.length}`, harness: '', model: '', effort: '' }]);
  }

  function removeRow(index: number) {
    if (rows.length <= 1) {
      onChange([{ key: `${role}-empty-${Date.now()}`, harness: '', model: '', effort: '' }]);
      return;
    }
    onChange(rows.filter((_, idx) => idx !== index));
  }

  function promoteRow(index: number) {
    if (index <= 0 || index >= rows.length) return;
    const item = rows[index]!;
    onChange([item, ...rows.filter((_, idx) => idx !== index)]);
  }

  return (
    <fieldset className="automation-seat">
      <legend>
        <span className="seat-step">{meta.step}</span>
        {t(meta.title)}
        {configuredCount > 0 && <span className="chip seat-count">{configuredCount}</span>}
      </legend>
      <p className="seat-desc dim">{t(meta.subtitle)}</p>

      <div className="seat-pool-list">
        {rows.map((row, index) => {
          const occupied = Boolean(row.harness);
          const invalidHarness = Boolean(row.harness && !verified.some(pair => pair.harness === row.harness));
          const suggestedModels = catalog?.harnesses.find(entry => entry.id === row.harness)?.models ?? [];
          const hasSavedCustomModel = Boolean(row.model && !suggestedModels.some(item => item.id === row.model));
          return (
            <div className={`seat-pool-row${index === 0 && occupied ? ' is-primary' : ''}`} key={row.key}>
              <div className="seat-pool-row-head">
                {index === 0 ? (
                  <span className={`chip ${occupied ? 'ok' : ''}`}>{t('Default')}</span>
                ) : (
                  <span className="chip">#{index + 1}</span>
                )}
                {index > 0 && occupied && (
                  <button type="button" className="btn sm" onClick={() => promoteRow(index)}>
                    {t('Set as default')}
                  </button>
                )}
                <span className="grow" />
                {(occupied || rows.length > 1) && (
                  <button type="button" className="btn sm" onClick={() => removeRow(index)}>
                    {t('Remove')}
                  </button>
                )}
              </div>
              <div className="seat-fields seat-fields-3">
                <Field label={t('Harness')}>
                  <select
                    value={invalidHarness ? '' : row.harness}
                    onChange={e => updateRow(index, { harness: e.target.value as Seat['harness'] | '' })}
                  >
                    <option value="">{t('Unassigned')}</option>
                    {selectablePairs.map(pair => (
                      <option key={pair.harness} value={pair.harness}>
                        {harnessName(pair.harness)}
                      </option>
                    ))}
                  </select>
                </Field>
                <Field label={t('Model (optional)')}>
                  <select
                    disabled={!occupied}
                    value={row.model}
                    onChange={e => updateRow(index, { model: e.target.value })}
                  >
                    <option value="">{t('Auto (default model)')}</option>
                    {hasSavedCustomModel && <option value={row.model}>{row.model}</option>}
                    {suggestedModels.map(item => (
                      <option key={item.id} value={item.id}>
                        {item.label && item.label !== item.id ? `${item.label} (${item.id})` : item.id}
                      </option>
                    ))}
                  </select>
                </Field>
                <Field label={t('Effort (optional)')}>
                  <select
                    disabled={!occupied}
                    value={row.effort}
                    onChange={e => updateRow(index, { effort: e.target.value as Seat['effort'] | '' })}
                  >
                    <option value="">{t('Auto')}</option>
                    {efforts.filter(value => value !== 'off' || row.harness === 'dsh').map(value => (
                      <option key={value} value={value}>{value}</option>
                    ))}
                  </select>
                </Field>
              </div>
            </div>
          );
        })}
      </div>

      <div className="ws-grp-h seat-pool-foot">
        {!selectablePairs.length && <span className="muted">{t('No connected Harness available for this role yet.')}</span>}
        {seatProblems.length > 0 && <span>{t('Saved seat unavailable. Replace it or clear it.')} {seatProblems.join(' · ')}</span>}
        {rows.length < 12 && (
          <button type="button" className="btn sm" onClick={addRow}>
            + {t('Add candidate')}
          </button>
        )}
      </div>

      <details>
        <summary>{t('Verification and commands')} ({verified.length}/{pairs.length})</summary>
        <p>{t('Verification starts a real run and may cost money. Reload after recording the result.')}</p>
        {pairs.map(pair => (
          <div className="pair-status" key={pair.harness}>
            <b>{harnessName(pair.harness)}</b> · {t(
              pair.status === 'PASS'
                ? (pair.reason === 'INSTALLED_LOCAL' ? 'Connected locally' : 'Verified')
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
  const [draftPools, setDraftPools] = useState<Record<SeatRole, DraftSeatRow[]>>();
  const [reworkRounds, setReworkRounds] = useState(2);
  const [dailyRuns, setDailyRuns] = useState(30);
  const [catalog, setCatalog] = useState<ModelCatalogView>();
  const [catalogBusy, setCatalogBusy] = useState(false);
  const [copiedMcp, setCopiedMcp] = useState(false);
  const [wake, setWake] = useState<WakeSettingsData | null>(null);
  const [wakeBusy, setWakeBusy] = useState(false);
  const [wakeError, setWakeError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [dirty, setDirty] = useState(false);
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
      setDraftPools(initialSeatPools(next.settings));
      setReworkRounds(next.settings.limits.reworkRounds);
      setDailyRuns(next.settings.limits.dailyRuns);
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
        if (refreshNow) setNotice('Connected Harnesses refreshed.');
      } else if (refreshNow) {
        setError('Could not refresh connected Harnesses.');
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

  async function copyMcpConfig() {
    if (!catalog?.mcpSetup) return;
    const snippet = JSON.stringify({
      mcpServers: {
        [catalog.mcpSetup.serverName]: {
          command: catalog.mcpSetup.command,
          args: catalog.mcpSetup.args,
          env: catalog.mcpSetup.env,
        }
      }
    }, null, 2);
    try {
      await navigator.clipboard.writeText(snippet);
      setCopiedMcp(true);
      setTimeout(() => setCopiedMcp(false), 2500);
    } catch {}
  }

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

  async function submitInput(input: unknown, isResume = false) {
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

  async function savePools() {
    if (!snapshot || !draftPools || busy || !online) return;
    const input = poolsUpdateInput(snapshot.settings, snapshot.settings.enabled, draftPools, { reworkRounds, dailyRuns });
    await submitInput(input, false);
  }

  async function resumePause(pause: AutomationPause) {
    if (!snapshot || busy || !online) return;
    const input = resumeInput(snapshot.settings, pause);
    await submitInput(input, true);
  }

  async function toggleMasterSwitch() {
    if (!snapshot || busy || !online) return;
    const nextEnabled = !snapshot.settings.enabled;
    if (dirty && draftPools) {
      const input = poolsUpdateInput(snapshot.settings, nextEnabled, draftPools, { reworkRounds, dailyRuns });
      await submitInput(input, false);
      return;
    }
    await submitInput(toggleEnabledInput(snapshot.settings, nextEnabled), false);
  }

  const settings = snapshot?.settings;
  const locked = busy || !online;
  const pauses = settings?.enabled ? snapshot?.pauses ?? [] : [];
  const missing = roles.filter(role => pauses.some(pause => pause.reason === 'SEAT_UNAVAILABLE' && pause.detail.role === role));
  const connectedHarnesses = (catalog?.harnesses ?? []).filter(entry => entry.installed);
  const mcpJson = catalog?.mcpSetup ? JSON.stringify({
    mcpServers: {
      [catalog.mcpSetup.serverName]: {
        command: catalog.mcpSetup.command,
        args: catalog.mcpSetup.args,
        env: catalog.mcpSetup.env,
      }
    }
  }, null, 2) : '';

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
                : 'Turn this switch on so each requirement runs its own isolated handoff board automatically after you assign Harnesses below.')}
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
            <b>{t('Connected Harnesses')}</b>
            {' '}({connectedHarnesses.length})
          </summary>
          <div className="catalog-bar">
            <small className="dim">
              {t('Only Harnesses with the AgileDev MCP installed or connected appear here — including custom Harnesses.')}
            </small>
            <button type="button" className="btn sm" disabled={catalogBusy || !online} onClick={() => void loadCatalog(true)}>
              {t(catalogBusy ? 'Refreshing…' : 'Refresh')}
            </button>
          </div>
          {connectedHarnesses.length > 0 ? (
            <div className="catalog-grid">
              {connectedHarnesses.map(entry => (
                <div className="catalog-item" key={entry.id}>
                  <div className="catalog-head">
                    <b>{entry.name}</b>
                    <span className={`chip ${entry.authStatus === 'LOGIN_REQUIRED' ? 'warn' : 'ok'}`}>
                      {t(
                        entry.authStatus === 'LOGIN_REQUIRED'
                          ? 'Login required'
                          : entry.discoverySource === 'mcp-handshake' || entry.discoverySource === 'mcp-register'
                            ? 'Live MCP'
                            : 'MCP connected'
                      )}
                    </span>
                  </div>
                  <small className="muted">
                    {entry.detectedPaths && entry.detectedPaths.length > 0
                      ? entry.detectedPaths[0]
                      : (entry.version ?? entry.id)}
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
          ) : (
            <p className="muted">{t('No Harness connected yet. Add the AgileDev MCP config below to any Harness to connect it.')}</p>
          )}
          {mcpJson && (
            <details className="mcp-setup-fold">
              <summary>{t('Connect another Harness via MCP')}</summary>
              <p className="dim">
                {t('Add this MCP server entry to any Harness (including your own custom Harness). Once it connects, AgileDev detects it automatically.')}
              </p>
              <pre className="tr-pre mono">{mcpJson}</pre>
              <div className="auto-save-bar">
                <button type="button" className="btn sm" onClick={() => void copyMcpConfig()}>
                  {t(copiedMcp ? 'Copied MCP config' : 'Copy MCP config')}
                </button>
              </div>
            </details>
          )}
        </details>
      )}

      {snapshot && settings && draftPools && (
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
                  <button className="btn" disabled={locked || dirty} onClick={() => void resumePause(pause)}>
                    {t('Resume automation')}
                  </button>
                )}
              </div>
            );
          })}

          <form
            onSubmit={e => { e.preventDefault(); void savePools(); }}
          >
            <fieldset disabled={locked}>
              <div className="auto-seats-head">
                <h3>{t('Role candidate pools')}</h3>
                <small className="dim">
                  {t('You can register multiple Harness + model candidates for each role. The first entry is the default; tasks can be dispatched to any candidate in the pool.')}
                </small>
              </div>
              {roles.map(role => (
                <SeatPoolSection
                  key={role}
                  role={role}
                  rows={draftPools[role]}
                  data={snapshot}
                  catalog={catalog}
                  onChange={nextRows => {
                    setDraftPools(prev => prev ? { ...prev, [role]: nextRows } : prev);
                    setDirty(true);
                    setNotice('');
                  }}
                />
              ))}

              <details className="auto-advanced">
                <summary>{t('Advanced limits & agent wake')}</summary>
                <div className="seat-fields limits">
                  <Field label={t('Rework rounds (0–10)')}>
                    <input
                      type="number"
                      min={0}
                      max={10}
                      required
                      value={reworkRounds}
                      onChange={e => { setReworkRounds(Number(e.target.value)); setDirty(true); setNotice(''); }}
                    />
                  </Field>
                  <Field label={t('Runs per 24 hours (1–500)')}>
                    <input
                      type="number"
                      min={1}
                      max={500}
                      required
                      value={dailyRuns}
                      onChange={e => { setDailyRuns(Number(e.target.value)); setDirty(true); setNotice(''); }}
                    />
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
