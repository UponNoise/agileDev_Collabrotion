import { readFileSync, realpathSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { homedir } from 'node:os';
import { parseArgs } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { joinInput } from './join.js';
import { LocalClient, postPublic } from './client.js';
import { connectMcp, connectSharedMcp } from './mcp.js';
import { discoverHarnesses, isolateDshCredential, probeHarness } from './harness.js';
import { harnessDiagnostics } from './diagnostics.js';
import { probeHosts } from './probe.js';
import { resetStoppedOwner, serve } from './daemon.js';
import { dataDirectory, ensureService, requireService, ServiceError, stopService } from './service-launcher.js';
import { verifyExecution,verifyGit } from './verify-execution.js';
import { verifyConsult, verifyConsultExchange } from './verify-consult.js';
import { verifyAgy } from './verify-agy.js';
import { consultLauncherIdentity, readConsultVerification } from './consult-verification.js';
import { DomainError, harnesses, verifiedRoles, type Harness, type VerifiedRole } from './contracts.js';
import { formatEntry, mcpEntry, writeEntry } from './connection.js';
import { HarnessVerifications } from './harness-verification.js';
import { runVerifyQa, verifyHarness } from './verify-harness.js';
import { ModelCatalog } from './model-catalog.js';

export { runVerifyQa } from './verify-harness.js';

export function verifyHarnessArguments(args: string[], env = process.env) {
  if (args.length === 1 && args[0] === 'status') return { kind: 'status' } as const;
  const usage = 'Usage: verify-harness <codex|claude-code|dsh|agy> <worker|qa|consult|lead|pm> [--record] [--worker <harness> (qa only)] or verify-harness status; verification starts real model runs.';
  const [harness, role, ...flags] = args as [Harness, VerifiedRole, ...string[]];
  if (!harnesses.includes(harness) || !verifiedRoles.includes(role)) throw new Error(usage);
  let record = false;
  let workerHarness: Harness | undefined;
  for (let index = 0; index < flags.length; index++) {
    const flag = flags[index];
    if (flag === '--record' && !record) record = true;
    else if (flag === '--worker' && role === 'qa' && !workerHarness && harnesses.includes(flags[index + 1] as Harness)) {
      workerHarness = flags[++index] as Harness;
    } else throw new Error(usage);
  }
  if (env.AGILEDEV_TOKEN !== undefined || env.AGILEDEV_ENDPOINT !== undefined) {
    throw new Error('Run harness verification locally outside an agent connection.');
  }
  return { kind: 'verify', harness, role, record, workerHarness } as const;
}

export async function doctorReport(dataDir: string, discover = discoverHarnesses, runProbe = probeHarness, diagnostics = harnessDiagnostics) {
  const entries = discover();
  const probes = new Map(entries.map(entry => [entry.id, runProbe(entry)]));
  const verification = new HarnessVerifications(dataDir, () => entries, entry => probes.get(entry.id)!);
  await verification.refresh();
  const pairs = verification.matrix();
  const status = await Promise.all(entries.map(async entry => {
    const probe = await probes.get(entry.id)!;
    const record = readConsultVerification(dataDir, entry.id);
    return {
      ...probe,
      freshConsultVerified: !!record && probe.available && record.version === probe.version && record.launcher === consultLauncherIdentity(entry),
      diagnostics: probe.available ? await diagnostics(entry, { version: probe.version, dataDir }) : [],
    };
  }));
  return { harnesses: status, missing: harnesses.filter(id => !probes.has(id)), pairs };
}

const dataDir = dataDirectory();
const service = () => ensureService({ dataDir, node: process.execPath, script: resolve(dirname(fileURLToPath(import.meta.url)), '../dist/cli.js') });
const agentCredentialRequired = 'Set AGILEDEV_TOKEN to an enrolled agent credential. The command line has no owner identity; owner decisions are made in the desktop app. 请把 AGILEDEV_TOKEN 设为已登记的智能体凭据。命令行没有所有者身份，所有者的决定要在桌面应用里做。';
async function commandClient() {
  const endpoint = process.env.AGILEDEV_ENDPOINT ?? (await requireService(dataDir)).endpoint;
  const token = process.env.AGILEDEV_TOKEN;
  if (!token) throw new ServiceError('AGENT_CREDENTIAL_REQUIRED', agentCredentialRequired);
  return new LocalClient(endpoint, token);
}
async function requestJoin(endpoint: string, input: ReturnType<typeof joinInput.parse>) {
  const pending = await postPublic(endpoint, '/api/join', input);
  console.error(`${pending.requestId.slice(0, 8)} expires ${pending.expiresAt}; waiting for the owner in the desktop app`);
  const proof = { requestId: pending.requestId, secret: pending.secret };
  let result = pending;
  while (result.state === 'PENDING') {
    await delay(result.pollAfterMs);
    result = await postPublic(endpoint, '/api/join/poll', proof);
  }
  if (result.state !== 'APPROVED') {
    const message = { REFUSED: 'The owner refused the request.', EXPIRED: 'The request expired; apply again.', CLAIMED: 'The credential was already claimed.' }[result.state as string];
    throw new ServiceError(`JOIN_REQUEST_${result.state}`, message ?? 'Join request did not grant access.');
  }
  return result;
}

async function retireJoin(endpoint: string, token: string) {
  try { await new LocalClient(endpoint, token).request('/api/join/retire', {}); }
  catch (error) { console.error(error instanceof DomainError ? error.code : 'SERVICE_UNAVAILABLE'); }
}

async function joinSession(args: string[]) {
  const separator = args.indexOf('--');
  const usage = 'Usage: join --name <text> --role <lead|pm|worker|qa> --harness <codex|claude-code|dsh|agy|other> [--workspace <id>] -- <command> [args...]';
  if (separator < 0 || !args[separator + 1]) throw new ServiceError('INVALID_INPUT', usage);
  let values;
  try { ({ values } = parseArgs({ args: args.slice(0, separator), options: {
    name: { type: 'string' }, role: { type: 'string' }, harness: { type: 'string' }, workspace: { type: 'string' },
  } })); }
  catch { throw new ServiceError('INVALID_INPUT', usage); }
  const parsed = joinInput.safeParse({ name: values.name, role: values.role, harness: values.harness, workspaceId: values.workspace });
  if (!parsed.success) throw new ServiceError('INVALID_INPUT', usage);
  const endpoint = process.env.AGILEDEV_ENDPOINT ?? (await requireService(dataDir)).endpoint;
  const result = await requestJoin(endpoint, parsed.data);
  console.error(JSON.stringify(result.firstSteps));
  const [childCommand, ...childArgs] = args.slice(separator + 1);
  const ignoreInterrupt = () => {};
  process.on('SIGINT', ignoreInterrupt);
  let exitCode = 1;
  try {
    exitCode = await new Promise<number>(resolveExit => {
      const child = spawn(childCommand!, childArgs, { stdio: 'inherit', env: { ...process.env, AGILEDEV_ENDPOINT: endpoint, AGILEDEV_TOKEN: result.token } });
      child.once('error', () => {
        console.error('JOIN_COMMAND_FAILED: The command could not be started.');
        resolveExit(1);
      });
      child.once('exit', (code, signal) => resolveExit(code ?? (signal === 'SIGINT' ? 130 : 1)));
    });
  } catch {
    console.error('JOIN_COMMAND_FAILED: The command could not be started.');
  } finally {
    await retireJoin(endpoint, result.token);
    process.off('SIGINT', ignoreInterrupt);
  }
  process.exitCode = exitCode;
}

async function connect(args: string[]) {
  if (process.env.AGILEDEV_TOKEN !== undefined || process.env.AGILEDEV_ENDPOINT !== undefined) {
    throw new Error('Run agiledev connect locally outside an agent connection.');
  }
  const harness = args[0] as Harness;
  if (!harnesses.includes(harness) || args.length !== 1)
    throw new ServiceError('INVALID_INPUT', 'Usage: connect <codex|claude-code|dsh|agy>. Enroll identities separately in Settings.');
  const names = { codex: 'Codex', 'claude-code': 'Claude Code', dsh: 'DSH', agy: 'Antigravity' };
  const native = harness === 'codex' || harness === 'claude-code'
    ? discoverHarnesses().find(candidate => candidate.id === harness)
    : undefined;
  if ((harness === 'codex' || harness === 'claude-code') && !native) {
    throw new DomainError('HARNESS_MISSING', `${names[harness]} was not found`, 409);
  }
  const written = await writeEntry(harness, mcpEntry(dataDir), {
    home: homedir(),
    env: process.env,
    run: async (_harness, cliArgs) => {
      if (!native) return 1;
      return new Promise<number>(resolveExit => {
        const child = spawn(native.command, [...native.args, ...cliArgs], {
          env: { ...process.env, ...native.env }, windowsHide: true, stdio: 'ignore', timeout: 30_000, killSignal: 'SIGKILL',
        });
        child.once('error', () => resolveExit(1));
        child.once('exit', code => resolveExit(code ?? 1));
      }).catch(() => 1);
    },
  });
  console.log(JSON.stringify({ harness, ...written, mode: 'shared' }, null, 2));
}

async function main() {
  const [command = 'help', ...args] = process.argv.slice(2);
  if (command !== 'service-start' && command !== 'ui') isolateDshCredential(command === 'serve' || command.startsWith('verify-'));
  if (command === 'ui') {
    const config = await service();
    if (!config.ownerToken) throw new ServiceError('OWNER_CREDENTIAL_PROTECTED', 'The desktop app holds the owner credential. Open the app, then Settings, General, "Open in a browser". 所有者凭据由桌面应用保管。请打开应用，到“设置 → 通用 → 在浏览器中打开”。');
    const pairing = await new LocalClient(config.endpoint,config.ownerToken).request('/api/ui/pairing',{});
    console.log(JSON.stringify({ url: config.endpoint,code: pairing.code,expiresAt: new Date(pairing.expiresAt).toISOString(),instruction: 'Open the local URL and enter this one-use code. Keep it private; do not add it to the URL.' },null,2)); return;
  }
  if (command === 'join') { await joinSession(args); return; }
  if (command === 'connect') { await connect(args); return; }
  if (command === 'owner-reset') {
    resetStoppedOwner(dataDir);
    console.log(JSON.stringify({ reset: true }));
    return;
  }
  if (command === 'verify-git') { console.log(JSON.stringify(await verifyGit(args[0] ?? process.cwd()),null,2)); return; }
  if (command === 'verify-harness') {
    const input = verifyHarnessArguments(args);
    if (input.kind === 'status') {
      const verification = new HarnessVerifications(dataDir);
      await verification.refresh();
      console.log(JSON.stringify(verification.matrix(), null, 2));
      return;
    }
    const bridgeScript = resolve(dirname(fileURLToPath(import.meta.url)), '../dist/cli.js');
    const result = await verifyHarness(input.harness, input.role, bridgeScript, { dataDir, record: input.record, workerHarness: input.workerHarness });
    console.log(JSON.stringify(result, null, 2));
    if (result.status !== 'PASS') process.exitCode = 1;
    return;
  }
  if (command === 'verify-agy') {
    if (args.length > 1 || (args.length === 1 && args[0] !== '--record')) {
      throw new Error('Usage: verify-agy [--record]; starts up to three real Antigravity runs in disposable directories.');
    }
    if (process.env.AGILEDEV_TOKEN || process.env.AGILEDEV_ENDPOINT) {
      throw new Error('Run Antigravity verification locally outside an agent connection.');
    }
    const result = await verifyAgy(resolve(dirname(fileURLToPath(import.meta.url)), '../dist/cli.js'), {
      recordDirectory: args[0] === '--record' ? dataDir : undefined,
    });
    console.log(JSON.stringify(result, null, 2));
    if (result.status !== 'AGY_VERIFIED') process.exitCode = 1;
    return;
  }
  if (command === 'verify-consult') {
    if (args[0] === 'agy') throw new Error('Use verify-agy for Antigravity');
    if (!(harnesses as readonly string[]).includes(args[0] ?? '') || args.length > 2 || (args.length === 2 && args[1] !== '--record')) {
      throw new Error('Usage: verify-consult <codex|claude-code|dsh> [--record]; starts one real model run in a disposable workspace.');
    }
    const record = args[1] === '--record';
    if (record && (process.env.AGILEDEV_TOKEN || process.env.AGILEDEV_ENDPOINT)) {
      throw new Error('Recording consult verification requires a local command outside an agent connection.');
    }
    const result = await verifyConsult(args[0] as Harness, resolve(dirname(fileURLToPath(import.meta.url)), '../dist/cli.js'), {
      recordDirectory: record ? dataDir : undefined
    });
    console.log(JSON.stringify(result, null, 2));
    if (result.status !== 'NATIVE_TARGET_VERIFIED') process.exitCode = 1;
    return;
  }
  if (command === 'verify-consult-exchange') {
    const [source, target] = args;
    if (source === 'agy' || target === 'agy') throw new Error('Use verify-agy for Antigravity');
    if (args.length !== 2 || !harnesses.includes(source as Harness) || !harnesses.includes(target as Harness) || source === target) {
      throw new Error('Usage: verify-consult-exchange <source harness> <different target harness>; starts up to two real model runs in a disposable workspace.');
    }
    if (process.env.AGILEDEV_TOKEN || process.env.AGILEDEV_ENDPOINT) {
      throw new Error('Run consult exchange verification locally outside an agent connection.');
    }
    const result = await verifyConsultExchange(source as Harness, target as Harness, resolve(dirname(fileURLToPath(import.meta.url)), '../dist/cli.js'));
    console.log(JSON.stringify(result, null, 2));
    if (result.status !== 'NATIVE_EXCHANGE_VERIFIED') process.exitCode = 1;
    return;
  }
  if (command === 'verify-execution') {
    if (args[0] === 'agy') throw new Error('Use verify-agy for Antigravity');
    if (!['codex', 'claude-code', 'dsh'].includes(args[0] ?? '')) throw new Error('Choose codex, claude-code, or dsh for the real execution verification.');
    console.log(JSON.stringify(await verifyExecution(args[0] as Harness, resolve(dirname(fileURLToPath(import.meta.url)), '../dist/cli.js')), null, 2));
    return;
  }
  if (command === 'verify-qa') {
    if (!(harnesses as readonly string[]).includes(args[0] ?? '') || !(harnesses as readonly string[]).includes(args[1] ?? '')) {
      throw new Error('Usage: verify-qa <worker harness> <QA harness>; this starts two real model runs.');
    }
    console.log(JSON.stringify(await runVerifyQa(args[0] as Harness, args[1] as Harness, dataDir, resolve(dirname(fileURLToPath(import.meta.url)), '../dist/cli.js')), null, 2));
    return;
  }
  if (command === 'probe-hosts') { console.log(JSON.stringify(await probeHosts(), null, 2)); return; }
  if (command === 'catalog') {
    const catalog = new ModelCatalog(dataDir);
    const snapshot = args.includes('--refresh') || catalog.snapshot().harnesses.every(h => !h.installed)
      ? await catalog.refresh()
      : catalog.snapshot();
    console.log(JSON.stringify(snapshot, null, 2));
    return;
  }
  if (command === 'doctor') {
    console.log(JSON.stringify(await doctorReport(dataDir), null, 2));
    return;
  }
  if (command === 'serve') { await serve(dataDir); return; }
  if (command === 'service-start') { const { endpoint, pid, instance } = await service(); console.log(JSON.stringify({ endpoint, pid, instance })); return; }
  if (command === 'stop') { console.log(JSON.stringify({ stopped: await stopService(dataDir) })); return; }
  if (command === 'mcp-pair') {
    if (args.length) throw new Error('Pass AGILEDEV_TOKEN by environment only');
    console.log(JSON.stringify(await (await commandClient()).request('/api/mcp/pair', {})));
    return;
  }
  if (command === 'mcp') {
    if (args.length === 1 && args[0] === '--shared') {
      const endpoint = process.env.AGILEDEV_ENDPOINT ?? (await requireService(dataDir)).endpoint;
      await connectSharedMcp(endpoint);
      return;
    }
    if (args.length) throw new Error('Usage: mcp [--shared]');
    const token = process.env.AGILEDEV_TOKEN;
    if (!token) throw new Error('Set AGILEDEV_TOKEN to an enrolled agent credential. The owner credential is never used automatically for MCP.');
    const endpoint = process.env.AGILEDEV_ENDPOINT ?? (await requireService(dataDir)).endpoint;
    await connectMcp(new LocalClient(endpoint, token));
    return;
  }
  if (command === 'command') {
    if (!args[0]) throw new Error('Usage: command <operation> [JSON file|-]; input defaults to stdin');
    const client = await commandClient();
    const text = readFileSync(!args[1] || args[1] === '-' ? 0 : args[1], 'utf8');
    const input = JSON.parse(text.charCodeAt(0) === 0xFEFF ? text.slice(1) : text);
    try {
      console.log(JSON.stringify(await client.command(args[0], input), null, 2));
    } catch (error) {
      if (error instanceof DomainError && error.remedy !== undefined) {
        console.error(JSON.stringify({ error: { code: error.code, message: error.message, details: error.details ?? null, remedy: error.remedy } }));
        process.exitCode = 1;
        return;
      }
      throw error;
    }
    return;
  }
  if (command === 'connection') {
    const harness = (args[0] ?? 'claude-code') as Harness;
    if (!harnesses.includes(harness) || args.length > 1) throw new Error('Usage: connection <codex|claude-code|dsh|agy>');
    console.log(formatEntry(harness, mcpEntry(dataDir, process.env.AGILEDEV_ENDPOINT)));
    return;
  }
  console.log('agiledev: serve | service-start | stop | ui | owner-reset | join | doctor | catalog [--refresh] | probe-hosts | verify-harness <harness> <role> [--record] [--worker <harness>] | verify-harness status | verify-agy [--record] | verify-consult <harness> [--record] | verify-consult-exchange <source harness> <target harness> | verify-execution <harness> | verify-qa <worker harness> <QA harness> | verify-git [repository root] | command <operation> [JSON file|-] | mcp [--shared] | mcp-pair | connection [codex|claude-code|dsh|agy] | connect <harness>');
}
if (process.argv[1] && realpathSync(resolve(process.argv[1])) === fileURLToPath(import.meta.url)) {
  main().catch(error => { console.error(error instanceof ServiceError || error instanceof DomainError ? `${error.code}: ${error.message}` : error instanceof Error ? error.message : 'Command failed'); process.exitCode = 1; });
}
