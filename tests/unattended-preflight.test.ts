import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { consultLauncherIdentity } from '../src/consult-verification.js';
import { recordHarnessVerification } from '../src/harness-verification.js';

test('Windows unattended preflight checks inherited rights and synthetic Node launcher records without inference',
  { skip: process.platform !== 'win32', timeout: 60000 }, t => {
    const root = mkdtempSync(join(tmpdir(), 'preflight-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const data = join(root, 'data');
    const runs = join(data, 'runs');
    const temp = join(root, 'temp');
    mkdirSync(runs, { recursive: true });
    mkdirSync(temp);
    const system = join(process.env.SystemRoot!, 'System32');
    const user = execFileSync(join(system, 'whoami.exe'), ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8', windowsHide: true });
    const sid = user.match(/S-1-[\d-]+/)?.[0];
    assert.ok(sid);
    execFileSync(join(system, 'icacls.exe'), [runs, '/grant', `*${sid}:(OI)(CI)(WDAC,WO)`], { windowsHide: true });
    for (const role of ['lead', 'pm', 'qa', 'worker'] as const) {
      const harness = role === 'worker' ? 'codex' : 'dsh';
      recordHarnessVerification(data, {
        policy: 1, harness, role, verifiedAt: Date.now(), result: 'PASS', reason: null, version: process.version,
        launcher: consultLauncherIdentity({ id: harness, command: process.execPath, args: [] })!,
        checks: { RESULT: 'PASS', CONFINEMENT: 'PASS', OPERATIONS: 'PASS', NO_WINDOW: 'PASS' },
        evidence: { runIds: ['fixture'], directories: [], workerHarness: role === 'qa' ? 'codex' : null },
      });
    }
    const run = (status: number, extra: NodeJS.ProcessEnv = {}) => {
      const result = spawnSync(process.execPath, ['scripts/unattended-preflight.mjs', resolve('.'), data], {
        encoding: 'utf8', windowsHide: true, timeout: 20000,
        env: { ...process.env, TEMP: temp, TMP: temp, TMPDIR: temp, DEEPSEEK_API_KEY: 'fixture-secret',
          AGILEDEV_CODEX_PATH: process.execPath, AGILEDEV_DSH_PATH: process.execPath, ...extra },
      });
      assert.doesNotMatch(result.stdout + result.stderr, /fixture-secret/);
      assert.equal(result.status, status, result.stdout);
      assert.deepEqual(readdirSync(runs), []);
      return JSON.parse(result.stdout);
    };
    assert.equal(run(0).rights, 'OK');
    assert.equal(run(1, { DEEPSEEK_API_KEY: '' }).authEnv, 'MISSING');
    assert.equal(run(1, { TMPDIR: root }).temp, 'OVERLAP');
    unlinkSync(join(data, 'verification-dsh-qa.json'));
    assert.match(run(1).qa, /NO_RECORD/);
    rmSync(runs, { recursive: true });
    symlinkSync(temp, runs, 'junction');
    try {
      assert.equal(run(1).blockedAt, 'paths');
    } finally {
      unlinkSync(runs);
    }
  });
