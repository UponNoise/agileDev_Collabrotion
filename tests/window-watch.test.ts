import assert from 'node:assert/strict';
import type { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { test, type TestContext } from 'node:test';
import { startWindowWatch, type SeenWindow } from '../src/window-watch.js';

const win32 = process.platform === 'win32';
const first: SeenWindow = { hwnd: '1010', pid: 100, process: 'fixture.exe', path: null, title: 'Attributed', chain: [91], at: 1000 };
const second: SeenWindow = { ...first, hwnd: '2020', pid: 200, title: 'Unrelated', chain: [] };

function fakeWindows(t: TestContext) {
  const original = Object.getOwnPropertyDescriptor(process, 'platform')!;
  Object.defineProperty(process, 'platform', { ...original, value: 'win32' });
  t.after(() => Object.defineProperty(process, 'platform', original));
  const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() });
  const fake = ((command: string, args: string[], options: { windowsHide: boolean; stdio: string[] }) => {
    assert.equal(command, 'powershell.exe');
    assert.deepEqual(args.slice(0, -1), ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand']);
    const script = Buffer.from(args.at(-1)!, 'base64').toString('utf16le');
    assert.match(script, /Add-Type/);
    assert.match(script, /Start-Sleep -Milliseconds 500/);
    assert.deepEqual(options, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    return child;
  }) as unknown as typeof spawn;
  return { child, start: () => startWindowWatch({ attributed: window => window.chain.includes(91), spawn: fake }) };
}

test('window watch splits complete windows after the ready line by attribution', async t => {
  const { child, start } = fakeWindows(t);
  const watch = start();
  child.stdout.write(`${JSON.stringify(second)}\r\n{"ready":`);
  child.stdout.write(`true}\r\n${JSON.stringify(first)}\r\ninvalid\r\nnull\r\n`);
  child.stdout.write(`${JSON.stringify(second)}\n${JSON.stringify(first)}`);
  assert.deepEqual(await (await watch).stop(), { state: 'WINDOWS', reason: null, intervalMs: 500, windows: [first], otherWindows: [second] });
});

test('window watch times out when the child never reports ready', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { child, start } = fakeWindows(t);
  const watch = start();
  child.stdout.write('startup output without a ready line\n');
  t.mock.timers.tick(20_000);
  assert.deepEqual(await (await watch).stop(), { state: 'NOT_RUN', reason: 'WATCH_START_FAILED', intervalMs: 500, windows: [], otherWindows: [] });
});

test('a watcher that exits by itself keeps its windows but reports WATCH_FAILED', async t => {
  const { child, start } = fakeWindows(t);
  const watch = start();
  child.stdout.write(`{"ready":true}\n${JSON.stringify(first)}\n`);
  child.emit('exit', 1, null);
  assert.deepEqual(await (await watch).stop(), { state: 'NOT_RUN', reason: 'WATCH_FAILED', intervalMs: 500, windows: [first], otherWindows: [] });
});

test('window watch reports unsupported platforms without spawning a child', { skip: win32 }, async () => {
  const watch = await startWindowWatch({ attributed: () => false, spawn: () => assert.fail('Unexpected spawn') });
  assert.deepEqual(await watch.stop(), { state: 'NOT_RUN', reason: 'UNSUPPORTED_PLATFORM', intervalMs: 500, windows: [], otherWindows: [] });
});

test('real Windows window watch starts and stops cleanly', { skip: !win32, timeout: 35_000 }, async () => {
  const watch = await startWindowWatch({ attributed: () => true });
  const result = await watch.stop();
  assert.ok(result.state === 'CLEAN' || result.state === 'WINDOWS', `Window watch returned ${result.state} (${result.reason})`);
});
