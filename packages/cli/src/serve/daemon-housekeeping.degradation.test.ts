/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Split out of daemon-housekeeping.test.ts to keep that file under the
// diff-scoped test-file-size ceiling. Topic: workspace canonical-path
// degradation and the fixed non-UUID debug-stem coverage pin.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import ts from 'typescript';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import * as housekeepingShared from '@qwen-code/serve/support/utils/housekeeping/shared.js';
import { isHousekeepingDebugLogSessionStem } from '@qwen-code/serve/support/utils/housekeeping/shared.js';
import type { LoadedSettings } from '@qwen-code/settings/config/settings.js';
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
      // Witness that the spy actually intercepted the production call; if
      // module interception ever stops working these arms would pass vacuously.
      expect(spy).toHaveBeenCalledWith(path.resolve(wsBad));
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
    const wsProbe = path.join(tempRoot, 'degrade-key-probe');
    for (const dir of [wsAnchor, wsBad, wsGood, wsProbe]) {
      fs.mkdirSync(dir, { recursive: true });
    }
    const sharedLogDir = path.join(wsBad, 'logs', 'openai');
    const staleShared = path.join(
      sharedLogDir,
      'openai-2020-01-01T00-00-00.000Z-deadbeef.json',
    );
    seedFileWithAge(staleShared, 45 * MS_PER_DAY, 'shared-must-survive');
    // Positive control: a stale log in the anchor's OWN default dir must be
    // deleted. Without it this arm is a pure survival assertion, which a pass
    // that aborted early — or a resolver that returned no target at all — would
    // also satisfy.
    const staleAnchor = path.join(
      wsAnchor,
      'logs',
      'openai',
      'openai-2020-01-01T00-00-00.000Z-deadbeef.json',
    );
    seedFileWithAge(staleAnchor, 45 * MS_PER_DAY, 'anchor-must-be-swept');
    // Second control, aimed at the SIBLING resolver rather than the pass as a
    // whole: this log lives under wsBad but in a directory that is NOT a
    // registered skip key, and the probe workspace names it directly. Resolving
    // it walks up through wsBad, so if the spy ever intercepted same-module
    // calls the probe would get no target and this log would survive — which
    // the anchor control alone cannot detect, because the anchor's own
    // resolution never touches wsBad.
    const probeLogDir = path.join(wsBad, 'logs', 'openai-extra');
    const staleProbe = path.join(
      probeLogDir,
      'openai-2020-01-01T00-00-00.000Z-deadbeef.json',
    );
    seedFileWithAge(staleProbe, 45 * MS_PER_DAY, 'probe-must-be-swept');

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
            {
              workspaceCwd: wsProbe,
              trusted: true,
              sessionRuntimeBaseDir: fakeQwenDir,
            },
          ],
          loadSettings: (cwd) => {
            if (cwd === wsBad) throw new Error('settings unreadable');
            return makeSettings({
              openAILoggingDir:
                cwd === wsGood
                  ? sharedLogDir
                  : cwd === wsProbe
                    ? probeLogDir
                    : undefined,
              openAILogRetentionDays: 30,
            });
          },
        },
        new AbortController().signal,
      );

      expect(fs.readFileSync(staleShared, 'utf8')).toBe('shared-must-survive');
      expect(fs.existsSync(staleAnchor)).toBe(false);
      expect(fs.existsSync(staleProbe)).toBe(false);
      // Witness that the spy actually intercepted the production call; if
      // module interception ever stops working these arms would pass vacuously.
      expect(spy).toHaveBeenCalledWith(path.resolve(wsBad));
    } finally {
      spy.mockRestore();
    }
  });

  it('canonicalizes the degraded skip key so it still matches a sibling through a symlinked workspace', async () => {
    // Without a symlink in the fixture, nominal === canonical and dropping the
    // canonicalization entirely would still pass. Here the degraded workspace
    // is reached through a symlink while the readable sibling names the REAL
    // path, so only a canonicalized skip key can match.
    const wsAnchor = path.join(tempRoot, 'symlink-key-anchor');
    const realBad = path.join(tempRoot, 'symlink-key-real');
    const wsBad = path.join(tempRoot, 'symlink-key-link');
    const wsGood = path.join(tempRoot, 'symlink-key-good');
    for (const dir of [wsAnchor, realBad, wsGood]) {
      fs.mkdirSync(dir, { recursive: true });
    }
    fs.symlinkSync(realBad, wsBad, 'dir');
    const realLogDir = path.join(realBad, 'logs', 'openai');
    const staleShared = path.join(
      realLogDir,
      'openai-2020-01-01T00-00-00.000Z-deadbeef.json',
    );
    seedFileWithAge(staleShared, 45 * MS_PER_DAY, 'shared-must-survive');
    // Positive control: without a log that MUST be deleted, an early return or
    // a target-less resolver would satisfy the survival assertion on its own.
    const staleAnchor = path.join(
      wsAnchor,
      'logs',
      'openai',
      'openai-2020-01-01T00-00-00.000Z-deadbeef.json',
    );
    seedFileWithAge(staleAnchor, 45 * MS_PER_DAY, 'anchor-must-be-swept');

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
              openAILoggingDir: cwd === wsGood ? realLogDir : undefined,
              openAILogRetentionDays: 30,
            });
          },
        },
        new AbortController().signal,
      );

      expect(fs.readFileSync(staleShared, 'utf8')).toBe('shared-must-survive');
      expect(fs.existsSync(staleAnchor)).toBe(false);
      // Witness that the spy actually intercepted the production call; if
      // module interception ever stops working these arms would pass vacuously.
      expect(spy).toHaveBeenCalledWith(path.resolve(wsBad));
    } finally {
      spy.mockRestore();
    }
  });

  it('canonicalizes the unreadable workspace cwd so a relative log dir collides with the real-path sibling', async () => {
    // No spy here: canonicalization SUCCEEDS, which is the case none of the
    // other arms exercise. The link and its target have DIFFERENT PARENT
    // directories (the depth difference is just one way to get that), so a
    // relative `..` log dir resolves to different directories depending on
    // whether the cwd was canonicalized. Without it the degraded workspace
    // registers a key for an unrelated directory and the real-path sibling
    // sweeps a directory the unreadable workspace also uses.
    // The readable anchor must come first: the global retention load keys off
    // workspaces[0], so putting the unreadable workspace first would exit at
    // that gate instead of reaching this window.
    const wsAnchor = path.join(tempRoot, 'rel-key-anchor');
    const realBad = path.join(tempRoot, 'rel-key-deep', 'nested', 'real-bad');
    const wsBad = path.join(tempRoot, 'rel-key-link');
    const wsGood = path.join(tempRoot, 'rel-key-good');
    for (const dir of [wsAnchor, realBad, wsGood]) {
      fs.mkdirSync(dir, { recursive: true });
    }
    fs.symlinkSync(realBad, wsBad, 'dir');
    // <realBad>/../shared-openai, i.e. one level above the REAL target.
    const collidedDir = path.join(realBad, '..', 'shared-openai');
    const staleShared = path.join(
      collidedDir,
      'openai-2020-01-01T00-00-00.000Z-deadbeef.json',
    );
    seedFileWithAge(staleShared, 45 * MS_PER_DAY, 'shared-must-survive');
    const staleAnchor = path.join(
      wsAnchor,
      'logs',
      'openai',
      'openai-2020-01-01T00-00-00.000Z-deadbeef.json',
    );
    seedFileWithAge(staleAnchor, 45 * MS_PER_DAY, 'anchor-must-be-swept');
    // Second control: a real-path workspace naming a directory that is NOT a
    // skip key must have its stale log deleted, so a pass whose OpenAI phase
    // produced no targets at all cannot satisfy the survival assertion.
    const wsProbe = path.join(tempRoot, 'rel-key-probe');
    fs.mkdirSync(wsProbe, { recursive: true });
    const probeLogDir = path.join(realBad, 'logs', 'openai-extra');
    const staleProbe = path.join(
      probeLogDir,
      'openai-2020-01-01T00-00-00.000Z-deadbeef.json',
    );
    seedFileWithAge(staleProbe, 45 * MS_PER_DAY, 'probe-must-be-swept');
    // Third control: the degraded workspace has a CUSTOM override, so its
    // DEFAULT dir is only protected by the `undefined` member of the dual
    // candidate set. A readable sibling naming that default dir must still be
    // skipped; dropping `undefined` from the set would sweep it.
    const wsDefault = path.join(tempRoot, 'rel-key-default');
    fs.mkdirSync(wsDefault, { recursive: true });
    const defaultLogDir = path.join(realBad, 'logs', 'openai');
    const staleDefault = path.join(
      defaultLogDir,
      'openai-2020-01-01T00-00-00.000Z-deadbeef.json',
    );
    seedFileWithAge(staleDefault, 45 * MS_PER_DAY, 'default-must-survive');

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
            openAILoggingDir: '../shared-openai',
          },
          {
            workspaceCwd: wsGood,
            trusted: true,
            sessionRuntimeBaseDir: fakeQwenDir,
          },
          {
            workspaceCwd: wsProbe,
            trusted: true,
            sessionRuntimeBaseDir: fakeQwenDir,
          },
          {
            workspaceCwd: wsDefault,
            trusted: true,
            sessionRuntimeBaseDir: fakeQwenDir,
          },
        ],
        loadSettings: (cwd) => {
          if (cwd === wsBad) throw new Error('settings unreadable');
          return makeSettings({
            openAILoggingDir:
              cwd === wsGood
                ? collidedDir
                : cwd === wsProbe
                  ? probeLogDir
                  : cwd === wsDefault
                    ? defaultLogDir
                    : undefined,
            openAILogRetentionDays: 30,
          });
        },
      },
      new AbortController().signal,
    );

    expect(fs.readFileSync(staleShared, 'utf8')).toBe('shared-must-survive');
    expect(fs.existsSync(staleAnchor)).toBe(false);
    expect(fs.existsSync(staleProbe)).toBe(false);
    expect(fs.readFileSync(staleDefault, 'utf8')).toBe('default-must-survive');
  });

  it('degrades the deeper log-dir canonicalization too, not just the workspace cwd', async () => {
    // The log dir is deeper than the cwd, so whatever made the cwd
    // canonicalization fail can fail there as well. The spy refuses the bad
    // root and everything under it, so the single guarded canonicalizePath
    // call for the log dir throws too; without its catch the throw would
    // escape the workspace loop and abort every later workspace.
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
      // Witness that the spy actually intercepted the production call; if
      // module interception ever stops working these arms would pass vacuously.
      expect(spy).toHaveBeenCalledWith(path.resolve(wsBad));
    } finally {
      spy.mockRestore();
    }
  });

  it('sweeps stale fixed non-UUID debug logs and pins every direct-literal stem across cli/core/serve/acp-bridge', async () => {
    const repoRoot = path.resolve(__dirname, '..', '..', '..', '..');
    // Walk the AST rather than matching text. Comments are not AST nodes, so a
    // commented-out binding cannot satisfy the pin. A hand-written comment
    // stripper mis-classifies regex literals containing quotes or backticks,
    // `\//` idioms and nested template interpolation; the fixture synthesizes
    // all three, and nested interpolation also occurs in the parsed corpus.
    // The AST is immune to them by construction. It also sees `sessionId`
    // behind a nested object literal, which a `[^}]*?` text pattern cannot.
    const spreadPremiseViolations = new Set<string>();
    const collectStems = (
      file: string,
      into: Set<string>,
      violations: Set<string>,
    ): void => {
      const text = fs.readFileSync(file, 'utf8');
      // Cheap pre-filter: only a handful of files can contain a binding, and
      // parsing every source file would dominate this test's time budget. The
      // needles omit the call parenthesis so an explicit type argument
      // (`sessionIdContext.run<void>(…)`) does not slip through.
      if (
        !text.includes('sessionIdContext.run') &&
        !text.includes('new Config')
      ) {
        return;
      }
      const sf = ts.createSourceFile(
        file,
        text,
        ts.ScriptTarget.Latest,
        false,
        file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
      );
      const literal = (node: ts.Node): string | undefined =>
        ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)
          ? node.text
          : undefined;
      const visit = (node: ts.Node): void => {
        if (
          ts.isCallExpression(node) &&
          ts.isPropertyAccessExpression(node.expression) &&
          ts.isIdentifier(node.expression.expression) &&
          node.expression.expression.text === 'sessionIdContext' &&
          node.expression.name.text === 'run'
        ) {
          const arg = node.arguments[0];
          const value = arg && literal(arg);
          if (value !== undefined) into.add(value);
        }
        if (
          ts.isNewExpression(node) &&
          ts.isIdentifier(node.expression) &&
          node.expression.text === 'Config'
        ) {
          const arg = node.arguments?.[0];
          if (arg && ts.isObjectLiteralExpression(arg)) {
            // A fixed sessionId reachable through a spread is a leak the
            // collector cannot see. Only a NON-stem literal counts: a valid
            // UUID is swept normally, so flagging it would be a false alarm.
            const flagsFixedSessionId = (
              obj: ts.ObjectLiteralExpression,
            ): string | undefined => {
              for (const p of obj.properties) {
                if (!ts.isPropertyAssignment(p)) continue;
                const pn = ts.isIdentifier(p.name)
                  ? p.name.text
                  : ts.isStringLiteral(p.name)
                    ? p.name.text
                    : undefined;
                if (pn !== 'sessionId') continue;
                const v = literal(p.initializer);
                if (v !== undefined && !isHousekeepingDebugLogSessionStem(v)) {
                  return v;
                }
              }
              return undefined;
            };
            const declarationsOf = (name: string): ts.VariableDeclaration[] => {
              const found: ts.VariableDeclaration[] = [];
              const scan = (n: ts.Node): void => {
                if (
                  ts.isVariableDeclaration(n) &&
                  ts.isIdentifier(n.name) &&
                  n.name.text === name
                ) {
                  found.push(n);
                }
                ts.forEachChild(n, scan);
              };
              scan(sf);
              return found;
            };
            for (const prop of arg.properties) {
              if (ts.isSpreadAssignment(prop)) {
                // The collector does not resolve spreads. Rather than freezing
                // that limitation as an invariant, pin its PREMISE: no source
                // spread into a Config literal here may carry a fixed sessionId,
                // so the premise going false turns this red instead of silently
                // leaving a leak uncovered.
                const unwrap = (e: ts.Expression): ts.Expression => {
                  let cur = e;
                  while (ts.isParenthesizedExpression(cur))
                    cur = cur.expression;
                  return cur;
                };
                const spreadExpr = unwrap(prop.expression);
                // Label each branch so a fixture can prove BOTH were inspected;
                // a shared label would let dropping one branch stay green.
                const sources: Array<{ expr: ts.Expression; label: string }> =
                  ts.isConditionalExpression(spreadExpr)
                    ? [
                        {
                          expr: unwrap(spreadExpr.whenTrue),
                          label: 'inline-spread-true',
                        },
                        {
                          expr: unwrap(spreadExpr.whenFalse),
                          label: 'inline-spread-false',
                        },
                      ]
                    : [{ expr: spreadExpr, label: 'inline-spread' }];
                for (const { expr: source, label } of sources) {
                  if (ts.isObjectLiteralExpression(source)) {
                    const stem = flagsFixedSessionId(source);
                    if (stem !== undefined) {
                      // Carry the stem so a fixture can bind a label to the
                      // exact payload that produced it; a label alone could be
                      // satisfied by inspecting the same branch twice.
                      violations.add(`${file}:${label}:${stem}`);
                    }
                    continue;
                  }
                  if (!ts.isIdentifier(source)) continue;
                  for (const decl of declarationsOf(source.text)) {
                    if (
                      !decl.initializer ||
                      !ts.isObjectLiteralExpression(decl.initializer)
                    ) {
                      continue;
                    }
                    const stem = flagsFixedSessionId(decl.initializer);
                    if (stem !== undefined) {
                      violations.add(`${file}:${source.text}:${stem}`);
                    }
                  }
                }
                continue;
              }
              if (!ts.isPropertyAssignment(prop)) continue;
              const name = ts.isIdentifier(prop.name)
                ? prop.name.text
                : ts.isStringLiteral(prop.name)
                  ? prop.name.text
                  : undefined;
              if (name !== 'sessionId') continue;
              const value = literal(prop.initializer);
              if (value !== undefined) into.add(value);
            }
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(sf);
    };
    const discoveredStems = new Set<string>();
    const walk = (
      dir: string,
      into: Set<string>,
      violations: Set<string>,
    ): void => {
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
          walk(full, into, violations);
          continue;
        }
        if (
          !/\.tsx?$/.test(entry.name) ||
          /\.(test|spec|test-helper)\.tsx?$/.test(entry.name)
        ) {
          continue;
        }
        collectStems(full, into, violations);
      }
    };
    for (const rel of [
      'packages/cli/src',
      'packages/core/src',
      'packages/serve/src',
      'packages/acp-bridge/src',
    ]) {
      walk(path.join(repoRoot, rel), discoveredStems, spreadPremiseViolations);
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
    // The premise the spread limitation rests on, checked against the corpus
    // rather than asserted as a permanent limitation.
    expect([...spreadPremiseViolations]).toEqual([]);

    // Discriminating fixture, scanned on its own so novel stems do not pollute
    // the allowlist pin above. Each line targets one failure mode a text-based
    // comment guard has on the real corpus.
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
        // Quote and backtick inside a regex character class: a text scanner
        // enters a false string state here and stops stripping comments.
        'const cls = /[ \t(){};|*?$`\'"#&<>!~,]/;',
        "sessionIdContext.run('regex-class-stem')",
        "// sessionIdContext.run('comment-after-regex-class')",
        // `\//` idiom: a text scanner sees `//` and drops the rest of the line.
        'const refs = /^refs\\//i;',
        "sessionIdContext.run('escaped-slash-stem')",
        // Nested template interpolation: a text scanner closes the outer
        // template at the inner backtick and inverts parity from there on.
        "const nested = `${1 ? `inner` : ''}`;",
        'sessionIdContext.run(`nested-tick-stem`)',
        "// sessionIdContext.run('comment-after-nested-tick')",
        // sessionId behind a nested object literal: `[^}]*?` cannot reach it.
        "new Config({ storage: { a: 1 }, sessionId: 'nested-object-stem' })",
        // Quoted property name and a backtick initializer.
        "new Config({ 'sessionId': `quoted-key-stem` })",
        // Binding-like text inside a string literal is not a binding.
        'const doc = "sessionIdContext.run(\'inside-string-stem\')";',
        // Documents current collector behaviour, not an invariant: it reads
        // direct property assignments, so a spread-carried stem is not
        // discovered. Implementing spread resolution should flip this line.
        // The corpus premise that makes the gap harmless is asserted separately.
        "const SPREAD_SRC = { sessionId: 'spread-carried-stem' };",
        'new Config({ ...SPREAD_SRC })',
        // Premise positive controls for the shapes the corpus actually contains:
        // a declaration inside a function body, and an inline conditional spread.
        'function makeNested() {',
        "  const nestedSpread = { sessionId: 'nested-spread-stem' };",
        '  return new Config({ ...nestedSpread });',
        '}',
        "new Config({ ...(1 ? { sessionId: 'inline-spread-stem' } : {}) })",
        // The ELSE branch must be inspected too: both corpus conditional
        // spreads put their payload in whenTrue, so without this the whenFalse
        // branch could be dropped unnoticed.
        "new Config({ ...(0 ? {} : { sessionId: 'else-spread-stem' }) })",
        // A quoted property name inside a spread SOURCE (the direct-property
        // quoted-key case above goes through a different branch).
        "const QUOTED_SRC = { 'sessionId': 'quoted-spread-stem' };",
        'new Config({ ...QUOTED_SRC })',
        // Non-conditional inline object spread: a distinct arm from the
        // conditional one, and the only user of the plain inline label.
        "new Config({ ...{ sessionId: 'plain-inline-stem' } })",
        // Parenthesised BRANCH payload, so unwrap is exercised on a branch
        // and not only on the spread expression itself.
        "new Config({ ...(1 ? ({ sessionId: 'paren-branch-stem' }) : {}) })",
        // Declaration AFTER the spread: resolution is not forward-only.
        'new Config({ ...LATE_SRC })',
        "const LATE_SRC = { sessionId: 'late-decl-stem' };",
        // A valid UUID spread is NOT a violation: it is swept normally.
        "const UUID_SRC = { sessionId: '11111111-1111-4111-8111-111111111111' };",
        'new Config({ ...UUID_SRC })',
        '',
      ].join('\n'),
    );
    // Separate file: its ONLY binding carries an explicit type argument, so a
    // pre-filter needle that includes the call parenthesis would skip the whole
    // file and silently lose the stem.
    fs.writeFileSync(
      path.join(fixtureDir, 'type-args.ts'),
      "sessionIdContext.run<void>('type-arg-stem', async () => {});\n",
    );
    const fixtureStems = new Set<string>();
    const fixtureViolations = new Set<string>();
    walk(fixtureDir, fixtureStems, fixtureViolations);
    // Positive control for the RECORDING MECHANISM: the fixture spreads a fixed
    // stem into a Config literal, so the scanner MUST record it. Without this the
    // recording statements could be deleted and every arm would stay green. (The
    // presence of the corpus assertion itself is not self-testable.)
    expect(fixtureViolations.size).toBeGreaterThan(0);
    expect(
      [...fixtureViolations].some((v) =>
        v.endsWith(':SPREAD_SRC:spread-carried-stem'),
      ),
    ).toBe(true);
    expect(
      [...fixtureViolations].some((v) =>
        v.endsWith(':nestedSpread:nested-spread-stem'),
      ),
    ).toBe(true);
    expect(
      [...fixtureViolations].some((v) =>
        v.endsWith(':inline-spread-true:inline-spread-stem'),
      ),
    ).toBe(true);
    expect(
      [...fixtureViolations].some((v) =>
        v.endsWith(':inline-spread-false:else-spread-stem'),
      ),
    ).toBe(true);
    expect(
      [...fixtureViolations].some((v) =>
        v.endsWith(':QUOTED_SRC:quoted-spread-stem'),
      ),
    ).toBe(true);
    expect(
      [...fixtureViolations].some((v) =>
        v.endsWith(':inline-spread:plain-inline-stem'),
      ),
    ).toBe(true);
    expect(
      [...fixtureViolations].some((v) =>
        v.endsWith(':inline-spread-true:paren-branch-stem'),
      ),
    ).toBe(true);
    expect(
      [...fixtureViolations].some((v) =>
        v.endsWith(':LATE_SRC:late-decl-stem'),
      ),
    ).toBe(true);
    // A valid UUID is swept normally, so it must not be flagged.
    expect([...fixtureViolations].some((v) => v.includes(':UUID_SRC:'))).toBe(
      false,
    );
    expect(fixtureStems.has('type-arg-stem')).toBe(true);
    expect(fixtureStems.has('line-comment-stem')).toBe(false);
    expect(fixtureStems.has('single-block-stem')).toBe(false);
    expect(fixtureStems.has('jsdoc-stem')).toBe(false);
    expect(fixtureStems.has('bare-block-stem')).toBe(false);
    expect(fixtureStems.has('comment-after-regex-class')).toBe(false);
    expect(fixtureStems.has('comment-after-nested-tick')).toBe(false);
    expect(fixtureStems.has('url-line-stem')).toBe(true);
    expect(fixtureStems.has('backtick-stem')).toBe(true);
    expect(fixtureStems.has('regex-class-stem')).toBe(true);
    expect(fixtureStems.has('escaped-slash-stem')).toBe(true);
    expect(fixtureStems.has('nested-tick-stem')).toBe(true);
    expect(fixtureStems.has('nested-object-stem')).toBe(true);
    expect(fixtureStems.has('quoted-key-stem')).toBe(true);
    expect(fixtureStems.has('inside-string-stem')).toBe(false);
    expect(fixtureStems.has('spread-carried-stem')).toBe(false);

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
