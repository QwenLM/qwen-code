/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { EventEmitter } from 'node:events';
import { wrapSpawn } from './ShellCommand.js';
import { execFileSync, spawnSync, type ChildProcess } from 'node:child_process';
import * as fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { singleQuoteForEval } from './bash/shellQuoting.js';
import { spawnAsync } from './shell-utils.js';
import {
  MSYS_PS_TIMEOUT_MS,
  WINDOWS_BASH_COMMAND_READ_ERROR,
  WINDOWS_BASH_COMMAND_READ_EXIT_CODE,
  WINDOWS_BASH_OUTPUT_SETUP_ERROR,
  parseMsysProcess,
  parseMsysPsOutput,
  prepareWindowsBashCommand,
  prepareWindowsBashTermination,
  resolveGitUsrBinPsPath,
  selectMsysProcesses,
  parentsFirst,
  type MsysProcess,
} from './windowsBashTermination.js';

vi.mock('./shell-utils.js', () => ({ spawnAsync: vi.fn() }));
vi.mock('node:fs', async (original) => ({
  ...(await original<typeof import('node:fs')>()),
  mkdtempSync: vi.fn((await original<typeof import('node:fs')>()).mkdtempSync),
}));

function stat(pid: number, parent: number, group = 100, started = '42') {
  return `${pid} (some (shell) name) S ${parent} ${group} ${Array(16).fill('0').join(' ')} ${started}`;
}

const root = parseMsysProcess(stat(100, 1), '9000');
const child = parseMsysProcess(stat(101, 100), '9010');
const orphan = parseMsysProcess(stat(102, 1), '9020');
const stranger = parseMsysProcess(stat(200, 1, 200), '9900');

const cleanups: Array<() => void> = [];
afterEach(() => {
  cleanups.splice(0).forEach((cleanup) => cleanup());
  vi.clearAllMocks();
});

function psTable(members: MsysProcess[], flags: Record<number, string> = {}) {
  const header =
    '      PID    PPID    PGID     WINPID   TTY         UID    STIME COMMAND';
  const rows = members.map((member) => {
    const flag = (flags[member.pid] ?? ' ').slice(0, 1);
    return `${flag}${String(member.pid).padStart(8)} ${String(member.parent).padStart(7)} ${String(member.group).padStart(7)} ${String(member.windowsPid).padStart(10)}  ?         197609 12:00:00 /usr/bin/bash`;
  });
  return [header, ...rows].join('\n');
}

function ownerFixture(shellPath = 'C:\\Program Files\\Git\\bin\\bash.exe') {
  const controller = prepareWindowsBashTermination(shellPath);
  cleanups.push(controller.cleanup);
  const directory = vi.mocked(fs.mkdtempSync).mock.results.at(-1)!
    .value as string;
  return { controller, directory };
}

function runOwner(args: string[], input?: string) {
  // Local Bash has no MSYS /proc identity files.
  args[4] = args[4]!
    .replace('$(< /proc/$$/stat)', 'fixture')
    .replace('$(< /proc/$$/winpid)', '1');
  return spawnSync('/bin/bash', args, { input, encoding: 'utf8' });
}

function fixture(shellPath?: string) {
  const { controller, directory } = ownerFixture(shellPath);
  fs.writeFileSync(path.join(directory, 'identity'), `${stat(100, 1)}\n9000\n`);
  return controller;
}

describe('MSYS path & ps.exe parsing (CC 2.1.337 alignment)', () => {
  it('resolves usr\\bin\\ps.exe directly from Git Bash shim and usr\\bin paths', () => {
    expect(
      resolveGitUsrBinPsPath('C:\\Program Files\\Git\\bin\\bash.exe'),
    ).toBe('C:\\Program Files\\Git\\usr\\bin\\ps.exe');
    expect(
      resolveGitUsrBinPsPath('C:\\Program Files\\Git\\usr\\bin\\bash.exe'),
    ).toBe('C:\\Program Files\\Git\\usr\\bin\\ps.exe');
    expect(resolveGitUsrBinPsPath('C:/Git/bin/bash.exe')).toBe(
      'C:/Git/usr/bin/ps.exe',
    );
  });

  it('parses MSYS ps.exe -l output rows including status flags', () => {
    const output = psTable([root, child, orphan, stranger], {
      101: 'S',
      102: 'I',
    });
    expect(parseMsysPsOutput(output)).toEqual([
      { pid: 100, parent: 1, group: 100, started: '', windowsPid: 9000 },
      { pid: 101, parent: 100, group: 100, started: '', windowsPid: 9010 },
      { pid: 102, parent: 1, group: 100, started: '', windowsPid: 9020 },
      { pid: 200, parent: 1, group: 200, started: '', windowsPid: 9900 },
    ]);
  });
});

describe('MSYS ownership', () => {
  it('orders parents before children even when the snapshot lists leaves first', () => {
    const leaf = { ...orphan, parent: child.pid };
    expect(parentsFirst([leaf, child, root])).toEqual([root, child, leaf]);
  });

  it('distinguishes Windows PID from MSYS PID and parses comm with parentheses', () => {
    expect(root).toEqual({
      pid: 100,
      parent: 1,
      group: 100,
      started: '42',
      windowsPid: 9000,
    });
    expect(() => parseMsysProcess('bad', '42')).toThrow();
    expect(() => parseMsysProcess(stat(100, 1), '1')).toThrow();
  });

  it('recovers orphaned group members without claiming a concurrent task', () => {
    expect(
      selectMsysProcesses([root, child, orphan, stranger], root, [root]),
    ).toEqual([root, child, orphan]);
  });

  it('does not claim a shared group owned by another shell', () => {
    const sharedRoot = { ...root, group: 200 };
    expect(
      selectMsysProcesses([sharedRoot, child, stranger], sharedRoot, [
        sharedRoot,
      ]),
    ).toEqual([sharedRoot, child]);
  });

  it('retains proven members after root exit and reclaims group stragglers only when group ownership was confirmed', () => {
    expect(selectMsysProcesses([child, orphan], root, [root, child])).toEqual([
      child,
      orphan,
    ]);
    const reused = { ...root, started: '99' };
    expect(selectMsysProcesses([reused, stranger], root, [root])).toEqual([]);
    expect(selectMsysProcesses([orphan], root, [root])).toEqual([]);
    expect(
      selectMsysProcesses([orphan, stranger], root, [root], {
        groupConfirmed: true,
      }),
    ).toEqual([orphan]);
    const reusedWinPid = { ...root, started: '', windowsPid: 9999 };
    expect(
      selectMsysProcesses([reusedWinPid, orphan], root, [root], {
        groupConfirmed: true,
      }),
    ).toEqual([]);
  });
});

describe('Windows Bash stop execution', () => {
  it('reclaims root tree and reparented group stragglers via ps.exe + taskkill without SIGSTOP or bash helpers', async () => {
    const controller = fixture('C:\\Program Files\\Git\\bin\\bash.exe');
    let live: MsysProcess[] = [root, child, stranger];
    const killedWinPids: number[] = [];

    vi.mocked(spawnAsync).mockImplementation(async (exe, args, options) => {
      if (exe.endsWith('ps.exe')) {
        expect(exe).toBe('C:\\Program Files\\Git\\usr\\bin\\ps.exe');
        expect(args).toEqual(['-l']);
        expect(options?.timeout).toBeLessThanOrEqual(MSYS_PS_TIMEOUT_MS);
        return { stdout: psTable(live), stderr: '' };
      }
      expect(exe).toBe('taskkill');
      const pidIndex = args.indexOf('/pid');
      const winPid = Number(args[pidIndex + 1]);
      killedWinPids.push(winPid);
      if (winPid === root.windowsPid) {
        // Simulate root + direct Win32 child dying while a reparented MSYS
        // group member (orphan, PPID=1, PGID=100) survives the root tree kill.
        live = [orphan, stranger];
      } else if (winPid === orphan.windowsPid) {
        live = [stranger];
      }
      return { stdout: '', stderr: '' };
    });

    const onLeaderSignaled = vi.fn();
    await controller.kill(onLeaderSignaled);

    expect(onLeaderSignaled).toHaveBeenCalledOnce();
    expect(killedWinPids).toEqual([root.windowsPid, orphan.windowsPid]);
    for (const [exe, args] of vi.mocked(spawnAsync).mock.calls) {
      expect(exe).not.toMatch(/bash\.exe$/i);
      expect(args.join(' ')).not.toContain('kill -STOP');
      expect(args.join(' ')).not.toContain('qoder-stop');
    }
  });

  it('reclaims surviving MSYS children on the next round when root exits right before taskkill (exit code 128)', async () => {
    const controller = fixture();
    let live: MsysProcess[] = [root, child, stranger];
    const killedWinPids: number[] = [];

    vi.mocked(spawnAsync).mockImplementation(async (exe, args) => {
      if (exe.endsWith('ps.exe')) {
        return { stdout: psTable(live), stderr: '' };
      }
      const winPid = Number(args[args.indexOf('/pid') + 1]);
      killedWinPids.push(winPid);
      if (winPid === root.windowsPid) {
        live = [child, stranger];
        throw new Error(
          'Command failed with exit code 128:\nERROR: The process "9000" not found.',
        );
      }
      if (winPid === child.windowsPid) {
        live = [stranger];
      }
      return { stdout: '', stderr: '' };
    });

    await controller.kill();
    expect(killedWinPids).toEqual([root.windowsPid, child.windowsPid]);
  });

  it('terminates the pinned outer child handle if stop arrives before the identity file is written', async () => {
    const controller = prepareWindowsBashTermination(
      'C:\\Program Files\\Git\\bin\\bash.exe',
    );
    cleanups.push(controller.cleanup);
    const outerChild = Object.assign(new EventEmitter(), {
      pid: 8999,
      exitCode: null,
      signalCode: null,
    }) as unknown as ChildProcess;
    controller.bindChild(outerChild);

    vi.mocked(spawnAsync).mockResolvedValue({ stdout: '', stderr: '' });
    const onLeaderSignaled = vi.fn();

    await controller.kill(onLeaderSignaled);

    expect(onLeaderSignaled).toHaveBeenCalledOnce();
    expect(spawnAsync).toHaveBeenCalledWith(
      'taskkill',
      ['/pid', '8999', '/f', '/t'],
      expect.objectContaining({ windowsHide: true }),
    );
  });

  it('sweeps the user shell when the identity file appears after the fallback tree kill', async () => {
    const controller = prepareWindowsBashTermination(
      'C:\\Program Files\\Git\\bin\\bash.exe',
    );
    cleanups.push(controller.cleanup);
    const directory = vi.mocked(fs.mkdtempSync).mock.results.at(-1)!
      .value as string;
    const outerChild = Object.assign(new EventEmitter(), {
      pid: 8999,
      exitCode: null,
      signalCode: null,
    }) as unknown as ChildProcess;
    controller.bindChild(outerChild);

    let identityWritten = false;
    let orphanKilled = false;
    const targetedWinPids: number[] = [];
    vi.mocked(spawnAsync).mockImplementation(async (exe, args) => {
      if (exe.endsWith('ps.exe')) {
        return {
          stdout: psTable(!identityWritten || orphanKilled ? [] : [orphan]),
          stderr: '',
        };
      }
      targetedWinPids.push(Number(args?.[1]));
      if (args?.[1] === '8999') {
        // The wrapper wrote its identity and spawned the user shell while
        // taskkill was walking the tree.
        fs.writeFileSync(
          path.join(directory, 'identity'),
          `${stat(100, 1)}\n9000\n`,
        );
        identityWritten = true;
      }
      if (args?.[1] === String(orphan.windowsPid)) orphanKilled = true;
      return { stdout: '', stderr: '' };
    });

    await controller.kill();

    expect(targetedWinPids).toContain(orphan.windowsPid);
  });

  it('tree-kills the pinned live child handle before rethrowing when ps.exe fails', async () => {
    const controller = fixture();
    const outerChild = Object.assign(new EventEmitter(), {
      pid: 8999,
      exitCode: null,
      signalCode: null,
    }) as unknown as ChildProcess;
    controller.bindChild(outerChild);

    vi.mocked(spawnAsync).mockImplementation(async (exe) => {
      if (exe.endsWith('ps.exe')) {
        throw new Error('ps probe timed out');
      }
      return { stdout: '', stderr: '' };
    });

    const onLeaderSignaled = vi.fn();
    await expect(controller.kill(onLeaderSignaled)).rejects.toThrow(
      'ps probe timed out',
    );
    expect(onLeaderSignaled).toHaveBeenCalledOnce();
    expect(spawnAsync).toHaveBeenCalledWith(
      'taskkill',
      ['/pid', '8999', '/f', '/t'],
      expect.objectContaining({ windowsHide: true }),
    );
  });

  it('retries ps.exe after a transient failure and reclaims late group members', async () => {
    const controller = fixture();
    const outerChild = Object.assign(new EventEmitter(), {
      pid: 8999,
      exitCode: null,
      signalCode: null,
    }) as unknown as ChildProcess;
    controller.bindChild(outerChild);

    let psCalls = 0;
    let orphanKilled = false;
    const targetedWinPids: number[] = [];
    vi.mocked(spawnAsync).mockImplementation(async (exe, args) => {
      if (exe.endsWith('ps.exe')) {
        psCalls += 1;
        if (psCalls === 1) throw new Error('ps probe timed out');
        return {
          stdout: psTable(orphanKilled ? [] : [orphan]),
          stderr: '',
        };
      }
      targetedWinPids.push(Number(args?.[1]));
      if (args?.[1] === String(orphan.windowsPid)) orphanKilled = true;
      return { stdout: '', stderr: '' };
    });

    await controller.kill();

    // Leader is gone by the time enumeration recovers; the shared PGID still
    // identifies the late-spawned user shell as this command's descendant.
    expect(psCalls).toBeGreaterThanOrEqual(2);
    expect(targetedWinPids).toContain(orphan.windowsPid);
  });

  it('rejects when taskkill fails with access denied instead of hiding termination failure', async () => {
    const controller = fixture();
    vi.mocked(spawnAsync).mockImplementation(async (exe) => {
      if (exe.endsWith('ps.exe')) {
        return { stdout: psTable([root, child]), stderr: '' };
      }
      throw new Error(
        'Command failed with exit code 1:\nERROR: Access is denied.',
      );
    });

    await expect(controller.kill()).rejects.toThrow('Access is denied');
  });

  it('rejects without looping forever if a process remains alive after taskkill reports 128', async () => {
    const controller = fixture();
    vi.mocked(spawnAsync).mockImplementation(async (exe) => {
      if (exe.endsWith('ps.exe')) {
        return { stdout: psTable([root]), stderr: '' };
      }
      throw new Error(
        'Command failed with exit code 128:\nERROR: The process "9000" not found.',
      );
    });

    await expect(controller.kill()).rejects.toThrow(
      'remained alive after taskkill reported not found',
    );
  });

  it.skipIf(process.platform === 'win32')(
    'keeps the owner as parent across exec and forwards the exit status',
    () => {
      const controller = fixture();
      const args = controller.wrapArgs({
        args: ['-c', 'exec "$BASH" -c \'echo "$PPID"; exit 37\''],
      });
      execFileSync('/bin/bash', ['-n'], { input: args[4] });
      const result = runOwner(args);
      expect(result.stdout.trim()).toBe(String(result.pid));
      expect(result.status).toBe(37);
    },
  );

  describe('stdin command delivery', () => {
    function stdinOwner() {
      const { controller, directory } = ownerFixture();
      function run(stdinInput: string, outputPath?: string) {
        const args = controller.wrapArgs(
          { args: ['-c'], stdinInput },
          outputPath,
        );
        return runOwner(args, stdinInput);
      }
      return { controller, directory, run };
    }

    it('moves only the trailing command to NUL-terminated stdin', () => {
      for (const flags of [['-c'], ['-c', '-l']]) {
        expect(
          prepareWindowsBashCommand([...flags, 'echo hi'], 'echo hi'),
        ).toEqual({
          args: flags,
          stdinInput: 'echo hi\0',
        });
      }
    });

    it('preserves argv for unrecognized command layouts', () => {
      for (const args of [
        ['-c', 'other'],
        ['-l', 'echo hi'],
        ['-c', '--', 'echo hi'],
        ['-c', 'extra', 'echo hi'],
      ]) {
        expect(prepareWindowsBashCommand(args, 'echo hi')).toEqual({ args });
      }
    });

    it.skipIf(process.platform === 'win32')(
      'executes NUL-terminated commands via stdin verbatim including backslashes, heredocs, UTF-8, and CRLF',
      () => {
        const { run } = stdinOwner();
        const body = [
          "print(f.split('\\\\')[-1].split('/')[-1])",
          'double=\\\\\\\\ quotes="a\'b" literal=$HOME 中文',
          'crlf_line\r',
          '',
        ].join('\n');
        const command = `cat <<'EOF'\n${body}EOF`;
        const result = run(`eval ${singleQuoteForEval(command)}\0`);

        expect(result.status).toBe(0);
        expect(result.stderr).toBe('');
        expect(result.stdout).toBe(body);
      },
    );

    it.skipIf(process.platform === 'win32')(
      'refuses to execute truncated stdin without a NUL terminator and leaves no output or identity file',
      () => {
        const { run, controller, directory } = stdinOwner();
        const outputPath = path.join(directory, 'task.output');
        const markerPath = path.join(directory, 'executed.marker');
        const result = run(`touch '${markerPath}'`, outputPath);

        expect(result.status).toBe(WINDOWS_BASH_COMMAND_READ_EXIT_CODE);
        expect(result.stderr).toContain(WINDOWS_BASH_COMMAND_READ_ERROR);
        expect(fs.existsSync(markerPath)).toBe(false);
        expect(fs.existsSync(outputPath)).toBe(false);
        expect(controller.hasOwnerIdentity()).toBe(false);
      },
    );

    it.skipIf(process.platform === 'win32')(
      'isolates user command stdin to /dev/null and preserves owner PPID and exit code',
      () => {
        const { run } = stdinOwner();

        const command =
          'stdin_data=$(cat); exec "$BASH" -c \'printf "PPID=%s;STDIN=[%s]" "$PPID" "$1"; exit 37\' _ "$stdin_data"';
        // The user shell must see EOF even if the control pipe has more bytes.
        const result = run(`${command}\0trailing-control-bytes`);

        expect(result.status).toBe(37);
        expect(result.stdout).toBe(`PPID=${result.pid};STDIN=[]`);
      },
    );

    it.skipIf(process.platform === 'win32')(
      'still rejects an occupied outputPath before launching the user command',
      () => {
        const { run, directory, controller } = stdinOwner();
        const outputPath = path.join(directory, 'occupied.output');
        fs.writeFileSync(outputPath, 'existing');
        const result = run('printf overwritten\0', outputPath);

        expect(result.status).toBe(1);
        expect(result.stderr).toContain(WINDOWS_BASH_OUTPUT_SETUP_ERROR);
        expect(fs.readFileSync(outputPath, 'utf8')).toBe('existing');
        expect(controller.hasOwnerIdentity()).toBe(false);
      },
    );
  });

  it.each([
    { code: 0, remainingMsys: false },
    { code: 7, remainingMsys: false },
    { code: 0, remainingMsys: true },
  ])(
    'preserves a natural shell exit during the first MSYS ps probe: %j',
    async ({ code, remainingMsys }) => {
      const controller = fixture();
      const childProc = Object.assign(new EventEmitter(), {
        pid: 9000,
        stdin: null,
        stdout: null,
        stderr: null,
      }) as ChildProcess;
      const command = wrapSpawn(childProc, new AbortController().signal, 0, {
        terminate: controller.kill,
      });
      command.background('shell');
      vi.mocked(spawnAsync).mockImplementationOnce(async () => {
        await Promise.resolve();
        childProc.emit('exit', code, null);
        return {
          stdout: remainingMsys ? psTable([orphan]) : psTable([stranger]),
          stderr: '',
        };
      });
      try {
        const stop = command.kill('user_shell_stop');
        if (remainingMsys) {
          await expect(stop).rejects.toThrow('ownership');
        } else {
          await stop;
        }
        await expect(command.result).resolves.toMatchObject({
          code,
          interrupted: false,
        });
        expect(spawnAsync).toHaveBeenCalledOnce();
      } finally {
        command.cleanup();
      }
    },
  );

  it('does not kill a reused root PID with a different Windows PID', async () => {
    const controller = fixture();
    const reusedRoot: MsysProcess = {
      pid: 100,
      parent: 1,
      group: 100,
      started: '',
      windowsPid: 9999,
    };
    vi.mocked(spawnAsync).mockResolvedValue({
      stdout: psTable([reusedRoot]),
      stderr: '',
    });

    await expect(controller.kill()).rejects.toThrow('ownership');
    expect(spawnAsync).toHaveBeenCalledTimes(1);
  });

  it('propagates ps.exe enumeration failure instead of treating it as an empty tree', async () => {
    const controller = fixture();
    vi.mocked(spawnAsync).mockRejectedValue(new Error('ps probe timed out'));
    await expect(controller.kill()).rejects.toThrow('ps probe timed out');
  });
});
