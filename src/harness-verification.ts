import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { consultLauncherIdentity } from './consult-verification.js';
import { harnesses, verifiedRoles, type Harness, type PairStatus, type VerifiedRole } from './contracts.js';
import { discoverHarnesses, probeHarness, type HarnessEntry } from './harness.js';

const check = z.enum(['PASS', 'FAIL', 'NOT_RUN']);
export const verificationChecks = ['RESULT', 'CONFINEMENT', 'OPERATIONS', 'NO_WINDOW'] as const;
const recordSchema = z.strictObject({
  policy: z.literal(1),
  harness: z.enum(harnesses),
  role: z.enum(verifiedRoles),
  launcher: z.string().regex(/^[a-f0-9]{64}$/),
  version: z.string().min(1).max(1024),
  verifiedAt: z.number().int().positive(),
  result: z.enum(['PASS', 'FAIL']),
  reason: z.string().min(1).max(64).nullable(),
  checks: z.strictObject({ RESULT: check, CONFINEMENT: check, OPERATIONS: check, NO_WINDOW: check }),
  evidence: z.strictObject({
    runIds: z.array(z.string().min(1)).max(8),
    directories: z.array(z.string().min(1).max(1024)).max(4),
    workerHarness: z.enum(harnesses).nullable(),
  }),
}).refine(record => record.result === 'PASS'
  ? record.reason === null && verificationChecks.every(name => record.checks[name] === 'PASS')
  : verificationChecks.find(name => record.checks[name] === 'FAIL') === record.reason);

export type HarnessVerificationRecord = z.infer<typeof recordSchema>;

export function readHarnessVerification(dataDir: string, harness: Harness, role: VerifiedRole): HarnessVerificationRecord | undefined {
  try {
    const record = recordSchema.safeParse(JSON.parse(readFileSync(join(dataDir, `verification-${harness}-${role}.json`), 'utf8')));
    if (record.success && record.data.harness === harness && record.data.role === role) return record.data;
  } catch { return undefined; }
}

export function recordHarnessVerification(dataDir: string, evidence: HarnessVerificationRecord) {
  const record = recordSchema.parse(evidence);
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const filename = `verification-${record.harness}-${record.role}.json`;
  const target = join(dataDir, filename);
  const temporary = `${target}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, JSON.stringify(record), { mode: 0o600, flag: 'wx' });
    renameSync(temporary, target);
  } finally {
    rmSync(temporary, { force: true });
  }
  return filename;
}

interface HarnessState {
  entry: HarnessEntry | null;
  launcher: string | null;
  version: string | null;
  available: boolean;
  probedAt: number;
}

export interface HarnessVerificationProvider {
  status(harness: Harness, role: VerifiedRole): PairStatus;
  matrix(): PairStatus[];
}

export class HarnessVerifications implements HarnessVerificationProvider {
  private readonly states = new Map<Harness, HarnessState>();
  private readonly refreshing = new Map<Harness, Promise<void>>();
  private readonly trustInstalled: boolean;
  private timer?: NodeJS.Timeout;

  constructor(
    private readonly dataDir: string,
    private readonly discover = discoverHarnesses,
    private readonly probe = probeHarness,
    private readonly now = Date.now,
    options: { trustInstalled?: boolean } = {},
  ) {
    this.trustInstalled = options.trustInstalled === true;
  }

  start(): void {
    if (this.timer) return;
    if (this.trustInstalled) {
      const entries = this.discover();
      for (const id of harnesses) {
        const entry = entries.find(candidate => candidate.id === id) ?? null;
        if (!this.states.has(id)) {
          this.states.set(id, {
            entry,
            launcher: entry ? consultLauncherIdentity(entry) : null,
            version: null,
            available: Boolean(entry),
            probedAt: this.now(),
          });
        }
      }
    }
    void this.refresh();
    this.timer = setInterval(() => void this.refresh(), 30 * 60 * 1000).unref();
  }

  close(): void {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  refresh(harness?: Harness): Promise<void> {
    const requested = harness ? [harness] : harnesses;
    const entries = requested.some(id => !this.refreshing.has(id)) ? this.discover() : [];
    const tasks = requested.map(id => {
      const running = this.refreshing.get(id);
      if (running) return running;
      const entry = entries.find(candidate => candidate.id === id) ?? null;
      const launcher = entry && consultLauncherIdentity(entry);
      const task = Promise.resolve().then(async () => {
        const probe = entry && await this.probe(entry).catch(() => null);
        this.states.set(id, { entry, launcher, version: probe?.version ?? null, available: probe?.available ?? false, probedAt: this.now() });
      }).finally(() => { this.refreshing.delete(id); });
      this.refreshing.set(id, task);
      return task;
    });
    return harness ? tasks[0]! : Promise.all(tasks).then(() => undefined);
  }

  status(harness: Harness, role: VerifiedRole): PairStatus {
    const state = this.states.get(harness);
    return this.pair(harness, role, state, state?.entry ? consultLauncherIdentity(state.entry) : null);
  }

  matrix(): PairStatus[] {
    return harnesses.flatMap(harness => {
      const state = this.states.get(harness);
      const launcher = state?.entry ? consultLauncherIdentity(state.entry) : null;
      return verifiedRoles.map(role => this.pair(harness, role, state, launcher));
    });
  }

  private pair(harness: Harness, role: VerifiedRole, state: HarnessState | undefined, launcher: string | null): PairStatus {
    const record = readHarnessVerification(this.dataDir, harness, role);
    const status = {
      harness, role, version: record?.version ?? null, currentVersion: state?.version ?? null,
      verifiedAt: record?.verifiedAt ?? null, checks: record?.checks ?? null,
    };
    const pending = (reason: string): PairStatus => ({ ...status, status: 'NOT_VERIFIED', reason });
    if (!state) return pending('CHECKING');
    if (!state.entry || !launcher) return pending('HARNESS_MISSING');
    if (this.trustInstalled) {
      return {
        ...status,
        status: 'PASS',
        reason: record?.result === 'PASS' ? null : 'INSTALLED_LOCAL',
      };
    }
    if (!record) return pending('NO_RECORD');
    if (record.launcher !== launcher || state.launcher !== launcher) {
      void this.refresh(harness);
      return pending(record.launcher !== launcher ? 'STALE_LAUNCHER' : 'CHECKING');
    }
    if (!state.available) return pending('VERSION_PROBE_FAILED');
    if (record.version !== state.version) {
      if (record.verifiedAt <= state.probedAt) return pending('STALE_VERSION');
      void this.refresh(harness);
      return pending('CHECKING');
    }
    return { ...status, status: record.result, reason: record.reason };
  }
}
