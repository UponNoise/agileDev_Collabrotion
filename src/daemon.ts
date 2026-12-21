import Database from 'better-sqlite3';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from './http.js';
import { HarnessVerifications } from './harness-verification.js';
import { ModelCatalog } from './model-catalog.js';
import { Store } from './store.js';
import { Coordinator } from './runner.js';
import { GitVerifier } from './git-verifier.js';
import { NativeAdapter } from './adapters.js';
import { loadConsultVerifications } from './consult-verification.js';
import { loadDispatchVerifications } from './dispatch-verification.js';
import { assertServiceStopped, processExists, readDescriptor, ServiceError } from './service-launcher.js';
import { currentServicePath, linkCurrentService } from './connection.js';

import { isOwnerClaimed, issueOwnerCredential, resetOwner } from './owner.js';

function publishMetadata(file: string, instance: string, value: object) {
  const temporary = `${file}.${instance}.tmp`;
  const json = JSON.stringify(value);
  try {
    writeFileSync(temporary, json, { mode: 0o600 });
    try { renameSync(temporary, file); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error;
      writeFileSync(file, json, { mode: 0o600 });
    }
  } finally { rmSync(temporary, { force: true }); }
}

function openDaemonControl(dataDir: string) {
  mkdirSync(dataDir, { recursive: true });
  const control = new Database(join(dataDir, 'daemon-control.sqlite'));
  control.pragma('busy_timeout = 3000');
  control.exec('CREATE TABLE IF NOT EXISTS daemon (id INTEGER PRIMARY KEY CHECK(id=1), pid INTEGER NOT NULL, instance TEXT NOT NULL)');
  return control;
}

export function resetStoppedOwner(dataDir: string) {
  const control = openDaemonControl(dataDir);
  try {
    control.transaction(() => {
      const held = control.prepare('SELECT pid FROM daemon WHERE id=1').get() as { pid: number } | undefined;
      assertServiceStopped(dataDir, held?.pid);
      const store = new Store(join(dataDir, 'workflow.sqlite'));
      try { resetOwner(store); } finally { store.close(); }
      for (const name of ['owner-credential.bin', 'owner-credential.bin.pending'])
        rmSync(join(dataDir, 'desktop', name), { force: true });
    }).immediate();
  } finally { control.close(); }
}

export async function serve(dataDir: string) {
  const lockFile = join(dataDir, 'daemon.lock');
  const descriptorFile = join(dataDir, 'daemon.json');
  const instance = randomUUID();
  const stopToken = randomBytes(32).toString('base64url');
  let endpoint: string;
  const metadata = () => ({ endpoint, pid: process.pid, instance, stopToken });
  const control = openDaemonControl(dataDir);
  try {
    control.transaction(() => {
      const held = control.prepare('SELECT pid FROM daemon WHERE id=1').get() as { pid: number } | undefined;
      const legacy = existsSync(lockFile) ? JSON.parse(readFileSync(lockFile, 'utf8')) as { pid: number } : null;
      if ((held && processExists(held.pid)) || (legacy && processExists(legacy.pid))) throw new ServiceError('SERVICE_LOCKED', 'A live process owns the service lock. Attach to it or reconcile it before restarting.');
      control.prepare('INSERT OR REPLACE INTO daemon(id,pid,instance) VALUES(1,?,?)').run(process.pid, instance);
      publishMetadata(lockFile, instance, { pid: process.pid, instance });
    }).immediate();
  } catch (error) { control.close(); throw error; }
  try {
    if (linkCurrentService(dataDir) === 'BLOCKED') {
      console.error(`CURRENT_SERVICE_BLOCKED: ${currentServicePath(dataDir)} is not a link. Remove it so that harness entries follow this service.`);
    }
  } catch (error) {
    console.error(`CURRENT_SERVICE_FAILED: ${error instanceof Error ? error.message : String(error)}`);
  }
  let store: Store | undefined;
  let coordinator: Coordinator | undefined;
  let verifier: GitVerifier | undefined;
  const trustInstalled = process.env.AGILEDEV_STRICT_HARNESS_VERIFY !== '1';
  const harnessVerification = new HarnessVerifications(dataDir, undefined, undefined, undefined, { trustInstalled });
  const modelCatalog = new ModelCatalog(dataDir, {
    endpoint: () => endpoint || `http://127.0.0.1:${process.env.AGILEDEV_PORT ?? '43170'}`,
  });
  let stopping = false;
  const release = () => {
    control.transaction(() => {
      if (existsSync(lockFile) && JSON.parse(readFileSync(lockFile, 'utf8')).instance === instance) unlinkSync(lockFile);
      control.prepare('DELETE FROM daemon WHERE id=1 AND instance=?').run(instance);
    }).immediate();
    control.close();
  };
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    harnessVerification.close();
    await coordinator?.close(); await verifier?.close(); await app.close(); store?.close(); release();
    process.exit(0);
  };
  let app: ReturnType<typeof createServer>;
  try {
    store = new Store(join(dataDir, 'workflow.sqlite'));
    harnessVerification.start();
    app = createServer(store, { instance, stop, stopToken, ownerClaimed: () => publishMetadata(descriptorFile, instance, metadata()) }, {
      consultAvailable: harness => coordinator?.canConsult(harness) === true,
      dispatchAvailable: harness => coordinator ? coordinator.canDispatch(harness) : harness !== 'agy',
      harnessVerification,
      modelCatalog,
      runsDir: join(dataDir, 'runs'),
    });
  }
  catch (error) { harnessVerification.close(); store?.close(); release(); throw error; }
  try {
    const runnerEnabled = process.env.AGILEDEV_RUNNER_ENABLED !== '0';
    const verification = runnerEnabled ? await loadConsultVerifications(dataDir) : null;
    const dispatchVerification = runnerEnabled ? await loadDispatchVerifications(dataDir) : null;
    endpoint = await app.listen({ host: '127.0.0.1', port: Number(process.env.AGILEDEV_PORT ?? 43170) });
    const previous = readDescriptor(dataDir);
    const ownerToken = isOwnerClaimed(store!) ? undefined : issueOwnerCredential(store!, previous?.ownerToken);
    publishMetadata(descriptorFile, instance, { ...metadata(), ownerToken });
    verifier = new GitVerifier(store!); verifier.start();
    if (runnerEnabled) void modelCatalog.refresh().catch(() => {});
    if (verification && dispatchVerification) {
      const adapter = new NativeAdapter(undefined, verification, { dispatchVerification, trustInstalledDispatch: trustInstalled });
      coordinator = new Coordinator(store!, {
        endpoint, directory: join(dataDir, 'runs'), bridgeScript: resolve(dirname(fileURLToPath(import.meta.url)), '../dist/cli.js'), adapter,
        concurrency: Number(process.env.AGILEDEV_CONCURRENCY ?? 2), maxRunMs: Number(process.env.AGILEDEV_MAX_RUN_MS ?? 1800000),
        executionDependencies: process.env.AGILEDEV_EXECUTION_DEPENDENCIES,
        verification: harnessVerification,
      });
      await coordinator.start();
    }
    console.log(JSON.stringify({ endpoint, pid: process.pid, dataDir }));
    process.once('SIGINT', () => void stop()); process.once('SIGTERM', () => void stop());
  } catch (error) { harnessVerification.close(); await coordinator?.close(); await verifier?.close(); await app.close(); store?.close(); release(); throw error; }
}
