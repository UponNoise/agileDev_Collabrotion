import { execFileSync } from 'node:child_process';
import { appendFileSync, copyFileSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve, win32 } from 'node:path';
import { DomainError, type CheckProfile, type Issue, type Workspace } from './contracts.js';
import { cleanGitEnv } from './snapshots.js';
import { canonical, hash, type Store } from './store.js';

export const BUILTIN_RUNNER_PREFIX = 'builtin-node-';

export function builtinRunner(workspaceId: string): CheckProfile {
  const command = realpathSync(process.execPath);
  const args = ['{check}'];
  const timeoutMs = 300000;
  return {
    id: BUILTIN_RUNNER_PREFIX + workspaceId, workspaceId, name: 'node {check}', command, args, timeoutMs,
    state: 'APPROVED', builtin: true, version: 1, hash: hash(canonical({ command, args, timeoutMs, builtin: true })),
  };
}

export function getCheckProfile(store: Store, id: string): CheckProfile {
  if (!id.startsWith(BUILTIN_RUNNER_PREFIX)) return store.get<CheckProfile>('check_profile', id);
  const workspaceId = id.slice(BUILTIN_RUNNER_PREFIX.length);
  store.get<Workspace>('workspace', workspaceId);
  return builtinRunner(workspaceId);
}

export function listCheckProfiles(store: Store, workspaceId: string): CheckProfile[] {
  return [builtinRunner(workspaceId), ...store.list<CheckProfile>('check_profile', workspaceId)];
}

export function profileApproved(profile: CheckProfile) { return (profile.state ?? 'APPROVED') === 'APPROVED'; }
export function usesCheckEntry(profile: CheckProfile) { return profile.args.some(arg => arg.includes('{check}')); }

const maxFileBytes = 2 * 1024 * 1024;
const criteriaFile = 'criteria.md';
const pathKey = (name: string) => process.platform === 'win32' ? name.toLowerCase() : name;
const isCriteria = (name: string) => pathKey(name) === criteriaFile;
const pathInvalid = () => new DomainError('ACCEPTANCE_PATH_INVALID', 'Acceptance paths must be real folders and files inside the workspace', 409);
const entryInvalid = () => new DomainError('CHECK_ENTRY_INVALID', 'Name a file inside your acceptance folder', 400);

function acceptancePath(key: string) {
  if (!/^[A-Za-z0-9]+-\d+$/.test(key)) throw new DomainError('ACCEPTANCE_PATH_INVALID', 'Acceptance folders are named by issue key', 409);
  return `.agiledev/acceptance/${key}`;
}

function acceptanceStat(path: string) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat && (stat.isSymbolicLink() || !(stat.isFile() || stat.isDirectory()))) throw pathInvalid();
  return stat;
}

function acceptanceFolder(root: string, key: string, create = false) {
  let path = root;
  for (const part of acceptancePath(key).split('/')) {
    path = join(path, part);
    const stat = acceptanceStat(path);
    if (stat && !stat.isDirectory()) throw pathInvalid();
    if (!stat) {
      if (!create) return null;
      mkdirSync(path);
    }
  }
  return path;
}

function validateLimits(files: { bytes: number }[]) {
  if (files.length > 200 || files.some(file => file.bytes > maxFileBytes) || files.reduce((total, file) => total + file.bytes, 0) > 20 * 1024 * 1024) {
    throw new DomainError('ACCEPTANCE_LIMIT', 'An acceptance folder holds at most 200 files, 2 MiB each and 20 MiB in total', 409);
  }
}

function acceptanceTree(folder: string | null) {
  const files: { name: string; bytes: number }[] = [];
  const directories: string[] = [];
  const walk = (prefix: string) => {
    for (const entry of readdirSync(join(folder!, prefix))) {
      const name = prefix ? `${prefix}/${entry}` : entry;
      const stat = acceptanceStat(join(folder!, name));
      if (!stat) throw pathInvalid();
      if (stat.isDirectory()) {
        directories.push(name);
        walk(name);
      } else files.push({ name, bytes: stat.size });
    }
  };
  if (folder) walk('');
  validateLimits(files);
  return { files, directories };
}

function acceptanceGit(root: string, args: string[]) {
  return execFileSync('git', args, {
    cwd: root, env: cleanGitEnv(), windowsHide: true, timeout: 10000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
  });
}

function requireUntrackedAcceptance(root: string) {
  try {
    if (!acceptanceGit(root, ['ls-files', '-z', '--', '.agiledev/acceptance'])) return;
  } catch {
    throw new DomainError('ACCEPTANCE_IGNORE_FAILED', 'Git could not be told to ignore the acceptance folder', 409);
  }
  throw new DomainError('ACCEPTANCE_IGNORE_FAILED', 'Git could not be told to ignore the acceptance folder', 409);
}

function ignoreAcceptance(root: string) {
  const git = (args: string[]) => acceptanceGit(root, args);
  const checkIgnore = () => git(['check-ignore', '-q', '--no-index', '--', '.agiledev/acceptance/']);
  try {
    const prefix = git(['rev-parse', '--show-prefix']).trim();
    try { checkIgnore(); return; }
    catch (error) { if ((error as { status?: number }).status !== 1) throw error; }
    const exclude = resolve(root, git(['rev-parse', '--git-path', 'info/exclude']).trim());
    mkdirSync(dirname(exclude), { recursive: true });
    let current = '';
    try { current = readFileSync(exclude, 'utf8'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    appendFileSync(exclude, `${current && !current.endsWith('\n') ? '\n' : ''}/${prefix}.agiledev/\n`, 'utf8');
    checkIgnore();
  } catch {
    throw new DomainError('ACCEPTANCE_IGNORE_FAILED', 'Git could not be told to ignore the acceptance folder', 409);
  }
}

export function prepareAcceptance(_store: Store, workspace: Workspace, issue: Issue, designId: string | null) {
  const root = realpathSync(workspace.root);
  const folder = acceptanceFolder(root, issue.key, true)!;
  const { files, directories } = acceptanceTree(folder);
  if (directories.some(isCriteria)) throw pathInvalid();
  const oneLine = (value: string) => value.replace(/[\r\n]+/g, ' ');
  const content = [
    `# ${issue.key} ${oneLine(issue.title)}`, '', `Design: ${designId ?? 'none'}`, `Scope revision: ${issue.scopeRevision}`, '',
    'This file is written by AgileDev. Edits are replaced.', '', '## Criteria', '', ...issue.criteria.map(criterion => `- ${oneLine(criterion)}`), '',
  ].join('\n');
  validateLimits([...files.filter(file => !isCriteria(file.name)), { bytes: Buffer.byteLength(content) }]);
  if (workspace.commonDir !== null) {
    requireUntrackedAcceptance(root);
    ignoreAcceptance(root);
  }
  writeFileSync(join(folder, criteriaFile), content, 'utf8');
}

export function acceptanceFiles(root: string, key: string) {
  const prefix = acceptancePath(key);
  const folder = acceptanceFolder(root, key);
  return acceptanceTree(folder).files.map(({ name, bytes }) => ({ path: `${prefix}/${name}`, hash: hash(readFileSync(join(folder!, name))), bytes }))
    .sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
}

export function resolveCheckEntry(root: string, key: string, check: string) {
  const prefix = acceptancePath(key);
  const normalized = check.replaceAll('\\', '/');
  const parts = normalized.split('/');
  if (win32.isAbsolute(normalized) || /^[a-z]:/i.test(normalized) || parts.some(part => !part || part === '.' || part === '..' || (process.platform === 'win32' && /[:. ]$|:/.test(part)))) throw entryInvalid();
  try {
    let path = acceptanceFolder(root, key);
    if (!path) throw entryInvalid();
    for (const [index, part] of parts.entries()) {
      path = join(path, part);
      const stat = acceptanceStat(path);
      const valid = index === parts.length - 1 ? stat?.isFile() && stat.size <= maxFileBytes : stat?.isDirectory();
      if (!valid) throw entryInvalid();
    }
  } catch { throw entryInvalid(); }
  return `${prefix}/${normalized}`;
}

export function checkEntryArgs(profile: CheckProfile, key: string, check: string) {
  const path = `${acceptancePath(key)}/${check.replaceAll('\\', '/')}`;
  return profile.args.map(arg => arg.replaceAll('{check}', () => path));
}

export function copyAcceptanceIn(store: Store, workspace: Workspace, issue: Issue, qaRoot: string) {
  prepareAcceptance(store, workspace, issue, issue.candidate?.designId ?? null);
  const root = realpathSync(workspace.root);
  const files = acceptanceFiles(root, issue.key);
  acceptanceTree(acceptanceFolder(qaRoot, issue.key, true));
  for (const { path } of files) {
    const target = join(qaRoot, path);
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(join(root, path), target);
  }
  return files.length;
}

export function copyAcceptanceBack(_store: Store, workspace: Workspace, issue: Issue, qaRoot: string) {
  const prefix = acceptancePath(issue.key);
  const incoming = acceptanceFiles(qaRoot, issue.key).map(file => ({ ...file, name: file.path.slice(prefix.length + 1) }))
    .filter(file => !isCriteria(file.name.split('/')[0]!));
  const root = realpathSync(workspace.root);
  const folder = acceptanceFolder(root, issue.key, true)!;
  const { files, directories } = acceptanceTree(folder);
  if (directories.some(isCriteria)) throw pathInvalid();
  validateLimits([...incoming, ...files.filter(file => isCriteria(file.name))]);
  if (workspace.commonDir !== null) requireUntrackedAcceptance(root);
  const keep = new Set(incoming.map(file => pathKey(file.name)));
  const obsolete = files.filter(file => !isCriteria(file.name) && !keep.has(pathKey(file.name)));
  const replaced = obsolete.filter(file => incoming.some(next => pathKey(next.name).startsWith(`${pathKey(file.name)}/`) || pathKey(file.name).startsWith(`${pathKey(next.name)}/`)));
  const replacedNames = new Set(replaced.map(file => file.name));
  for (const { name } of replaced) unlinkSync(join(folder, name));
  const replacedDirectories = directories.filter(dir => keep.has(pathKey(dir)) || dir.split('/').some((_, i, parts) => keep.has(pathKey(parts.slice(0, i + 1).join('/')))));
  const removedDirectories = new Set(replacedDirectories);
  for (const dir of replacedDirectories.reverse()) rmdirSync(join(folder, dir));
  for (const { path, name } of incoming) {
    const target = join(folder, name);
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(join(qaRoot, path), target);
  }
  for (const { name } of obsolete) if (!replacedNames.has(name)) unlinkSync(join(folder, name));
  for (const dir of directories.reverse()) {
    const path = join(folder, dir);
    if (!removedDirectories.has(dir) && !readdirSync(path).length) rmdirSync(path);
  }
  return incoming.length;
}
