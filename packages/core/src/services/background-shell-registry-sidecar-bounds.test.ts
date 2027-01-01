/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  BackgroundShellRegistry,
  readEvictedShellTaskFromDisk,
  statusFilePathFor,
} from './backgroundShellRegistry.js';

describe('BackgroundShellRegistry status sidecar identity bounds', () => {
  const tempDirs: string[] = [];

  function makeTempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'qwen-shell-sidecar-bounds-'));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('preserves >512-char IDs verbatim when the sidecar fits within 64 KiB', () => {
    const dir = makeTempDir();
    const reg = new BackgroundShellRegistry();
    reg.register({
      shellId: 'bg_id513',
      command: 'sleep 30',
      description: 'verbatim 513 ids',
      cwd: '/repo',
      status: 'running',
      startTime: 1_000,
      outputPath: join(dir, 'shell-bg_id513.output'),
      abortController: new AbortController(),
      toolUseId: 't'.repeat(513),
      ownerAgentId: 'a'.repeat(513),
      ownerPromptId: 'p'.repeat(513),
      ownerCallId: 'c'.repeat(513),
      ownerRecordUuid: 'u'.repeat(513),
    });
    reg.abortAll('daemon_shutdown');

    const recovered = readEvictedShellTaskFromDisk(dir, 'bg_id513');
    expect(recovered).not.toBeNull();
    expect(recovered?.toolUseId).toBe('t'.repeat(513));
    expect(recovered?.ownerAgentId).toBe('a'.repeat(513));
    expect(recovered?.ownerPromptId).toBe('p'.repeat(513));
    expect(recovered?.ownerCallId).toBe('c'.repeat(513));
    expect(recovered?.ownerRecordUuid).toBe('u'.repeat(513));
    expect(recovered?.truncatedIds).toBeUndefined();
  });

  it('shrinks the largest ID field first so normal sibling IDs remain intact', () => {
    const dir = makeTempDir();
    const reg = new BackgroundShellRegistry();
    const normalOwnerCallId = `call_${'a'.repeat(55)}`;
    const outputPath = join(dir, 'shell-bg_mixedid.output');
    reg.register({
      shellId: 'bg_mixedid',
      command: 'sleep 30',
      description: 'mixed ids',
      cwd: '/repo',
      status: 'running',
      startTime: 1_000,
      outputPath,
      abortController: new AbortController(),
      toolUseId: 't'.repeat(70 * 1024),
      ownerAgentId: 'general-purpose-call_sub',
      ownerPromptId: 'sess-1########2',
      ownerCallId: normalOwnerCallId,
      ownerRecordUuid: '00000000-0000-4000-8000-000000000001',
    });
    reg.abortAll('daemon_shutdown');

    const raw = readFileSync(statusFilePathFor(outputPath), 'utf8');
    expect(Buffer.byteLength(raw, 'utf8')).toBeLessThanOrEqual(64 * 1024);
    const recovered = readEvictedShellTaskFromDisk(dir, 'bg_mixedid');
    expect(recovered).not.toBeNull();
    expect(recovered?.ownerCallId).toBe(normalOwnerCallId);
    expect(recovered?.ownerRecordUuid).toBe(
      '00000000-0000-4000-8000-000000000001',
    );
    expect(recovered?.truncatedIds).toEqual(['toolUseId']);
  });

  it.each(['cwd', 'signal'] as const)(
    'keeps terminal status and identity readable with an oversized %s',
    (field) => {
      const dir = makeTempDir();
      const reg = new BackgroundShellRegistry();
      const outputPath = join(dir, 'shell-bg_large.output');
      const toolUseId = 't'.repeat(513);
      const oversized = '界'.repeat(24 * 1024);
      reg.register({
        shellId: 'bg_large',
        command: 'sleep 30',
        cwd: field === 'cwd' ? oversized : '/repo',
        signal: field === 'signal' ? oversized : undefined,
        status: 'running',
        startTime: 1_000,
        outputPath,
        abortController: new AbortController(),
        toolUseId,
      });
      reg.abortAll('daemon_shutdown');

      const raw = readFileSync(statusFilePathFor(outputPath));
      expect(raw.length).toBeLessThanOrEqual(64 * 1024);
      const recovered = readEvictedShellTaskFromDisk(dir, 'bg_large');
      expect(recovered?.status).toBe('cancelled');
      expect(recovered?.interruptedBy).toBe('daemon_shutdown');
      expect(recovered?.toolUseId).toBe(toolUseId);
      expect(recovered?.truncatedIds).toBeUndefined();
      expect(recovered?.[field]).toMatch(/\.\.\. \[truncated\]$/);
    },
  );

  it('marks all five ID fields truncated when each exceeds 64 KiB', () => {
    const dir = makeTempDir();
    const reg = new BackgroundShellRegistry();

    const bigPath = join(dir, 'shell-bg_bigid.output');
    reg.register({
      shellId: 'bg_bigid',
      command: 'sleep 30',
      description: 'oversized ids',
      cwd: '/repo',
      status: 'running',
      startTime: 1_000,
      outputPath: bigPath,
      abortController: new AbortController(),
      toolUseId: 't'.repeat(70 * 1024),
      ownerAgentId: 'a'.repeat(70 * 1024),
      ownerPromptId: 'p'.repeat(70 * 1024),
      ownerCallId: 'c'.repeat(70 * 1024),
      ownerRecordUuid: 'u'.repeat(70 * 1024),
    });
    reg.abortAll('daemon_shutdown');

    const bigRaw = readFileSync(statusFilePathFor(bigPath), 'utf8');
    expect(Buffer.byteLength(bigRaw, 'utf8')).toBeLessThanOrEqual(64 * 1024);
    const bigRecovered = readEvictedShellTaskFromDisk(dir, 'bg_bigid');
    expect(bigRecovered).not.toBeNull();
    expect(bigRecovered?.status).toBe('cancelled');
    expect(bigRecovered?.interruptedBy).toBe('daemon_shutdown');
    expect(bigRecovered?.command).toBe('sleep 30');
    expect(bigRecovered?.description).toBe('oversized ids');
    expect(bigRecovered?.truncatedIds).toEqual([
      'ownerCallId',
      'toolUseId',
      'ownerPromptId',
      'ownerAgentId',
      'ownerRecordUuid',
    ]);
  });

  it('shrinks a large cwd before dropping exact recovery IDs', () => {
    const dir = makeTempDir();
    const reg = new BackgroundShellRegistry();
    const tightPath = join(dir, 'shell-bg_tightid.output');
    reg.register({
      shellId: 'bg_tightid',
      command: 'sleep 30',
      description: 'tight',
      cwd: `/${'d'.repeat(61 * 1024)}`,
      status: 'running',
      startTime: 1_000,
      outputPath: tightPath,
      abortController: new AbortController(),
      toolUseId: '\x01'.repeat(512),
      ownerAgentId: '\x01'.repeat(512),
      ownerPromptId: '\x01'.repeat(512),
      ownerCallId: '\x01'.repeat(512),
      ownerRecordUuid: '\x01'.repeat(512),
    });
    reg.abortAll('daemon_shutdown');

    const tightRaw = readFileSync(statusFilePathFor(tightPath), 'utf8');
    expect(Buffer.byteLength(tightRaw, 'utf8')).toBeLessThanOrEqual(64 * 1024);
    const tightRecovered = readEvictedShellTaskFromDisk(dir, 'bg_tightid');
    expect(tightRecovered).not.toBeNull();
    expect(tightRecovered?.command).toBe('sleep 30');
    expect(tightRecovered?.description).toBe('tight');
    expect(tightRecovered?.interruptedBy).toBe('daemon_shutdown');
    expect(tightRecovered?.cwd).toMatch(/\.\.\. \[truncated\]$/);
    expect(tightRecovered?.truncatedIds).toBeUndefined();
    expect(tightRecovered?.toolUseId).toBe('\x01'.repeat(512));
    expect(tightRecovered?.ownerCallId).toBe('\x01'.repeat(512));
  });

  it('keeps normal command and description intact when only an identity field exceeds 64 KiB', () => {
    const dir = makeTempDir();
    const reg = new BackgroundShellRegistry();
    const outputPath = join(dir, 'shell-bg_cmdkeep.output');
    reg.register({
      shellId: 'bg_cmdkeep',
      command: 'npm run build -- --watch',
      description: 'watch production build',
      cwd: '/repo/packages/core',
      status: 'running',
      startTime: 1_000,
      outputPath,
      abortController: new AbortController(),
      toolUseId: 't'.repeat(70 * 1024),
    });
    reg.abortAll('daemon_shutdown');

    const raw = readFileSync(statusFilePathFor(outputPath), 'utf8');
    expect(Buffer.byteLength(raw, 'utf8')).toBeLessThanOrEqual(64 * 1024);
    const recovered = readEvictedShellTaskFromDisk(dir, 'bg_cmdkeep');
    expect(recovered).not.toBeNull();
    expect(recovered?.command).toBe('npm run build -- --watch');
    expect(recovered?.description).toBe('watch production build');
    expect(recovered?.cwd).toBe('/repo/packages/core');
    expect(recovered?.truncatedIds).toEqual(['toolUseId']);
  });

  it('shrinks a 60 KiB cwd before sacrificing a 61 KiB toolUseId', () => {
    const dir = makeTempDir();
    const reg = new BackgroundShellRegistry();
    const outputPath = join(dir, 'shell-bg_cwdvs.output');
    const longId = 't'.repeat(61 * 1024);
    reg.register({
      shellId: 'bg_cwdvs',
      command: 'sleep 30',
      cwd: `/${'d'.repeat(60 * 1024)}`,
      status: 'running',
      startTime: 1_000,
      outputPath,
      abortController: new AbortController(),
      toolUseId: longId,
    });
    reg.abortAll('daemon_shutdown');

    const raw = readFileSync(statusFilePathFor(outputPath), 'utf8');
    expect(Buffer.byteLength(raw, 'utf8')).toBeLessThanOrEqual(64 * 1024);
    const recovered = readEvictedShellTaskFromDisk(dir, 'bg_cwdvs');
    expect(recovered).not.toBeNull();
    expect(recovered?.toolUseId).toBe(longId);
    expect(recovered?.truncatedIds).toBeUndefined();
    expect(recovered?.cwd).toMatch(/\.\.\. \[truncated\]$/);
  });

  it.each([
    ['command', 'x'.repeat(32 * 1024), 't'.repeat(40 * 1024)],
    ['description', '\x01'.repeat(4 * 1024), 't'.repeat(45 * 1024)],
    ['error', 'e'.repeat(32 * 1024), 't'.repeat(40 * 1024)],
    ['signal', 's'.repeat(32 * 1024), 't'.repeat(40 * 1024)],
  ] as const)(
    'shrinks display field %s before sacrificing a larger toolUseId',
    (field, displayValue, longId) => {
      const dir = makeTempDir();
      const reg = new BackgroundShellRegistry();
      const outputPath = join(dir, `shell-bg_disp_${field}.output`);
      reg.register({
        shellId: `bg_disp_${field}`,
        command: field === 'command' ? displayValue : 'sleep 30',
        description:
          field === 'description' ? displayValue : 'display priority',
        cwd: '/repo',
        signal: field === 'signal' ? displayValue : undefined,
        status: 'running',
        startTime: 1_000,
        outputPath,
        abortController: new AbortController(),
        toolUseId: longId,
      });
      if (field === 'error') {
        reg.fail(`bg_disp_${field}`, displayValue, 2_000);
      } else {
        reg.abortAll('daemon_shutdown');
      }

      const raw = readFileSync(statusFilePathFor(outputPath), 'utf8');
      expect(Buffer.byteLength(raw, 'utf8')).toBeLessThanOrEqual(64 * 1024);
      const recovered = readEvictedShellTaskFromDisk(dir, `bg_disp_${field}`);
      expect(recovered).not.toBeNull();
      expect(recovered?.toolUseId).toBe(longId);
      expect(recovered?.truncatedIds).toBeUndefined();
      expect(recovered?.[field]).toMatch(/\.\.\. \[truncated\]$/);
    },
  );
});
