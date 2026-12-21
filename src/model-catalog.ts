import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';
import { promisify } from 'node:util';
import type { Harness, SeatRole, seatEfforts } from './contracts.js';
import { discoverHarnesses, harnessEnvironment, probeHarness, type HarnessEntry } from './harness.js';

const exec = promisify(execFile);

export type CatalogHarnessId =
  | Harness
  | 'cursor'
  | 'copilot'
  | 'cline'
  | 'trae'
  | 'codebuddy'
  | 'workbuddy'
  | 'windsurf'
  | 'aider'
  | 'opencode'
  | 'py-agent';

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
  discoverySource: 'home-dir' | 'cli' | 'cache' | 'known-defaults' | 'unavailable';
  automationSupported: boolean;
  detectedPaths: string[];
  models: CatalogModel[];
  updatedAt: string;
}

export interface ModelCatalogSnapshot {
  version: 1;
  catalogDir: string;
  updatedAt: string;
  harnesses: HarnessCatalogEntry[];
}

export interface ModelCatalogProvider {
  snapshot(): ModelCatalogSnapshot;
  refresh(): Promise<ModelCatalogSnapshot>;
}

interface PresetToolProfile {
  id: CatalogHarnessId;
  name: string;
  automationSupported: boolean;
  /** Relative subdirectories inside the user's home directory (C:\Users\<user> or ~). */
  homeDirs: readonly string[];
  defaultModels: readonly [string, string][];
}

export const PRESET_TOOL_PROFILES: readonly PresetToolProfile[] = [
  {
    id: 'agy',
    name: 'Antigravity',
    automationSupported: true,
    homeDirs: ['.antigravity', '.antigravity-agent', '.antigravity-ide', join('.gemini', 'antigravity')],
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
    homeDirs: ['.codex'],
    defaultModels: [
      ['gpt-6.3-astra', 'GPT 6.3 Astra'],
    ],
  },
  {
    id: 'dsh',
    name: 'DeepSeek Harness',
    automationSupported: true,
    homeDirs: ['.dsh', '.deepseek'],
    defaultModels: [
      ['deepseek-flash', 'DeepSeek 4.1 Flash'],
      ['gemini-4-hydrogen', 'Gemini 4 Hydrogen'],
    ],
  },
  {
    id: 'claude-code',
    name: 'Claude Code',
    automationSupported: true,
    homeDirs: ['.claude'],
    defaultModels: [
      ['claude-opus-5-5', 'Claude Opus 5.5'],
      ['claude-sonnet-5-5', 'Claude Sonnet 5.5'],
    ],
  },
  {
    id: 'cursor',
    name: 'Cursor',
    automationSupported: false,
    homeDirs: ['.cursor'],
    defaultModels: [
      ['auto', 'Cursor Auto'],
      ['claude-sonnet-5-5', 'Claude Sonnet 5.5'],
      ['gpt-6.3-astra', 'GPT 6.3 Astra'],
    ],
  },
  {
    id: 'copilot',
    name: 'GitHub Copilot',
    automationSupported: false,
    homeDirs: ['.copilot', join('.config', 'github-copilot')],
    defaultModels: [],
  },
  {
    id: 'cline',
    name: 'Cline',
    automationSupported: false,
    homeDirs: ['.cline'],
    defaultModels: [],
  },
  {
    id: 'trae',
    name: 'Trae',
    automationSupported: false,
    homeDirs: ['.trae', '.trae-cn'],
    defaultModels: [],
  },
  {
    id: 'codebuddy',
    name: 'CodeBuddy',
    automationSupported: false,
    homeDirs: ['.codebuddy'],
    defaultModels: [],
  },
  {
    id: 'workbuddy',
    name: 'WorkBuddy',
    automationSupported: false,
    homeDirs: ['.workbuddy'],
    defaultModels: [],
  },
  {
    id: 'windsurf',
    name: 'Windsurf',
    automationSupported: false,
    homeDirs: ['.windsurf', join('.codeium', 'windsurf')],
    defaultModels: [],
  },
  {
    id: 'aider',
    name: 'Aider',
    automationSupported: false,
    homeDirs: ['.aider'],
    defaultModels: [],
  },
  {
    id: 'opencode',
    name: 'OpenCode',
    automationSupported: false,
    homeDirs: ['.opencode', join('.config', 'opencode')],
    defaultModels: [],
  },
  {
    id: 'py-agent',
    name: 'Py-Agent / Pi',
    automationSupported: false,
    homeDirs: ['.py-agent', '.pi', '.pydantic-ai'],
    defaultModels: [],
  },
];

export function classifyModel(id: string, label?: string): CatalogModel {
  const lower = id.toLowerCase();
  const effortMatch = lower.match(/-(off|low|medium|high|xhigh|max)$/);
  const effort = (effortMatch?.[1] as EffortLevel | undefined) ?? null;
  const displayLabel = label?.trim() || id;

  if (lower.includes('helium')) {
    return {
      id,
      label: displayLabel,
      effort,
      tier: 'workhorse',
      recommendedRoles: ['worker', 'qa'],
      tags: ['frontend', 'implementation', 'fast'],
    };
  }
  if (lower.includes('hydrogen')) {
    return {
      id,
      label: displayLabel,
      effort,
      tier: 'workhorse',
      recommendedRoles: ['worker', 'qa'],
      tags: ['implementation', 'coding'],
    };
  }
  if (lower.includes('6.3-astra')) {
    return {
      id,
      label: displayLabel,
      effort,
      tier: 'frontier',
      recommendedRoles: ['lead', 'pm', 'worker', 'qa'],
      tags: ['architecture', 'implementation', 'coding', 'recommended'],
    };
  }
  if (lower.includes('neon') || lower.includes('opus') || lower.includes('orchestrator')) {
    return {
      id,
      label: displayLabel,
      effort,
      tier: 'frontier',
      recommendedRoles: ['lead', 'pm'],
      tags: ['architecture', 'design', 'review'],
    };
  }
  if (lower.includes('carbon') || lower.includes('sonnet') || lower.includes('6.2-astra') || lower.includes('6-astra')) {
    return {
      id,
      label: displayLabel,
      effort,
      tier: 'frontier',
      recommendedRoles: ['lead', 'pm', 'worker'],
      tags: ['design', 'coding', 'review'],
    };
  }
  if (lower.includes('sol') || lower.includes('terra') || lower.includes('codex')) {
    return {
      id,
      label: displayLabel,
      effort,
      tier: 'workhorse',
      recommendedRoles: ['worker', 'qa'],
      tags: ['implementation', 'backend', 'testing'],
    };
  }
  if (lower.includes('flash') || lower.includes('luna') || lower.includes('mini') || lower.includes('haiku')) {
    return {
      id,
      label: displayLabel,
      effort,
      tier: 'fast',
      recommendedRoles: ['worker', 'qa'],
      tags: ['fast', 'testing', 'cost-effective'],
    };
  }
  return {
    id,
    label: displayLabel,
    effort,
    tier: 'workhorse',
    recommendedRoles: ['worker', 'qa'],
    tags: ['general'],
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

function findExecutable(names: readonly string[]): string | undefined {
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    for (const name of names) {
      for (const ext of process.platform === 'win32' ? ['.exe', '.cmd', ''] : ['']) {
        const candidate = join(dir, name + ext);
        if (existsSync(candidate)) return candidate;
      }
    }
  }
  return undefined;
}

export function discoverCursorCli(): { command: string; args: string[] } | undefined {
  const explicit = process.env.AGILEDEV_CURSOR_PATH;
  if (explicit && existsSync(explicit)) return { command: explicit, args: [] };
  const onPath = findExecutable(['cursor-agent', 'cursor']);
  if (onPath) return { command: onPath, args: [] };
  if (process.platform === 'win32') {
    const local = process.env.LOCALAPPDATA ?? '';
    for (const candidate of [
      join(local, 'Programs', 'cursor', 'resources', 'app', 'bin', 'cursor.cmd'),
      join(local, 'Programs', 'cursor', 'Cursor.exe'),
    ]) {
      if (existsSync(candidate)) return { command: candidate, args: [] };
    }
  }
  return undefined;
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
  discoverCursor?: () => { command: string; args: string[] } | undefined;
  runCommand?: (command: string, args: string[], env: NodeJS.ProcessEnv, timeoutMs: number) => Promise<{ stdout: string; stderr: string }>;
  homeDir?: () => string;
  now?: () => number;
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

function readPersistedHarness(dataDir: string, id: CatalogHarnessId): HarnessCatalogEntry | null {
  const file = join(catalogDirectory(dataDir), `${id}.json`);
  if (!existsSync(file)) return null;
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as HarnessCatalogEntry;
    if (parsed && parsed.id === id && Array.isArray(parsed.models)) return parsed;
  } catch {}
  return null;
}

export function persistCatalog(dataDir: string, snapshot: ModelCatalogSnapshot) {
  const dir = catalogDirectory(dataDir);
  mkdirSync(dir, { recursive: true });
  writeJsonAtomic(join(dir, 'harnesses.json'), snapshot);
  for (const entry of snapshot.harnesses) {
    writeJsonAtomic(join(dir, `${entry.id}.json`), entry);
  }
}

function detectHomeDirs(baseHome: string, relDirs: readonly string[]): string[] {
  const found: string[] = [];
  for (const rel of relDirs) {
    const full = join(baseHome, rel);
    if (existsSync(full)) found.push(`~/${rel.replace(/\\/g, '/')}`);
  }
  return found;
}

export class ModelCatalog implements ModelCatalogProvider {
  private current: ModelCatalogSnapshot;
  private inflight: Promise<ModelCatalogSnapshot> | null = null;
  private readonly discover: () => HarnessEntry[];
  private readonly probe?: typeof probeHarness;
  private readonly discoverCursor: () => { command: string; args: string[] } | undefined;
  private readonly runCommand?: NonNullable<CatalogDeps['runCommand']>;
  private readonly homeDir: () => string;
  private readonly now: () => number;

  constructor(private readonly dataDir: string, deps: CatalogDeps = {}) {
    this.discover = deps.discover ?? discoverHarnesses;
    this.probe = deps.probe;
    this.discoverCursor = deps.discoverCursor ?? discoverCursorCli;
    this.runCommand = deps.runCommand;
    this.homeDir = deps.homeDir ?? homedir;
    this.now = deps.now ?? (() => Date.now());
    this.current = readPersistedCatalog(dataDir) ?? {
      version: 1,
      catalogDir: catalogDirectory(dataDir),
      updatedAt: new Date(this.now()).toISOString(),
      harnesses: PRESET_TOOL_PROFILES.map(profile => ({
        id: profile.id,
        name: profile.name,
        installed: false,
        version: null,
        authStatus: 'UNKNOWN',
        discoverySource: 'unavailable',
        automationSupported: profile.automationSupported,
        detectedPaths: [],
        models: [],
        updatedAt: new Date(this.now()).toISOString(),
      })),
    };
  }

  snapshot(): ModelCatalogSnapshot {
    return this.current;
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
    const discovered = new Map(this.discover().map(entry => [entry.id as CatalogHarnessId, entry]));
    const ts = new Date(this.now()).toISOString();
    const runCmd = this.runCommand ?? defaultRunCommand;

    const entries = await Promise.all(PRESET_TOOL_PROFILES.map(async (profile): Promise<HarnessCatalogEntry> => {
      const id = profile.id;
      const detectedPaths = detectHomeDirs(baseHome, profile.homeDirs);
      const cliEntry = discovered.get(id);
      const previous = this.current.harnesses.find(item => item.id === id) ?? readPersistedHarness(this.dataDir, id);

      if (id === 'cursor') {
        const cursorCli = detectedPaths.length > 0 ? undefined : this.discoverCursor();
        const installed = detectedPaths.length > 0 || Boolean(cursorCli);
        if (!installed) {
          return {
            id, name: profile.name, installed: false, version: null, authStatus: 'UNKNOWN',
            discoverySource: 'unavailable', automationSupported: false, detectedPaths: [], models: [], updatedAt: ts,
          };
        }
        let version: string | null = previous?.version ?? null;
        if (this.runCommand && cursorCli) {
          try {
            const v = await this.runCommand(cursorCli.command, [...cursorCli.args, '--version'], harnessEnvironment(), 3000);
            version = v.stdout.trim().split(/\r?\n/)[0]?.trim() || null;
          } catch {}
        }
        return {
          id,
          name: profile.name,
          installed: true,
          version,
          authStatus: 'READY',
          discoverySource: detectedPaths.length > 0 ? 'home-dir' : 'known-defaults',
          automationSupported: false,
          detectedPaths,
          models: profile.defaultModels.map(([mId, mLabel]) => classifyModel(mId, mLabel)),
          updatedAt: ts,
        };
      }

      const installed = Boolean(cliEntry || detectedPaths.length > 0);
      if (!installed) {
        return {
          id, name: profile.name, installed: false, version: null, authStatus: 'UNKNOWN',
          discoverySource: 'unavailable', automationSupported: profile.automationSupported, detectedPaths: [], models: [], updatedAt: ts,
        };
      }

      // Fast path: never spawn blocking version probes on every rescan unless an explicit probe dep was injected.
      let version: string | null = previous?.version ?? null;
      if (this.probe && cliEntry) {
        const probed = await this.probe(cliEntry).catch(() => ({ id, available: false as const, version: undefined }));
        if (probed.available && probed.version) version = probed.version;
      }

      if (id === 'codex') {
        const cachePath = join(baseHome, '.codex', 'models_cache.json');
        const models = existsSync(cachePath) ? parseCodexModelsCache(readFileSync(cachePath, 'utf8')) : [];
        return {
          id,
          name: profile.name,
          installed: true,
          version,
          authStatus: models.length > 0 || detectedPaths.length > 0 ? 'READY' : 'UNKNOWN',
          discoverySource: models.length > 0 ? 'cache' : 'home-dir',
          automationSupported: true,
          detectedPaths,
          models: models.length > 0 ? models : profile.defaultModels.map(([mId, mLabel]) => classifyModel(mId, mLabel)),
          updatedAt: ts,
        };
      }

      if (id === 'agy') {
        // Reuse locally cached model list instantaneously; only invoke CLI if no cached models exist or an explicit runCommand dep is injected.
        if (!this.runCommand && previous && previous.models.length > 0) {
          return {
            id,
            name: profile.name,
            installed: true,
            version,
            authStatus: previous.authStatus === 'LOGIN_REQUIRED' ? 'LOGIN_REQUIRED' : 'READY',
            discoverySource: 'cache',
            automationSupported: true,
            detectedPaths,
            models: previous.models,
            updatedAt: ts,
          };
        }
        if (cliEntry) {
          try {
            const out = await runCmd(cliEntry.command, [...cliEntry.args, 'models'], harnessEnvironment(cliEntry.env), 4000);
            const parsed = parseAgyModelsOutput(`${out.stdout}\n${out.stderr}`);
            if (parsed.models.length > 0 || parsed.authStatus === 'LOGIN_REQUIRED') {
              return {
                id,
                name: profile.name,
                installed: true,
                version,
                authStatus: parsed.authStatus,
                discoverySource: parsed.models.length > 0 ? 'cli' : 'unavailable',
                automationSupported: true,
                detectedPaths,
                models: parsed.models,
                updatedAt: ts,
              };
            }
          } catch {}
        }
        return {
          id,
          name: profile.name,
          installed: true,
          version,
          authStatus: detectedPaths.length > 0 ? 'READY' : 'UNKNOWN',
          discoverySource: detectedPaths.length > 0 ? 'home-dir' : 'known-defaults',
          automationSupported: true,
          detectedPaths,
          models: profile.defaultModels.map(([mId, mLabel]) => classifyModel(mId, mLabel)),
          updatedAt: ts,
        };
      }

      return {
        id,
        name: profile.name,
        installed: true,
        version,
        authStatus: detectedPaths.length > 0 || Boolean(cliEntry) ? 'READY' : 'UNKNOWN',
        discoverySource: detectedPaths.length > 0 ? 'home-dir' : 'known-defaults',
        automationSupported: profile.automationSupported,
        detectedPaths,
        models: profile.defaultModels.map(([mId, mLabel]) => classifyModel(mId, mLabel)),
        updatedAt: ts,
      };
    }));

    return {
      version: 1,
      catalogDir: catalogDirectory(this.dataDir),
      updatedAt: ts,
      harnesses: entries,
    };
  }
}
