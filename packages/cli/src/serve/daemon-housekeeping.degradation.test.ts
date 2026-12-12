/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Split out of daemon-housekeeping.test.ts to keep that file under the
// diff-scoped test-file-size ceiling. Topic: workspace canonical-path
// degradation and the fixed non-UUID debug-stem coverage pin.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import * as housekeepingShared from '@qwen-code/serve/support/utils/housekeeping/shared.js';
import { isHousekeepingDebugLogSessionStem } from '@qwen-code/serve/support/utils/housekeeping/shared.js';
import type { LoadedSettings } from '../config/settings.js';
import { runDaemonHousekeepingPass } from './daemon-housekeeping.js';

const MS_PER_HOUR = 60 * 60 * 1000;
const MS_PER_DAY = 24 * MS_PER_HOUR;

function makeSettings(opts: {
  cleanupPeriodDays?: number;
  openAILoggingDir?: string;
  openAILogRetentionDays?: number;
  workspaceCleanupPeriodDays?: number;
  workspaceOpenAIRetentionDays?: number;
  systemOpenAIRetentionDays?: number;
  isTrusted?: boolean;
}): LoadedSettings {
  const trusted = opts.isTrusted ?? true;
  const effectiveCleanupDays =
    trusted && opts.workspaceCleanupPeriodDays !== undefined
      ? opts.workspaceCleanupPeriodDays
      : opts.cleanupPeriodDays;
  const effectiveOpenAIRetention =
    opts.systemOpenAIRetentionDays ??
    (trusted && opts.workspaceOpenAIRetentionDays !== undefined
      ? opts.workspaceOpenAIRetentionDays
      : opts.openAILogRetentionDays);

  return {
    isTrusted: trusted,
    merged: {
      general:
        effectiveCleanupDays !== undefined
          ? { cleanupPeriodDays: effectiveCleanupDays }
          : {},
      model: {
        ...(opts.openAILoggingDir !== undefined
          ? { openAILoggingDir: opts.openAILoggingDir }
          : {}),
        ...(effectiveOpenAIRetention !== undefined
          ? { openAILogRetentionDays: effectiveOpenAIRetention }
          : {}),
      },
    },
    system: {
      settings: {
        model:
          opts.systemOpenAIRetentionDays !== undefined
            ? { openAILogRetentionDays: opts.systemOpenAIRetentionDays }
            : {},
      },
    },
    user: {
      settings: {
        model:
          opts.openAILogRetentionDays !== undefined
            ? { openAILogRetentionDays: opts.openAILogRetentionDays }
            : {},
      },
    },
    systemDefaults: { settings: { model: {} } },
    workspace: {
      settings: {
        general:
          opts.workspaceCleanupPeriodDays !== undefined
            ? { cleanupPeriodDays: opts.workspaceCleanupPeriodDays }
            : {},
        model:
          opts.workspaceOpenAIRetentionDays !== undefined
            ? { openAILogRetentionDays: opts.workspaceOpenAIRetentionDays }
            : {},
      },
    },
  } as unknown as LoadedSettings;
}

function seedFileWithAge(filePath: string, ageMs: number, body = 'x'): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, body);
  const mtime = new Date(Date.now() - ageMs);
  fs.utimesSync(filePath, mtime, mtime);
}

describe('daemon-housekeeping canonical-path degradation and debug stems', () => {
  let tempRoot: string;
  let fakeQwenDir: string;
  let wsA: string;

  beforeEach(() => {
    tempRoot = fs.realpathSync.native(
      fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-daemon-hk-degrade-')),
    );
    fakeQwenDir = path.join(tempRoot, 'qwen-global');
    wsA = path.join(tempRoot, 'ws-a');
    fs.mkdirSync(fakeQwenDir, { recursive: true });
    fs.mkdirSync(wsA, { recursive: true });
    vi.spyOn(Storage, 'getGlobalQwenDir').mockReturnValue(fakeQwenDir);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  it('degrades an unresolvable workspace canonical path without aborting later workspaces', async () => {
    // The global retention load keys off workspaces[0], so a readable anchor
    // must come first: otherwise the pass exits at the global-settings gate and
    // never reaches the canonical-path window this case is about.
    const wsAnchor = path.join(tempRoot, 'canonical-anchor-ws');
    const wsBad = path.join(tempRoot, 'canonical-throw-ws');
    const wsGood = path.join(tempRoot, 'canonical-ok-ws');
    for (const dir of [wsAnchor, wsBad, wsGood]) {
      fs.mkdirSync(dir, { recursive: true });
    }
    const staleGoodLog = path.join(
      wsGood,
      'logs',
      'openai',
      'openai-2020-01-01T00-00-00.000Z-deadbeef.json',
    );
    seedFileWithAge(staleGoodLog, 45 * MS_PER_DAY, 'stale-good');

    const realCanonicalize = housekeepingShared.canonicalizePath;
    const spy = vi
      .spyOn(housekeepingShared, 'canonicalizePath')
      .mockImplementation((pathname: string) => {
        if (pathname === path.resolve(wsBad)) {
          throw new Error('canonical resolution refused');
        }
        return realCanonicalize(pathname);
      });

    try {
      await runDaemonHousekeepingPass(
        {
          getWorkspaces: () => [
            {
              workspaceCwd: wsAnchor,
              trusted: true,
              sessionRuntimeBaseDir: fakeQwenDir,
            },
            {
              workspaceCwd: wsBad,
              trusted: true,
              sessionRuntimeBaseDir: fakeQwenDir,
            },
            {
              workspaceCwd: wsGood,
              trusted: true,
              sessionRuntimeBaseDir: fakeQwenDir,
            },
          ],
          loadSettings: (cwd) => {
            if (cwd === wsBad) throw new Error('settings unreadable');
            return makeSettings({ openAILogRetentionDays: 30 });
          },
        },
        new AbortController().signal,
      );

      // The unreadable workspace still fails closed for subagents, but its
      // unresolvable canonical path must not abort the later sibling's sweep.
      expect(fs.existsSync(staleGoodLog)).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });

  it('keeps the shared-target fail-closed skip key when the workspace canonical path degrades', async () => {
    // The degradation must still register a skip key that MATCHES a readable
    // sibling's canonical key for the same directory. Three disjoint dirs would
    // not catch a mismatched key, so this arm collides them on one log dir.
    const wsAnchor = path.join(tempRoot, 'degrade-key-anchor');
    const wsBad = path.join(tempRoot, 'degrade-key-bad');
    const wsGood = path.join(tempRoot, 'degrade-key-good');
    for (const dir of [wsAnchor, wsBad, wsGood]) {
      fs.mkdirSync(dir, { recursive: true });
    }
    const sharedLogDir = path.join(wsBad, 'logs', 'openai');
    const staleShared = path.join(
      sharedLogDir,
      'openai-2020-01-01T00-00-00.000Z-deadbeef.json',
    );
    seedFileWithAge(staleShared, 45 * MS_PER_DAY, 'shared-must-survive');

    const realCanonicalize = housekeepingShared.canonicalizePath;
    const spy = vi
      .spyOn(housekeepingShared, 'canonicalizePath')
      .mockImplementation((pathname: string) => {
        if (pathname === path.resolve(wsBad)) {
          throw new Error('canonical resolution refused');
        }
        return realCanonicalize(pathname);
      });

    try {
      await runDaemonHousekeepingPass(
        {
          getWorkspaces: () => [
            {
              workspaceCwd: wsAnchor,
              trusted: true,
              sessionRuntimeBaseDir: fakeQwenDir,
            },
            {
              workspaceCwd: wsBad,
              trusted: true,
              sessionRuntimeBaseDir: fakeQwenDir,
            },
            {
              workspaceCwd: wsGood,
              trusted: true,
              sessionRuntimeBaseDir: fakeQwenDir,
            },
          ],
          loadSettings: (cwd) => {
            if (cwd === wsBad) throw new Error('settings unreadable');
            return makeSettings({
              openAILoggingDir: cwd === wsGood ? sharedLogDir : undefined,
              openAILogRetentionDays: 30,
            });
          },
        },
        new AbortController().signal,
      );

      expect(fs.readFileSync(staleShared, 'utf8')).toBe('shared-must-survive');
    } finally {
      spy.mockRestore();
    }
  });

  it('degrades the deeper log-dir canonicalization too, not just the workspace cwd', async () => {
    // The log dir is deeper than the cwd, so whatever made the cwd
    // canonicalization fail can fail there as well. That call sits inside the
    // realpath catch, and an escaping throw would abort every later workspace.
    // The bad workspace's log dir is deliberately absent so realpath fails and
    // the canonicalize fallback is actually reached.
    const wsAnchor = path.join(tempRoot, 'deep-anchor-ws');
    const wsBad = path.join(tempRoot, 'deep-throw-ws');
    const wsGood = path.join(tempRoot, 'deep-ok-ws');
    for (const dir of [wsAnchor, wsBad, wsGood]) {
      fs.mkdirSync(dir, { recursive: true });
    }
    const staleGoodLog = path.join(
      wsGood,
      'logs',
      'openai',
      'openai-2020-01-01T00-00-00.000Z-deadbeef.json',
    );
    seedFileWithAge(staleGoodLog, 45 * MS_PER_DAY, 'stale-good');

    const badRoot = path.resolve(wsBad);
    const realCanonicalize = housekeepingShared.canonicalizePath;
    const spy = vi
      .spyOn(housekeepingShared, 'canonicalizePath')
      .mockImplementation((pathname: string) => {
        if (pathname === badRoot || pathname.startsWith(badRoot + path.sep)) {
          throw new Error('canonical resolution refused');
        }
        return realCanonicalize(pathname);
      });

    try {
      await runDaemonHousekeepingPass(
        {
          getWorkspaces: () => [
            {
              workspaceCwd: wsAnchor,
              trusted: true,
              sessionRuntimeBaseDir: fakeQwenDir,
            },
            {
              workspaceCwd: wsBad,
              trusted: true,
              sessionRuntimeBaseDir: fakeQwenDir,
            },
            {
              workspaceCwd: wsGood,
              trusted: true,
              sessionRuntimeBaseDir: fakeQwenDir,
            },
          ],
          loadSettings: (cwd) => {
            if (cwd === wsBad) throw new Error('settings unreadable');
            return makeSettings({ openAILogRetentionDays: 30 });
          },
        },
        new AbortController().signal,
      );

      expect(fs.existsSync(staleGoodLog)).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });

  it('sweeps stale fixed non-UUID debug logs and pins every direct-literal stem across cli/core/serve/acp-bridge', async () => {
    const repoRoot = path.resolve(__dirname, '..', '..', '..', '..');
    // Strip comments with a scanner that respects string literals. A line
    // prefix heuristic is not enough in either direction: `'https://x'` on the
    // same line as a real binding would hide that binding, and a multi-line
    // block comment whose body does not start with `*` would be counted as
    // code — and since the housekeeping module's own header comments name
    // every allowed stem, counting comment text makes the pin self-satisfying.
    const stripComments = (src: string): string => {
      let out = '';
      let i = 0;
      while (i < src.length) {
        const c = src[i]!;
        const next = src[i + 1];
        if (c === '/' && next === '/') {
          while (i < src.length && src[i] !== '\n') i++;
          continue;
        }
        if (c === '/' && next === '*') {
          i += 2;
          while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) i++;
          i += 2;
          out += ' ';
          continue;
        }
        if (c === "'" || c === '"' || c === '`') {
          const quote = c;
          out += c;
          i++;
          while (i < src.length) {
            if (src[i] === '\\') {
              out += src.slice(i, i + 2);
              i += 2;
              continue;
            }
            out += src[i];
            if (src[i] === quote) {
              i++;
              break;
            }
            i++;
          }
          continue;
        }
        out += c;
        i++;
      }
      return out;
    };
    const discoveredStems = new Set<string>();
    const walk = (dir: string, into: Set<string>): void => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (
            entry.name === '__tests__' ||
            entry.name === 'node_modules' ||
            entry.name === 'dist'
          ) {
            continue;
          }
          walk(full, into);
          continue;
        }
        if (
          !/\.tsx?$/.test(entry.name) ||
          /\.(test|spec|test-helper)\.tsx?$/.test(entry.name)
        ) {
          continue;
        }
        const src = stripComments(fs.readFileSync(full, 'utf8'));
        for (const m of src.matchAll(
          /sessionIdContext\.run\(\s*['"`]([a-zA-Z0-9_-]+)['"`]/g,
        )) {
          into.add(m[1]!);
        }
        for (const m of src.matchAll(
          /new Config\(\{[^}]*?sessionId:\s*['"`]([a-zA-Z0-9_-]+)['"`]/g,
        )) {
          into.add(m[1]!);
        }
      }
    };
    for (const rel of [
      'packages/cli/src',
      'packages/core/src',
      'packages/serve/src',
      'packages/acp-bridge/src',
    ]) {
      walk(path.join(repoRoot, rel), discoveredStems);
    }

    // Positive control: the scanner must actually find the direct-literal stems.
    expect(discoveredStems.has('workspace-mcp-discovery')).toBe(true);
    expect(discoveredStems.has('mcp-reconnect')).toBe(true);
    expect(discoveredStems.has('daemon-transcript-replay')).toBe(true);
    // Also pin the indirect fallback stem bound via a local variable in acpAgent.ts.
    for (const stem of new Set([...discoveredStems, 'transcript-replay'])) {
      expect(
        isHousekeepingDebugLogSessionStem(stem),
        `fixed non-UUID session stem "${stem}" is missing from PSEUDO_DEBUG_SESSION_STEMS`,
      ).toBe(true);
    }

    // Discriminating fixture, scanned on its own so novel stems do not pollute
    // the allowlist pin above. Each line targets one failure mode of the
    // comment guard.
    const fixtureDir = path.join(tempRoot, 'stem-comment-fixture');
    fs.mkdirSync(fixtureDir, { recursive: true });
    fs.writeFileSync(
      path.join(fixtureDir, 'shapes.ts'),
      [
        "// new Config({ sessionId: 'line-comment-stem' })",
        "/* sessionIdContext.run('single-block-stem') */",
        '/**',
        " * sessionIdContext.run('jsdoc-stem')",
        ' */',
        '/*',
        "sessionIdContext.run('bare-block-stem')",
        '*/',
        "const u = 'https://example.com'; sessionIdContext.run('url-line-stem')",
        'const t = `x`; sessionIdContext.run(`backtick-stem`)',
        '',
      ].join('\n'),
    );
    const fixtureStems = new Set<string>();
    walk(fixtureDir, fixtureStems);
    expect(fixtureStems.has('line-comment-stem')).toBe(false);
    expect(fixtureStems.has('single-block-stem')).toBe(false);
    expect(fixtureStems.has('jsdoc-stem')).toBe(false);
    expect(fixtureStems.has('bare-block-stem')).toBe(false);
    expect(fixtureStems.has('url-line-stem')).toBe(true);
    expect(fixtureStems.has('backtick-stem')).toBe(true);

    const debugDir = path.join(fakeQwenDir, 'debug');
    const staleReconnect = path.join(debugDir, 'mcp-reconnect.txt');
    const staleDaemonReplay = path.join(
      debugDir,
      'daemon-transcript-replay.txt',
    );
    const staleTranscriptReplay = path.join(debugDir, 'transcript-replay.txt');
    const unrelatedNote = path.join(debugDir, 'notes.txt');
    seedFileWithAge(staleReconnect, 45 * MS_PER_DAY, 'stale reconnect log');
    seedFileWithAge(staleDaemonReplay, 45 * MS_PER_DAY, 'stale replay log');
    seedFileWithAge(
      staleTranscriptReplay,
      45 * MS_PER_DAY,
      'stale fallback replay log',
    );
    seedFileWithAge(unrelatedNote, 45 * MS_PER_DAY, 'keep unrelated');

    await runDaemonHousekeepingPass(
      {
        getWorkspaces: () => [
          {
            workspaceCwd: wsA,
            trusted: true,
            sessionRuntimeBaseDir: fakeQwenDir,
          },
        ],
        loadSettings: () => makeSettings({}),
      },
      new AbortController().signal,
    );

    expect(fs.existsSync(staleReconnect)).toBe(false);
    expect(fs.existsSync(staleDaemonReplay)).toBe(false);
    expect(fs.existsSync(staleTranscriptReplay)).toBe(false);
    expect(fs.existsSync(unrelatedNote)).toBe(true);
  });
});
