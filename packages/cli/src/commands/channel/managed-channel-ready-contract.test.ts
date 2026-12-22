/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ManagedChannelRuntime } from '@qwen-code/channel-base';

const mocks = vi.hoisted(() => ({
  stderr: vi.fn(),
  loadChannelsConfig: vi.fn(),
  loadChannelsFromExtensions: vi.fn(),
  parseConfiguredChannels: vi.fn(),
}));

vi.mock('@qwen-code/serve/support/utils/stdioHelpers.js', () => ({
  writeStderrLine: mocks.stderr,
}));

vi.mock('@qwen-code/serve/support/commands/channel/runtime.js', () => ({
  loadChannelsConfig: mocks.loadChannelsConfig,
  loadChannelsFromExtensions: mocks.loadChannelsFromExtensions,
  parseConfiguredChannels: mocks.parseConfiguredChannels,
}));

import { createManagedChannelDispatcherCommand } from './managed-channel-command.js';
import {
  hasChannelReadyLine,
  startManagedLocalChannelChildren,
} from '@qwen-code/serve/managed-local-channels.js';

const tempDirs: string[] = [];

beforeEach(() => {
  vi.clearAllMocks();
  mocks.loadChannelsFromExtensions.mockResolvedValue(undefined);
});

afterEach(async () => {
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

describe('managed channel ready-line producer/consumer contract', () => {
  it.each<[string, string, number | undefined]>([
    ['lark', 'Feishu', 1],
    ['研发 $& [bot] 900719925474099', 'Weixin', 42],
    ['zero-gen', 'Feishu', 0],
    ['ext', 'Demo', undefined],
    ['研发 $& [bot] 900719925474099', 'Demo Extension', undefined],
    ['blank-label', '', undefined],
    ['crlf-label', 'Demo\r\nExtension', undefined],
    ['nl-label', 'Demo\nExtension', undefined],
    ['ls-label', 'Demo\u2028Extension', undefined],
    ['ps-label', 'Demo\u2029Extension', undefined],
    ['nan-gen', 'Demo', Number.NaN],
    ['neg-gen', 'Feishu', -1],
    ['frac-gen', 'Feishu', 1.5],
  ])(
    'scanner accepts the actual stderr line emitted by managed-channel-command for "%s" (generation=%s)',
    async (channelName, label, generation) => {
      mocks.loadChannelsConfig.mockReturnValue({
        [channelName]: { type: 'feishu' },
      });
      mocks.parseConfiguredChannels.mockResolvedValue([
        {
          name: channelName,
          config: { type: 'feishu', cwd: '/repo' },
          rawConfig: { type: 'feishu' },
        },
      ]);

      const emittedLines: string[] = [];
      let signalStop!: () => void;
      const readyEmitted = new Promise<void>((resolve) => {
        mocks.stderr.mockImplementation((line: string) => {
          emittedLines.push(line);
          resolve();
        });
      });

      const originalOn = process.on.bind(process);
      const originalOff = process.off.bind(process);
      const sigtermListeners: Array<() => void> = [];
      vi.spyOn(process, 'on').mockImplementation(((
        event: string | symbol,
        listener: (...args: unknown[]) => void,
      ) => {
        if (event === 'SIGTERM') {
          sigtermListeners.push(listener as () => void);
          signalStop = () => {
            for (const fn of [...sigtermListeners]) fn();
          };
          return process;
        }
        if (event === 'SIGINT') return process;
        return originalOn(event, listener);
      }) as typeof process.on);
      vi.spyOn(process, 'off').mockImplementation(((
        event: string | symbol,
        listener: (...args: unknown[]) => void,
      ) => {
        if (event === 'SIGTERM' || event === 'SIGINT') return process;
        return originalOff(event, listener);
      }) as typeof process.off);

      const disconnect = vi.fn(async () => undefined);
      const command = createManagedChannelDispatcherCommand([
        {
          command: 'managed-feishu <name>',
          adapterType: 'feishu',
          label,
          nameDescribe: 'name',
          cwdDescribe: 'cwd',
          createAdapter: async (): Promise<ManagedChannelRuntime> => ({
            generation,
            connect: async () => undefined,
            disconnect,
          }),
        },
      ]);

      const runPromise = Promise.resolve(
        command.handler!({
          _: [],
          $0: 'qwen',
          name: channelName,
          'control-plane': 'http://127.0.0.1:42001',
          controlPlane: 'http://127.0.0.1:42001',
          tenant: 'tenant-1',
          actor: 'local-user',
          workspace: 'ws-1',
          'cwd-relative': '.',
          cwdRelative: '.',
          cwd: '/repo',
        }),
      );

      await readyEmitted;
      expect(emittedLines).toHaveLength(1);
      const emittedLine = emittedLines[0]!;
      expect(emittedLine).not.toContain('generation undefined');
      expect(emittedLine).not.toContain('generation NaN');
      expect(emittedLine).not.toMatch(/[\r\n\u2028\u2029]/u);
      const validGeneration =
        typeof generation === 'number' &&
        Number.isSafeInteger(generation) &&
        generation >= 0;
      if (!validGeneration) {
        expect(emittedLine).not.toContain('(generation');
      }
      if (channelName === 'lark') {
        expect(emittedLine).toBe(
          'Managed Feishu channel "lark" is running (generation 1).',
        );
      }
      if (channelName === 'zero-gen') {
        expect(emittedLine).toBe(
          'Managed Feishu channel "zero-gen" is running (generation 0).',
        );
      }
      if (channelName === 'ext') {
        expect(emittedLine).toBe('Managed Demo channel "ext" is running.');
      }
      if (channelName === 'blank-label') {
        expect(emittedLine).toBe(
          'Managed Channel channel "blank-label" is running.',
        );
      } else if (channelName.endsWith('-label')) {
        expect(emittedLine).toBe(
          `Managed Demo Extension channel "${channelName}" is running.`,
        );
      }
      expect(hasChannelReadyLine(emittedLine, channelName)).toBe(true);
      expect(hasChannelReadyLine(emittedLine, `${channelName}-other`)).toBe(
        false,
      );

      signalStop();
      await runPromise;
      expect(disconnect).toHaveBeenCalledTimes(1);

      const dir = await mkdtemp(path.join(os.tmpdir(), 'qwen-ml-contract-'));
      tempDirs.push(dir);
      const logsDirectory = path.join(dir, 'logs');
      mkdirSync(logsDirectory, { recursive: true });
      const controller = new AbortController();
      const handle = await startManagedLocalChannelChildren({
        channels: [
          {
            name: channelName,
            type: 'feishu',
            cwd: '/repo',
            explicitCwd: false,
          },
        ],
        bindings: new Map([
          [channelName, { workspaceId: 'ws-1', cwdRelative: '.' }],
        ]),
        cliEntry: '/pkg/cli.js',
        internalUrl: 'http://127.0.0.1:42001',
        tenantId: 'tenant-1',
        actorId: 'local-user',
        configCwd: '/repo',
        baseEnv: {},
        database: { engine: 'h2' },
        logsDirectory,
        shutdownSignal: controller.signal,
        readyTimeoutMs: 2_000,
        spawnLoggedChild: (logName) => {
          const logPath = path.join(logsDirectory, `${logName}.log`);
          writeFileSync(logPath, `${emittedLine}\n`);
          return {
            child: new EventEmitter() as EventEmitter & ChildProcess,
            logPath,
          };
        },
        stopChild: vi.fn(async () => undefined),
      });
      await handle.stopAll();
    },
  );

  it('rejects malformed generation clauses and unanchored ready lines', () => {
    expect(
      hasChannelReadyLine(
        'Managed Demo channel "ext" is running (generation undefined).',
        'ext',
      ),
    ).toBe(false);
    expect(
      hasChannelReadyLine(
        'Managed Demo channel "ext" is running (generation abc).',
        'ext',
      ),
    ).toBe(false);
    expect(
      hasChannelReadyLine(
        'prefix Managed Demo channel "ext" is running.',
        'ext',
      ),
    ).toBe(false);
    expect(
      hasChannelReadyLine(
        'Managed Demo channel "ext" is running. trailing',
        'ext',
      ),
    ).toBe(false);
  });
});
