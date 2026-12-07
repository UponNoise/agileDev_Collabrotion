import { spawn } from 'node:child_process';
import { z } from 'zod';
import { terminateTree } from './execution.js';

export interface SeenWindow { hwnd: string; pid: number; process: string | null; path: string | null; title: string; chain: number[]; at: number }
export interface WindowWatchResult {
  state: 'CLEAN' | 'WINDOWS' | 'NOT_RUN';
  reason: 'UNSUPPORTED_PLATFORM' | 'WATCH_START_FAILED' | 'WATCH_FAILED' | null;
  windows: SeenWindow[]; otherWindows: SeenWindow[]; intervalMs: 500;
}
export interface WindowWatch { stop(): Promise<WindowWatchResult> }

const script = `
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
public static class AgileDevWindows {
  public delegate bool EnumProc(IntPtr hwnd, IntPtr lParam);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc callback, IntPtr lParam);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hwnd);
  [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr hwnd, uint command);
  [DllImport("user32.dll")] static extern int GetWindowLong(IntPtr hwnd, int index);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr hwnd, StringBuilder text, int max);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
  [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr hwnd, int attribute, out int value, int size);
  public static List<string> List() {
    var result = new List<string>();
    EnumProc callback = (hwnd, _) => {
      if (!IsWindowVisible(hwnd) || GetWindow(hwnd, 4) != IntPtr.Zero) return true;
      if ((GetWindowLong(hwnd, -20) & 0x80) != 0) return true;
      int cloaked;
      if (DwmGetWindowAttribute(hwnd, 14, out cloaked, 4) == 0 && cloaked != 0) return true;
      var text = new StringBuilder(256);
      GetWindowText(hwnd, text, 256);
      if (text.Length == 0) return true;
      uint pid;
      GetWindowThreadProcessId(hwnd, out pid);
      result.Add(hwnd.ToInt64() + "\\t" + pid + "\\t" + text.ToString());
      return true;
    };
    EnumWindows(callback, IntPtr.Zero);
    GC.KeepAlive(callback);
    return result;
  }
}
'@
$seen = @{}
foreach ($line in [AgileDevWindows]::List()) { $seen[$line.Split("\`t")[0]] = $true }
[Console]::Out.WriteLine('{"ready":true}'); [Console]::Out.Flush()
while ($true) {
  Start-Sleep -Milliseconds 500
  $new = @()
  foreach ($line in [AgileDevWindows]::List()) {
    $parts = $line.Split("\`t", 3)
    if (-not $seen.ContainsKey($parts[0])) { $seen[$parts[0]] = $true; $new += ,$parts }
  }
  if ($new.Count -eq 0) { continue }
  $processes = @{}
  foreach ($p in Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,Name,ExecutablePath) { $processes[[int]$p.ProcessId] = $p }
  foreach ($parts in $new) {
    $windowPid = [int]$parts[1]; $chain = @(); $current = $windowPid
    for ($i = 0; $i -lt 12 -and $processes.ContainsKey($current); $i++) {
      $parent = [int]$processes[$current].ParentProcessId
      if ($parent -eq 0 -or $chain -contains $parent) { break }
      $chain += $parent; $current = $parent
    }
    $info = $processes[$windowPid]
    $record = [ordered]@{
      hwnd = $parts[0]; pid = $windowPid
      process = $(if ($info) { $info.Name } else { $null })
      path = $(if ($info) { $info.ExecutablePath } else { $null })
      title = $parts[2].Substring(0, [Math]::Min(200, $parts[2].Length))
      chain = @($chain)
      at = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
    }
    [Console]::Out.WriteLine(($record | ConvertTo-Json -Compress)); [Console]::Out.Flush()
  }
}
`;

const windowSchema = z.object({
  hwnd: z.string(), pid: z.number().int(), process: z.string().nullable(), path: z.string().nullable(),
  title: z.string(), chain: z.array(z.number().int()), at: z.number(),
});

function unavailable(reason: NonNullable<WindowWatchResult['reason']>): WindowWatch {
  return { stop: async () => ({ state: 'NOT_RUN', reason, windows: [], otherWindows: [], intervalMs: 500 }) };
}

export async function startWindowWatch(options: {
  attributed(window: SeenWindow): boolean;
  spawn?: typeof spawn;
}): Promise<WindowWatch> {
  if (process.platform !== 'win32') return unavailable('UNSUPPORTED_PLATFORM');
  let child;
  try {
    child = (options.spawn ?? spawn)('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64'),
    ], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  } catch { return unavailable('WATCH_START_FAILED'); }

  let ready = false;
  let exited = false;
  let buffer = '';
  const lines: string[] = [];
  const closed = new Promise<void>(resolve => { child.once('close', resolve); });
  const started = await new Promise<boolean>(resolve => {
    const timer = setTimeout(() => resolve(false), 20_000);
    const finish = (started: boolean) => { clearTimeout(timer); resolve(started); };
    const exit = () => { exited = true; finish(false); };
    child.once('exit', exit);
    child.once('error', exit);
    child.stderr?.resume();
    child.stdout?.setEncoding('utf8').on('data', (chunk: string) => {
      buffer += chunk;
      let end: number;
      while ((end = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, end).replace(/\r$/, '');
        buffer = buffer.slice(end + 1);
        if (ready) lines.push(line);
        else if (line === '{"ready":true}') { ready = true; finish(true); }
      }
    });
  });
  if (!started) {
    if (child.pid) await terminateTree(child.pid);
    return unavailable('WATCH_START_FAILED');
  }

  let stopped: Promise<WindowWatchResult> | undefined;
  return { stop: () => stopped ??= (async (): Promise<WindowWatchResult> => {
    const failed = exited;
    const terminated = !child.pid || await terminateTree(child.pid);
    if (child.pid && (failed || terminated)) await closed;
    const windows: SeenWindow[] = [];
    const otherWindows: SeenWindow[] = [];
    for (const line of lines) {
      let parsed: unknown;
      try { parsed = JSON.parse(line); } catch { continue; }
      const window = windowSchema.safeParse(parsed);
      if (window.success) (options.attributed(window.data) ? windows : otherWindows).push(window.data);
    }
    if (failed || !terminated) return { state: 'NOT_RUN', reason: 'WATCH_FAILED', windows, otherWindows, intervalMs: 500 };
    return { state: windows.length ? 'WINDOWS' : 'CLEAN', reason: null, windows, otherWindows, intervalMs: 500 };
  })() };
}
