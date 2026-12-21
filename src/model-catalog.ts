import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { Harness, SeatRole, seatEfforts } from './contracts.js';
import { discoverHarnesses, harnessEnvironment, probeHarness, type HarnessEntry } from './harness.js';

const exec = promisify(execFile);

export type CatalogHarnessId = string;
export type ModelTier = 'frontier' | 'workhorse' | 'fast';
export type AuthStatus = 'READY' | 'LOGIN_REQUIRED' | 'UNKNOWN';
export type EffortLevel = typeof seatEfforts[number];

export interface CatalogModel {
  id: string;
  label: string;
  effort: EffortLevel | null;
  tier: ModelTier;
  recommendedRoles: SeatRole[];
  tags: string[];
}

export interface HarnessCatalogEntry {
  id: CatalogHarnessId;
  name: string;
  installed: boolean;
  version: string | null;
  authStatus: AuthStatus;
  discoverySource: 'mcp-handshake' | 'mcp-register' | 'mcp-config' | 'cli' | 'cache' | 'known-defaults' | 'unavailable';
  automationSupported: boolean;
  detectedPaths: string[];
  lastSeenAt?: string | null;
  models: CatalogModel[];
  updatedAt: string;
}

export interface McpSetupInfo {
  serverName: string;
  command: string;
  args: string[];
  env: Record<string, string>;
}

export interface ModelCatalogSnapshot {
  version: 1;
  catalogDir: string;
  updatedAt: string;
  mcpSetup?: McpSetupInfo;
  harnesses: HarnessCatalogEntry[];
}

export interface ConnectedHarnessInput {
  id?: string;
  name: string;
  version?: string | null;
  models?: Array<string | { id: string; label?: string }>;
  source?: 'mcp-handshake' | 'mcp-register';
}

export interface ConnectedHarnessRecord {
  id: string;
  name: string;
  version: string | null;
  models: CatalogModel[];
  source: 'mcp-handshake' | 'mcp-register';
  lastSeenAt: string;
}

export interface ModelCatalogProvider {
  snapshot(): ModelCatalogSnapshot;
  refresh(): Promise<ModelCatalogSnapshot>;
  registerConnected?(input: ConnectedHarnessInput): HarnessCatalogEntry;
}

interface KnownHarnessProfile {
  id: Harness | 'cursor';
  name: string;
  automationSupported: boolean;
  /** Config files where an AgileDev MCP server registration lives for this Harness. */
  mcpConfigFiles: readonly string[];
  aliases: readonly string[];
  defaultModels: readonly [string, string][];
}

export const KNOWN_HARNESS_PROFILES: readonly KnownHarnessProfile[] = [
  {
    id: 'agy',
    name: 'Antigravity',
    automationSupported: true,
    mcpConfigFiles: [join('.gemini', 'antigravity', 'mcp_config.json')],
    aliases: ['agy', 'antigravity', 'google-antigravity', 'antigravity-ide'],
    defaultModels: [
      ['gemini-4-neon-high', 'Gemini Neon (High)'],
      ['gemini-4-carbon-high', 'Gemini Carbon (High)'],
      ['gemini-4-hydrogen-high', 'Gemini Hydrogen (High)'],
      ['gemini-helium-high', 'Gemini Helium (High)'],
    ],
  },
  {
    id: 'codex',
    name: 'Codex',
    automationSupported: true,
    mcpConfigFiles: [join('.codex', 'config.toml')],
    aliases: ['codex', 'openai-codex', 'codex-cli'],
    defaultModels: [
      ['gpt-6.3-astra', 'GPT 6.3 Astra'],
    ],
  },
  {
    id: 'dsh',
    name: 'DeepSeek Harness',
    automationSupported: true,
    mcpConfigFiles: [
      join('.dsh', 'profiles', 'desktop', 'cordis.patch.yml'),
      join('.dsh', 'cordis.patch.yml'),
      join('.dsh', 'mcp.json'),
    ],
    aliases: ['dsh', 'deepseek', 'deepseek-harness'],
    defaultModels: [
      ['deepseek-flash', 'DeepSeek 4.1 Flash'],
      ['gemini-4-hydrogen', 'Gemini 4 Hydrogen'],
    ],
  },
  {
    id: 'claude-code',
    name: 'Claude Code',
    automationSupported: true,
    mcpConfigFiles: ['.claude.json', join('.claude', 'settings.json')],
    aliases: ['claude', 'claude-code', 'claude-desktop'],
    defaultModels: [
      ['claude-opus-5-5', 'Claude Opus 5.5'],
      ['claude-sonnet-5-5', 'Claude Sonnet 5.5'],
    ],
  },
  {
    id: 'cursor',
    name: 'Cursor',
    automationSupported: false,
    mcpConfigFiles: [join('.cursor', 'mcp.json')],
    aliases: ['cursor', 'cursor-ide', 'cursor-agent'],
    defaultModels: [
      ['auto', 'Cursor Auto'],
      ['claude-sonnet-5-5', 'Claude Sonnet 5.5'],
      ['gpt-6.3-astra', 'GPT 6.3 Astra'],
    ],
  },
];

export function normalizeHarnessId(rawIdOrName: string): string {
  const cleaned = rawIdOrName.trim().toLowerCase();
  for (const profile of KNOWN_HARNESS_PROFILES) {
    if (profile.id === cleaned || profile.aliases.some(alias => cleaned === alias || cleaned.includes(alias))) {
      return profile.id;
    }
  }
  const slug = cleaned.replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64);
  return slug || 'custom-harness';
}

export function classifyModel(id: string, label?: string): CatalogModel {
  const lower = id.toLowerCase();
  const effortMatch = lower.match(/-(off|low|medium|high|xhigh|max)$/);
  const effort = (effortMatch?.[1] as EffortLevel | undefined) ?? null;
  const displayLabel = label?.trim() || id;

  if (lower.includes('helium')) {
    return {
      id, label: displayLabel, effort, tier: 'workhorse',
      recommendedRoles: ['worker', 'qa'], tags: ['frontend', 'implementation', 'fast'],
    };
  }
  if (lower.includes('hydrogen')) {
    return {
      id, label: displayLabel, effort, tier: 'workhorse',
      recommendedRoles: ['worker', 'qa'], tags: ['implementation', 'coding'],
    };
  }
  if (lower.includes('6.3-astra')) {
    return {
      id, label: displayLabel, effort, tier: 'frontier',
      recommendedRoles: ['lead', 'pm', 'worker', 'qa'], tags: ['architecture', 'implementation', 'coding', 'recommended'],
    };
  }
  if (lower.includes('neon') || lower.includes('opus') || lower.includes('orchestrator')) {
    return {
      id, label: displayLabel, effort, tier: 'frontier',
      recommendedRoles: ['lead', 'pm'], tags: ['architecture', 'design', 'review'],
    };
  }
  if (lower.includes('carbon') || lower.includes('sonnet') || lower.includes('6.2-astra') || lower.includes('6-astra')) {
    return {
      id, label: displayLabel, effort, tier: 'frontier',
      recommendedRoles: ['lead', 'pm', 'worker'], tags: ['design', 'coding', 'review'],
    };
  }
  if (lower.includes('sol') || lower.includes('terra') || lower.includes('codex')) {
    return {
      id, label: displayLabel, effort, tier: 'workhorse',
      recommendedRoles: ['worker', 'qa'], tags: ['implementation', 'backend', 'testing'],
    };
  }
  if (lower.includes('flash') || lower.includes('luna') || lower.includes('mini') || lower.includes('haiku')) {
    return {
      id, label: displayLabel, effort, tier: 'fast',
      recommendedRoles: ['worker', 'qa'], tags: ['fast', 'testing', 'cost-effective'],
    };
  }
  return {
    id, label: displayLabel, effort, tier: 'workhorse',
    recommendedRoles: ['worker', 'qa'], tags: ['general'],
  };
}

export function parseAgyModelsOutput(output: string): { models: CatalogModel[]; authStatus: AuthStatus } {
  if (/authentication required|please visit the url to log in/i.test(output)) {
    return { models: [], authStatus: 'LOGIN_REQUIRED' };
  }
  const models: CatalogModel[] = [];
  const seen = new Set<string>();
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || /^fetching\b/i.test(line)) continue;
    const parts = line.split(/\t+/);
    const id = parts[0]?.trim();
    if (!id || !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,79}$/.test(id) || seen.has(id)) continue;
    seen.add(id);
    models.push(classifyModel(id, parts[1]?.trim()));
  }
  return {
    models,
    authStatus: models.length > 0 ? 'READY' : 'UNKNOWN',
  };
}

export function parseCodexModelsCache(raw: string): CatalogModel[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  const list = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === 'object' && Array.isArray((parsed as { models?: unknown }).models)
      ? (parsed as { models: unknown[] }).models
      : [];
  const models: CatalogModel[] = [];
  const seen = new Set<string>();
  for (const item of list) {
    const id = typeof item === 'string'
      ? item.trim()
      : item && typeof item === 'object'
        ? String((item as { slug?: unknown; id?: unknown }).slug ?? (item as { id?: unknown }).id ?? '').trim()
        : '';
    const label = item && typeof item === 'object' && typeof (item as { display_name?: unknown; name?: unknown }).display_name === 'string'
      ? (item as { display_name: string }).display_name
      : undefined;
    if (!id || !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,79}$/.test(id) || seen.has(id)) continue;
    seen.add(id);
    models.push(classifyModel(id, label));
  }
  return models;
}

function writeJsonAtomic(file: string, value: unknown) {
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  const json = JSON.stringify(value, null, 2) + '\n';
  try {
    writeFileSync(tmp, json, { mode: 0o600 });
    try {
      renameSync(tmp, file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error;
      writeFileSync(file, json, { mode: 0o600 });
    }
  } finally {
    rmSync(tmp, { force: true });
  }
}

export interface CatalogDeps {
  discover?: () => HarnessEntry[];
  probe?: typeof probeHarness;
  runCommand?: (command: string, args: string[], env: NodeJS.ProcessEnv, timeoutMs: number) => Promise<{ stdout: string; stderr: string }>;
  homeDir?: () => string;
  now?: () => number;
  endpoint?: () => string;
}

const defaultRunCommand = async (command: string, args: string[], env: NodeJS.ProcessEnv, timeoutMs: number) => {
  const { stdout, stderr } = await exec(command, args, { env, timeout: timeoutMs, windowsHide: true, maxBuffer: 512 * 1024 });
  return { stdout, stderr };
};

export function catalogDirectory(dataDir: string) {
  return join(dataDir, 'catalog');
}

export function readPersistedCatalog(dataDir: string): ModelCatalogSnapshot | null {
  const file = join(catalogDirectory(dataDir), 'harnesses.json');
  if (!existsSync(file)) return null;
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as ModelCatalogSnapshot;
    if (parsed && parsed.version === 1 && Array.isArray(parsed.harnesses)) return parsed;
  } catch {}
  return null;
}

function readPersistedHarness(dataDir: string, id: string): HarnessCatalogEntry | null {
  const safeId = id.replace(/[^a-zA-Z0-9._-]/g, '_');
  const file = join(catalogDirectory(dataDir), `${safeId}.json`);
  if (!existsSync(file)) return null;
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as HarnessCatalogEntry;
    if (parsed && parsed.id === id && Array.isArray(parsed.models)) return parsed;
  } catch {}
  return null;
}

function readConnectedRegistry(dataDir: string): Map<string, ConnectedHarnessRecord> {
  const file = join(catalogDirectory(dataDir), 'connected-harnesses.json');
  const map = new Map<string, ConnectedHarnessRecord>();
  if (!existsSync(file)) return map;
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as { harnesses?: ConnectedHarnessRecord[] };
    for (const item of parsed?.harnesses ?? []) {
      if (item && typeof item.id === 'string' && typeof item.name === 'string') {
        map.set(item.id, item);
      }
    }
  } catch {}
  return map;
}

function writeConnectedRegistry(dataDir: string, map: Map<string, ConnectedHarnessRecord>) {
  const dir = catalogDirectory(dataDir);
  mkdirSync(dir, { recursive: true });
  writeJsonAtomic(join(dir, 'connected-harnesses.json'), {
    version: 1,
    harnesses: [...map.values()],
  });
}

export function persistCatalog(dataDir: string, snapshot: ModelCatalogSnapshot) {
  const dir = catalogDirectory(dataDir);
  mkdirSync(dir, { recursive: true });
  writeJsonAtomic(join(dir, 'harnesses.json'), snapshot);
  for (const entry of snapshot.harnesses) {
    const safeId = entry.id.replace(/[^a-zA-Z0-9._-]/g, '_');
    writeJsonAtomic(join(dir, `${safeId}.json`), entry);
  }
}

function detectAgileDevMcpConfigs(baseHome: string, relFiles: readonly string[]): string[] {
  const found: string[] = [];
  for (const rel of relFiles) {
    const full = join(baseHome, rel);
    if (!existsSync(full)) continue;
    try {
      const content = readFileSync(full, 'utf8');
      if (/\bagiledev\b/i.test(content)) {
        found.push(`~/${rel.replace(/\\/g, '/')}`);
      }
    } catch {}
  }
  return found;
}

function buildMcpSetup(endpoint: string): McpSetupInfo {
  const cliPath = resolve(dirname(fileURLToPath(import.meta.url)), '../dist/cli.js');
  return {
    serverName: 'agiledev',
    command: process.execPath,
    args: [cliPath, 'mcp', '--shared'],
    env: { AGILEDEV_ENDPOINT: endpoint },
  };
}

function normalizeInputModels(models?: Array<string | { id: string; label?: string }>): CatalogModel[] {
  if (!models?.length) return [];
  const out: CatalogModel[] = [];
  const seen = new Set<string>();
  for (const item of models) {
    const id = (typeof item === 'string' ? item : item.id).trim();
    const label = typeof item === 'string' ? undefined : item.label?.trim();
    if (!id || !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,79}$/.test(id) || seen.has(id)) continue;
    seen.add(id);
    out.push(classifyModel(id, label));
  }
  return out;
}

export class ModelCatalog implements ModelCatalogProvider {
  private current: ModelCatalogSnapshot;
  private inflight: Promise<ModelCatalogSnapshot> | null = null;
  private readonly connected: Map<string, ConnectedHarnessRecord>;
  private readonly discover?: () => HarnessEntry[];
  private readonly probe?: typeof probeHarness;
  private readonly runCommand?: NonNullable<CatalogDeps['runCommand']>;
  private readonly homeDir: () => string;
  private readonly now: () => number;
  private readonly endpoint: () => string;

  constructor(private readonly dataDir: string, deps: CatalogDeps = {}) {
    this.discover = deps.discover;
    this.probe = deps.probe;
    this.runCommand = deps.runCommand;
    this.homeDir = deps.homeDir ?? homedir;
    this.now = deps.now ?? (() => Date.now());
    this.endpoint = deps.endpoint ?? (() => `http://127.0.0.1:${process.env.AGILEDEV_PORT ?? '43190'}`);
    this.connected = readConnectedRegistry(dataDir);
    const persisted = readPersistedCatalog(dataDir);
    this.current = persisted
      ? { ...persisted, mcpSetup: buildMcpSetup(this.endpoint()) }
      : {
          version: 1,
          catalogDir: catalogDirectory(dataDir),
          updatedAt: new Date(this.now()).toISOString(),
          mcpSetup: buildMcpSetup(this.endpoint()),
          harnesses: [],
        };
  }

  snapshot(): ModelCatalogSnapshot {
    return { ...this.current, mcpSetup: buildMcpSetup(this.endpoint()) };
  }

  registerConnected(input: ConnectedHarnessInput): HarnessCatalogEntry {
    const ts = new Date(this.now()).toISOString();
    const id = normalizeHarnessId(input.id?.trim() || input.name);
    const known = KNOWN_HARNESS_PROFILES.find(profile => profile.id === id);
    const existing = this.connected.get(id);
    const incomingModels = normalizeInputModels(input.models);
    const mergedModels = incomingModels.length > 0
      ? incomingModels
      : existing?.models.length
        ? existing.models
        : this.current.harnesses.find(h => h.id === id)?.models ?? (known ? known.defaultModels.map(([mId, mLabel]) => classifyModel(mId, mLabel)) : []);

    const record: ConnectedHarnessRecord = {
      id,
      name: known ? known.name : (input.name.trim() || id),
      version: input.version?.trim() || existing?.version || null,
      models: mergedModels,
      source: input.source ?? 'mcp-handshake',
      lastSeenAt: ts,
    };
    this.connected.set(id, record);
    try { writeConnectedRegistry(this.dataDir, this.connected); } catch {}

    const prevEntry = this.current.harnesses.find(h => h.id === id);
    const entry: HarnessCatalogEntry = {
      id,
      name: record.name,
      installed: true,
      version: record.version ?? prevEntry?.version ?? null,
      authStatus: 'READY',
      discoverySource: record.source,
      automationSupported: known ? known.automationSupported : false,
      detectedPaths: prevEntry?.detectedPaths ?? [],
      lastSeenAt: ts,
      models: record.models,
      updatedAt: ts,
    };
    const nextHarnesses = [
      ...this.current.harnesses.filter(h => h.id !== id),
      entry,
    ];
    this.current = {
      version: 1,
      catalogDir: catalogDirectory(this.dataDir),
      updatedAt: ts,
      mcpSetup: buildMcpSetup(this.endpoint()),
      harnesses: nextHarnesses,
    };
    try { persistCatalog(this.dataDir, this.current); } catch {}
    return entry;
  }

  refresh(): Promise<ModelCatalogSnapshot> {
    if (this.inflight) return this.inflight;
    this.inflight = this.scan()
      .then(result => {
        this.current = result;
        try { persistCatalog(this.dataDir, result); } catch {}
        return result;
      })
      .finally(() => {
        this.inflight = null;
      });
    return this.inflight;
  }

  private async scan(): Promise<ModelCatalogSnapshot> {
    const baseHome = this.homeDir();
    const discovered = new Map((this.discover ?? discoverHarnesses)().map(entry => [entry.id as string, entry]));
    const ts = new Date(this.now()).toISOString();
    const runCmd = this.runCommand ?? defaultRunCommand;
    const entries: HarnessCatalogEntry[] = [];
    const seenIds = new Set<string>();

    for (const profile of KNOWN_HARNESS_PROFILES) {
      const id = profile.id;
      const mcpConfigs = detectAgileDevMcpConfigs(baseHome, profile.mcpConfigFiles);
      const liveRecord = this.connected.get(id);
      const cliEntry = discovered.get(id);
      // Include a known Harness ONLY if AgileDev MCP is actually registered/connected for it
      // (or when an explicit discover mock is injected in tests).
      const connectedHere = mcpConfigs.length > 0 || Boolean(liveRecord) || (Boolean(this.discover) && Boolean(cliEntry));
      if (!connectedHere) continue;

      seenIds.add(id);
      const previous = this.current.harnesses.find(item => item.id === id) ?? readPersistedHarness(this.dataDir, id);
      let version: string | null = liveRecord?.version ?? previous?.version ?? null;
      if (this.probe && cliEntry) {
        const probed = await this.probe(cliEntry).catch(() => ({ id, available: false as const, version: undefined }));
        if (probed.available && probed.version) version = probed.version;
      }

      let models: CatalogModel[] = liveRecord?.models.length ? liveRecord.models : [];
      let authStatus: AuthStatus = 'READY';
      let discoverySource: HarnessCatalogEntry['discoverySource'] = liveRecord
        ? liveRecord.source
        : mcpConfigs.length > 0
          ? 'mcp-config'
          : 'cli';

      if (id === 'codex' && models.length === 0) {
        const cachePath = join(baseHome, '.codex', 'models_cache.json');
        const cached = existsSync(cachePath) ? parseCodexModelsCache(readFileSync(cachePath, 'utf8')) : [];
        models = cached.length > 0 ? cached : profile.defaultModels.map(([mId, mLabel]) => classifyModel(mId, mLabel));
        if (cached.length > 0 && !liveRecord) discoverySource = 'cache';
      } else if (id === 'agy' && models.length === 0) {
        if (!this.runCommand && previous && previous.models.length > 0) {
          models = previous.models;
          authStatus = previous.authStatus === 'LOGIN_REQUIRED' ? 'LOGIN_REQUIRED' : 'READY';
        } else if (cliEntry) {
          try {
            const out = await runCmd(cliEntry.command, [...cliEntry.args, 'models'], harnessEnvironment(cliEntry.env), 4000);
            const parsed = parseAgyModelsOutput(`${out.stdout}\n${out.stderr}`);
            if (parsed.models.length > 0 || parsed.authStatus === 'LOGIN_REQUIRED') {
              models = parsed.models;
              authStatus = parsed.authStatus;
            }
          } catch {}
        }
        if (models.length === 0 && authStatus !== 'LOGIN_REQUIRED') {
          models = profile.defaultModels.map(([mId, mLabel]) => classifyModel(mId, mLabel));
        }
      } else if (models.length === 0) {
        models = profile.defaultModels.map(([mId, mLabel]) => classifyModel(mId, mLabel));
      }

      entries.push({
        id,
        name: profile.name,
        installed: true,
        version,
        authStatus,
        discoverySource,
        automationSupported: profile.automationSupported && Boolean(cliEntry || !this.discover),
        detectedPaths: mcpConfigs,
        lastSeenAt: liveRecord?.lastSeenAt ?? previous?.lastSeenAt ?? null,
        models,
        updatedAt: ts,
      });
    }

    // Also include every custom / third-party Harness that connected via AgileDev MCP handshake or harness_register!
    for (const record of this.connected.values()) {
      if (seenIds.has(record.id)) continue;
      seenIds.add(record.id);
      entries.push({
        id: record.id,
        name: record.name,
        installed: true,
        version: record.version,
        authStatus: 'READY',
        discoverySource: record.source,
        automationSupported: false,
        detectedPaths: [],
        lastSeenAt: record.lastSeenAt,
        models: record.models,
        updatedAt: ts,
      });
    }

    return {
      version: 1,
      catalogDir: catalogDirectory(this.dataDir),
      updatedAt: ts,
      mcpSetup: buildMcpSetup(this.endpoint()),
      harnesses: entries,
    };
  }
}
