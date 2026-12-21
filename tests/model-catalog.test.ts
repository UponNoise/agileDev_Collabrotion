import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { HarnessVerifications } from '../src/harness-verification.js';
import { createServer } from '../src/http.js';
import {
  classifyModel,
  ModelCatalog,
  parseAgyModelsOutput,
  parseCodexModelsCache,
  PRESET_TOOL_PROFILES,
  readPersistedCatalog,
} from '../src/model-catalog.js';
import { Store } from '../src/store.js';
import { Workflow } from '../src/workflow.js';

test('parseAgyModelsOutput parses helium-high and other models and detects login requirement', () => {
  const sample = [
    'Fetching available models...',
    'gemini-4-neon-high\tGemini Neon (High)',
    'gemini-helium-high\tGemini Helium (High)',
    'gemini-4-hydrogen-high\tGemini Hydrogen (High)',
  ].join('\n');
  const parsed = parseAgyModelsOutput(sample);
  assert.equal(parsed.authStatus, 'READY');
  assert.equal(parsed.models.length, 3);
  const helium = parsed.models.find(m => m.id === 'gemini-helium-high')!;
  assert.equal(helium.label, 'Gemini Helium (High)');
  assert.equal(helium.effort, 'high');
  assert.equal(helium.tier, 'workhorse');
  assert.ok(helium.recommendedRoles.includes('worker'));
  assert.ok(helium.tags.includes('frontend'));

  const neon = parsed.models.find(m => m.id === 'gemini-4-neon-high')!;
  assert.equal(neon.tier, 'frontier');
  assert.ok(neon.recommendedRoles.includes('lead'));

  const loginNeeded = parseAgyModelsOutput('Authentication required. Please visit the URL to log in:\nhttps://accounts.google.com/...');
  assert.equal(loginNeeded.authStatus, 'LOGIN_REQUIRED');
  assert.equal(loginNeeded.models.length, 0);
});

test('parseCodexModelsCache extracts slugs and classifies models', () => {
  const models = parseCodexModelsCache(JSON.stringify({
    models: [
      { slug: 'gpt-6.3-astra', display_name: 'GPT 6.3 Astra' },
      { slug: 'gpt-6.2-sol' },
      { slug: 'gpt-6.2-sol' },
    ],
  }));
  assert.equal(models.length, 2);
  assert.equal(models[0]!.id, 'gpt-6.3-astra');
  assert.equal(models[0]!.tier, 'frontier');
  assert.equal(models[1]!.id, 'gpt-6.2-sol');
  assert.equal(models[1]!.tier, 'workhorse');
  assert.equal(classifyModel('deepseek-flash').tier, 'fast');
});

test('ModelCatalog discovers harnesses, persists under <dataDir>/catalog/, and serves catalog_get to agents', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agiledev-catalog-test-'));
  const dataDir = join(root, 'data');
  const fakeHome = join(root, 'home');
  mkdirSync(join(fakeHome, '.codex'), { recursive: true });
  mkdirSync(join(fakeHome, '.copilot'), { recursive: true });
  mkdirSync(join(fakeHome, '.py-agent'), { recursive: true });
  writeFileSync(join(fakeHome, '.codex', 'models_cache.json'), JSON.stringify({
    models: [{ slug: 'gpt-6.2-sol' }, { slug: 'gpt-6.3-astra' }],
  }));

  const catalog = new ModelCatalog(dataDir, {
    discover: () => [
      { id: 'agy', command: 'agy.exe', args: [] },
      { id: 'codex', command: 'codex.exe', args: [] },
      { id: 'dsh', command: 'dsh.exe', args: [] },
    ],
    probe: async entry => ({ id: entry.id, available: true, version: `${entry.id}-1.0`, executionVerified: false }),
    discoverCursor: () => ({ command: 'cursor-agent.exe', args: [] }),
    runCommand: async (cmd, args) => {
      if (cmd === 'agy.exe' && args.includes('models')) {
        return { stdout: 'gemini-4-neon-high\tGemini Neon (High)\ngemini-helium-high\tGemini Helium (High)\n', stderr: '' };
      }
      if (cmd === 'cursor-agent.exe' && args.includes('--version')) {
        return { stdout: 'cursor-agent 0.9.0\n', stderr: '' };
      }
      return { stdout: '', stderr: '' };
    },
    homeDir: () => fakeHome,
  });

  const store = new Store(':memory:');
  try {
    const snap = await catalog.refresh();
    assert.equal(snap.harnesses.length, PRESET_TOOL_PROFILES.length);
    const agy = snap.harnesses.find(h => h.id === 'agy')!;
    assert.equal(agy.installed, true);
    assert.equal(agy.authStatus, 'READY');
    assert.equal(agy.automationSupported, true);
    assert.ok(agy.models.some(m => m.id === 'gemini-helium-high'));

    const cursor = snap.harnesses.find(h => h.id === 'cursor')!;
    assert.equal(cursor.installed, true);
    assert.equal(cursor.version, 'cursor-agent 0.9.0');
    assert.equal(cursor.automationSupported, false);

    const copilot = snap.harnesses.find(h => h.id === 'copilot')!;
    assert.equal(copilot.installed, true);
    assert.deepEqual(copilot.detectedPaths, ['~/.copilot']);

    const pyAgent = snap.harnesses.find(h => h.id === 'py-agent')!;
    assert.equal(pyAgent.installed, true);
    assert.deepEqual(pyAgent.detectedPaths, ['~/.py-agent']);

    const claude = snap.harnesses.find(h => h.id === 'claude-code')!;
    assert.equal(claude.installed, false);

    // Persisted files exist in fixed catalog folder
    assert.ok(existsSync(join(dataDir, 'catalog', 'harnesses.json')));
    assert.ok(existsSync(join(dataDir, 'catalog', 'agy.json')));
    assert.ok(existsSync(join(dataDir, 'catalog', 'codex.json')));
    assert.ok(existsSync(join(dataDir, 'catalog', 'cursor.json')));
    const reloaded = readPersistedCatalog(dataDir);
    assert.equal(reloaded?.harnesses.find(h => h.id === 'agy')?.models.length, 2);

    // Accessible through Workflow catalog_get for human and PM
    const flow = new Workflow(store, Date.now, undefined, undefined, undefined, catalog);
    const owner = store.bootstrap();
    const fromApi = flow.execute(owner.actor, 'catalog_get', {}) as typeof snap;
    assert.equal(fromApi.harnesses.find(h => h.id === 'codex')?.models.length, 2);

    // HTTP POST /api/command/catalog_get with refresh:true must await async refresh and return full snapshot
    const app = createServer(store, undefined, { modelCatalog: catalog });
    try {
      const response = await app.inject({
        method: 'POST',
        url: '/api/command/catalog_get',
        headers: { host: '127.0.0.1:43190', authorization: `Bearer ${owner.token}` },
        payload: { refresh: true },
      });
      assert.equal(response.statusCode, 200);
      const body = response.json();
      assert.equal(body.ok, true);
      assert.equal(body.result.version, 1);
      assert.equal(Array.isArray(body.result.harnesses), true);
      assert.equal(body.result.harnesses.length, PRESET_TOOL_PROFILES.length);
    } finally {
      await app.close();
    }
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('HarnessVerifications trustInstalled makes all locally discovered harnesses selectable across every seat role', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agiledev-trust-installed-'));
  try {
    const verifications = new HarnessVerifications(
      dir,
      () => [
        { id: 'agy', command: process.execPath, args: [] },
        { id: 'codex', command: process.execPath, args: [] },
        { id: 'dsh', command: process.execPath, args: [] },
      ],
      async entry => ({ id: entry.id, available: true, version: '1.0.0', executionVerified: false }),
      Date.now,
      { trustInstalled: true },
    );
    verifications.start();
    try {
      for (const role of ['pm', 'lead', 'worker', 'qa'] as const) {
        assert.equal(verifications.status('agy', role).status, 'PASS');
        assert.equal(verifications.status('codex', role).status, 'PASS');
        assert.equal(verifications.status('dsh', role).status, 'PASS');
        assert.equal(verifications.status('claude-code', role).status, 'NOT_VERIFIED');
      }
    } finally {
      verifications.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
