/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished, vi } from 'vitest';

const controls = vi.hoisted(() => ({
  failOpenFor: [] as string[],
  failOpendirFor: [] as string[],
}));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    openSync: (...args: Parameters<typeof actual.openSync>) => {
      if (controls.failOpenFor.includes(String(args[0]))) {
        throw Object.assign(new Error('EACCES: permission denied'), {
          code: 'EACCES',
        });
      }
      return actual.openSync(...args);
    },
    opendirSync: (...args: Parameters<typeof actual.opendirSync>) => {
      if (controls.failOpendirFor.includes(String(args[0]))) {
        throw Object.assign(new Error('EACCES: permission denied'), {
          code: 'EACCES',
        });
      }
      return actual.opendirSync(...args);
    },
  };
});

import { executeRestrictedReadOnlyTool } from './restricted-readonly-tools.js';
import { createWorkspaceFixture } from './restricted-readonly-tools.test-helper.js';

describe('restricted read-only filesystem failures', () => {
  it('reports unreadable files and directories instead of clean empty results', () => {
    onTestFinished(() => {
      controls.failOpenFor.length = 0;
      controls.failOpendirFor.length = 0;
    });
    const { ws } = createWorkspaceFixture();
    const root = realpathSync(ws);
    writeFileSync(join(root, 'readable.txt'), 'EXAMPLE_READABLE\n');
    writeFileSync(join(root, 'unreadable.txt'), 'EXAMPLE_UNREADABLE\n');
    mkdirSync(join(root, 'blocked'));
    writeFileSync(join(root, 'blocked', 'inside.txt'), 'EXAMPLE_BLOCKED\n');

    const zero = JSON.parse(
      executeRestrictedReadOnlyTool(ws, 'grep_search', {
        pattern: 'NO_SUCH_MARKER_123',
      }),
    );
    expect(zero.matches).toEqual([]);
    expect(zero.truncated).toBe(false);
    expect(zero.error).toBeUndefined();

    controls.failOpenFor.push(join(root, 'unreadable.txt'));
    const explicit = JSON.parse(
      executeRestrictedReadOnlyTool(ws, 'grep_search', {
        pattern: 'EXAMPLE_UNREADABLE',
        path: 'unreadable.txt',
      }),
    );
    expect(explicit.matches).toEqual([]);
    expect(explicit.truncated).toBe(true);
    expect(explicit.error).toMatch(/Unable to open workspace file/);

    const recursive = JSON.parse(
      executeRestrictedReadOnlyTool(ws, 'grep_search', {
        pattern: 'EXAMPLE_',
      }),
    );
    const recursivePaths = recursive.matches.map(
      (m: { path: string }) => m.path,
    );
    expect(recursivePaths).toContain('readable.txt');
    expect(recursivePaths).not.toContain('unreadable.txt');
    expect(recursive.truncated).toBe(true);

    controls.failOpendirFor.push(join(root, 'blocked'));
    const globRoot = JSON.parse(
      executeRestrictedReadOnlyTool(ws, 'glob', { pattern: '**/*' }),
    );
    expect(globRoot.files).toContain('readable.txt');
    expect(globRoot.truncated).toBe(true);

    const globBlocked = JSON.parse(
      executeRestrictedReadOnlyTool(ws, 'glob', {
        pattern: '**/*',
        path: 'blocked',
      }),
    );
    expect(globBlocked.files).toEqual([]);
    expect(globBlocked.truncated).toBe(true);

    const grepBlocked = JSON.parse(
      executeRestrictedReadOnlyTool(ws, 'grep_search', {
        pattern: 'EXAMPLE_BLOCKED',
        path: 'blocked',
      }),
    );
    expect(grepBlocked.matches).toEqual([]);
    expect(grepBlocked.truncated).toBe(true);

    expect(() =>
      executeRestrictedReadOnlyTool(ws, 'list_directory', { path: 'blocked' }),
    ).toThrow(/Unable to read workspace directory/);

    controls.failOpenFor.length = 0;
    controls.failOpendirFor.length = 0;
    const recovered = JSON.parse(
      executeRestrictedReadOnlyTool(ws, 'grep_search', {
        pattern: 'EXAMPLE_BLOCKED',
      }),
    );
    expect(recovered.matches.map((m: { path: string }) => m.path)).toContain(
      'blocked/inside.txt',
    );
    expect(recovered.truncated).toBe(false);
  });
});
