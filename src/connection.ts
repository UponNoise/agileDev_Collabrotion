import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmdirSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DomainError, type Harness } from './contracts.js';

export const tokenPlaceholder = '<token written by agiledev connect>';
export interface McpEntry { command: string; args: string[]; env: Record<string, string> }

export function serviceRoot(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), '..');
}

export function currentServicePath(dataDir: string): string {
  return join(resolve(dataDir), 'current-service');
}

export function linkCurrentService(dataDir: string, root = serviceRoot()): 'LINKED' | 'CURRENT' | 'BLOCKED' {
  const target = realpathSync.native(root);
  const link = currentServicePath(dataDir);
  const stat = lstatSync(link, { throwIfNoEntry: false });
  if (stat) {
    if (!stat.isSymbolicLink()) return 'BLOCKED';
    let existing: string | undefined;
    try { existing = realpathSync.native(link); } catch { }
    if (existing === target) return 'CURRENT';
    try { unlinkSync(link); }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'EPERM' && code !== 'EISDIR') throw error;
      rmdirSync(link);
    }
  }
  symlinkSync(target, link, 'junction');
  return 'LINKED';
}

export function mcpEntry(dataDir: string, token: string, endpoint?: string, execPath = process.execPath): McpEntry {
  const link = currentServicePath(dataDir);
  const script = join(link, 'dist', 'cli.js');
  if (!existsSync(script)) {
    throw new DomainError('CURRENT_SERVICE_UNAVAILABLE', 'Start the AgileDev service once with this data directory, then try again', 409);
  }
  const runtime = join(link, 'runtime', 'node.exe');
  return {
    command: existsSync(runtime) ? runtime : execPath,
    args: [script, 'mcp'],
    env: endpoint === undefined
      ? { AGILEDEV_DATA_DIR: resolve(dataDir), AGILEDEV_TOKEN: token }
      : { AGILEDEV_ENDPOINT: endpoint, AGILEDEV_TOKEN: token },
  };
}

export function formatEntry(harness: Harness, entry: McpEntry): string {
  const { command, args, env } = entry;
  switch (harness) {
    case 'codex':
      return [
        '[mcp_servers.agiledev]',
        `command = ${JSON.stringify(command)}`,
        `args = ${JSON.stringify(args)}`,
        '',
        '[mcp_servers.agiledev.env]',
        ...Object.entries(env).map(([key, value]) => `${key} = ${JSON.stringify(value)}`),
      ].join('\n');
    case 'claude-code':
      return JSON.stringify({ mcpServers: { agiledev: { type: 'stdio', command, args, env } } }, null, 2);
    case 'agy':
      return JSON.stringify({ mcpServers: { agiledev: { command, args, env } } }, null, 2);
    case 'dsh':
      return [
        '# agiledev:begin (written by agiledev connect; replaced on the next connect)',
        '- insert:',
        '    - id: agiledev-mcp',
        "      name: '@deepseek-ai/dsh-mcp-client'",
        '      config:',
        '        serverName: agiledev',
        '        transport: stdio',
        `        command: ${JSON.stringify(command)}`,
        `        args: ${JSON.stringify(args)}`,
        '        env:',
        ...Object.entries(env).map(([key, value]) => `          ${key}: ${JSON.stringify(value)}`),
        '# agiledev:end',
      ].join('\n');
  }
}

export interface WriteOptions {
  home: string;
  env: Record<string, string | undefined>;
  run(harness: 'codex' | 'claude-code', args: string[]): Promise<number>;
}

function plainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function writeConfig(file: string, text: string) {
  const temporary = `${file}.agiledev.tmp`;
  writeFileSync(temporary, text);
  renameSync(temporary, file);
}

export async function writeEntry(harness: Harness, entry: McpEntry, options: WriteOptions): Promise<{ target: string; replaced: boolean }> {
  const { command, args, env } = entry;
  const { home, run } = options;
  switch (harness) {
    case 'codex': {
      const replaced = (await run('codex', ['mcp', 'get', 'agiledev'])) === 0;
      if (replaced && await run('codex', ['mcp', 'remove', 'agiledev']) !== 0) {
        throw new DomainError('ENTRY_WRITE_FAILED', 'Codex: codex mcp remove agiledev failed', 409);
      }
      const envArgs = Object.entries(env).flatMap(([key, value]) => ['--env', `${key}=${value}`]);
      if (await run('codex', ['mcp', 'add', 'agiledev', ...envArgs, '--', command, ...args]) !== 0) {
        throw new DomainError('ENTRY_WRITE_FAILED', 'Codex: codex mcp add agiledev failed', 409);
      }
      return { target: join(options.env.CODEX_HOME ?? join(home, '.codex'), 'config.toml'), replaced };
    }
    case 'claude-code': {
      const replaced = (await run('claude-code', ['mcp', 'remove', '--scope', 'user', 'agiledev'])) === 0;
      const config = JSON.stringify({ type: 'stdio', command, args, env });
      if (await run('claude-code', ['mcp', 'add-json', '--scope', 'user', 'agiledev', config]) !== 0) {
        throw new DomainError('ENTRY_WRITE_FAILED', 'Claude Code: claude mcp add-json --scope user agiledev failed', 409);
      }
      return { target: join(options.env.CLAUDE_CONFIG_DIR ?? home, '.claude.json'), replaced };
    }
    case 'agy': {
      const gemini = join(home, '.gemini');
      const target = join(gemini, 'config', 'mcp_config.json');
      if (!existsSync(gemini)) throw new DomainError('HARNESS_MISSING', `Antigravity: ${gemini} does not exist`, 409);
      const directory = dirname(target);
      if (!existsSync(directory)) mkdirSync(directory);
      const oldText = existsSync(target) ? readFileSync(target, 'utf8') : '{}';
      const invalid = () => new DomainError('AGY_CONFIG_INVALID', `Antigravity: ${target} is not a valid MCP configuration`, 409);
      let config: unknown;
      try { config = JSON.parse(oldText.replace(/^\uFEFF/, '')); } catch { throw invalid(); }
      if (!plainObject(config) || (config.mcpServers !== undefined && !plainObject(config.mcpServers))) throw invalid();
      const replaced = Object.hasOwn(config.mcpServers ?? {}, 'agiledev');
      config.mcpServers = { ...config.mcpServers, agiledev: { command, args, env } };
      const text = `${JSON.stringify(config, null, 2)}\n`;
      writeConfig(target, oldText.includes('\r\n') ? text.replaceAll('\n', '\r\n') : text);
      return { target, replaced };
    }
    case 'dsh': {
      const directory = join(home, '.dsh', 'profiles', 'desktop');
      const target = join(directory, 'cordis.patch.yml');
      if (!existsSync(directory)) throw new DomainError('HARNESS_MISSING', `DSH: ${directory} does not exist`, 409);
      const text = existsSync(target) ? readFileSync(target, 'utf8') : '';
      const lineEnding = text.includes('\r\n') ? '\r\n' : '\n';
      const lines = text.split('\n');
      const begin = lines.findIndex(line => line.startsWith('# agiledev:begin'));
      const end = lines.findIndex((line, index) => index > begin && line.trimEnd() === '# agiledev:end');
      const replaced = begin !== -1;
      const unmanaged = /\bagiledev-mcp\b|serverName:\s*['"]?agiledev['"]?\s*$/;
      if ((replaced && end === -1) || lines.some((line, index) => (!replaced || index < begin || index > end) && unmanaged.test(line))) {
        throw new DomainError('DSH_ENTRY_UNMANAGED', `DSH: ${target} contains an unmanaged agiledev entry or an unfinished marked block`, 409);
      }
      const block = formatEntry('dsh', entry).replaceAll('\n', lineEnding);
      if (replaced) {
        const lastLineEnding = lines[end]!.endsWith('\r') ? '\r' : '';
        lines.splice(begin, end - begin + 1, block + lastLineEnding);
        writeConfig(target, lines.join('\n'));
      } else {
        const separator = text && !text.endsWith('\n') ? lineEnding : '';
        writeConfig(target, text + separator + block + lineEnding);
      }
      return { target, replaced };
    }
  }
}
