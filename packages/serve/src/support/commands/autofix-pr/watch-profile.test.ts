/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  MAX_INSTRUCTIONS_CHARS,
  MAX_PUSHES,
  readState,
  stateDefect,
  writeState,
  type AutofixPrState,
} from './state.js';
import {
  buildAutoCompressSignal,
  classifyKnownCiNoise,
  DEFAULT_AUTO_COMPRESS_CONTEXT_RATIO,
  isProactiveAuditDue,
  loadWatchProfile,
  MAX_AUTO_COMPRESS_CONTEXT_RATIO,
  MAX_MAX_PUSHES,
  MIN_AUTO_COMPRESS_CONTEXT_RATIO,
  parseBoundedContextRatio,
  parseBoundedMaxPushes,
  resolveAuditOnStart,
  resolveEffectiveMaxPushes,
  sanitizeDefaultInstructions,
  sanitizeTrustedBotReportMarkers,
} from './watch-profile.js';

const HEAD = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

const temps: string[] = [];
function makeTmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

afterEach(() => {
  while (temps.length > 0) {
    rmSync(temps.pop()!, { recursive: true, force: true });
  }
});

describe('loadWatchProfile & bounds validation', () => {
  it('returns backward-compatible defaults when settings.json is absent or malformed', () => {
    const qwenHome = makeTmp('qwen-profile-empty-');
    const empty = loadWatchProfile({ QWEN_HOME: qwenHome });
    expect(empty).toMatchObject({
      defaultInstructions: '',
      auditOnStart: false,
      maxPushes: MAX_PUSHES,
      autoCompressContextRatio: DEFAULT_AUTO_COMPRESS_CONTEXT_RATIO,
      trustedBotReportMarkers: [],
      configured: {
        defaultInstructions: false,
        auditOnStart: false,
        maxPushes: false,
        autoCompressContextRatio: false,
        trustedBotReportMarkers: false,
      },
    });

    writeFileSync(join(qwenHome, 'settings.json'), '{not valid json', 'utf8');
    expect(loadWatchProfile({ QWEN_HOME: qwenHome }).maxPushes).toBe(
      MAX_PUSHES,
    );

    // Symlinked settings.json is followed (common dotfiles/stow setups) while
    // retaining non-blocking open + regular-file verification.
    const symHome = makeTmp('qwen-profile-sym-');
    const target = join(symHome, 'target.json');
    writeFileSync(
      target,
      JSON.stringify({ autofixPr: { maxPushes: 50 } }),
      'utf8',
    );
    symlinkSync(target, join(symHome, 'settings.json'));
    expect(loadWatchProfile({ QWEN_HOME: symHome }).maxPushes).toBe(50);
  });

  it('parses JSONC settings.json autofixPr block and overlays QWEN_AUTOFIX_PR_* env vars', () => {
    const qwenHome = makeTmp('qwen-profile-cfg-');
    writeFileSync(
      join(qwenHome, 'settings.json'),
      `{
        // operator autofix-pr profile
        "autofixPr": {
          "defaultInstructions": "Run unit tests\\n\\tand check diff.",
          "auditOnStart": true,
          "maxPushes": 35,
          "autoCompressContextRatio": 0.7,
          "trustedBotReportMarkers": ["<!-- acme-verify", "<!-- acme-verify", "x"]
        }
      }`,
      'utf8',
    );
    const fromFile = loadWatchProfile({ QWEN_HOME: qwenHome });
    expect(fromFile.defaultInstructions).toBe('Run unit tests and check diff.');
    expect(fromFile.auditOnStart).toBe(true);
    expect(fromFile.maxPushes).toBe(35);
    expect(fromFile.autoCompressContextRatio).toBe(0.7);
    expect(fromFile.trustedBotReportMarkers).toEqual(['<!-- acme-verify']);
    expect(fromFile.configured.maxPushes).toBe(true);
    expect(fromFile.envOverrides.maxPushes).toBe(false);

    const withEnv = loadWatchProfile({
      QWEN_HOME: qwenHome,
      QWEN_AUTOFIX_PR_DEFAULT_INSTRUCTIONS: 'Env instructions',
      QWEN_AUTOFIX_PR_AUDIT_ON_START: 'false',
      QWEN_AUTOFIX_PR_MAX_PUSHES: '50',
      QWEN_AUTOFIX_PR_AUTO_COMPRESS_CONTEXT_RATIO: '0.55',
      QWEN_AUTOFIX_PR_TRUSTED_BOT_REPORT_MARKERS:
        '<!-- env-marker-1, <!-- env-marker-2',
    });
    expect(withEnv.defaultInstructions).toBe('Env instructions');
    expect(withEnv.auditOnStart).toBe(false);
    expect(withEnv.maxPushes).toBe(50);
    expect(withEnv.autoCompressContextRatio).toBe(0.55);
    expect(withEnv.trustedBotReportMarkers).toEqual([
      '<!-- env-marker-1',
      '<!-- env-marker-2',
    ]);
    expect(withEnv.envOverrides).toEqual({
      defaultInstructions: true,
      auditOnStart: true,
      maxPushes: true,
      autoCompressContextRatio: true,
      trustedBotReportMarkers: true,
    });
  });

  it('enforces safe bounds for maxPushes, context ratio, instructions, and markers', () => {
    expect(parseBoundedMaxPushes(0)).toBeUndefined();
    expect(parseBoundedMaxPushes(-5)).toBeUndefined();
    expect(parseBoundedMaxPushes(1.5)).toBeUndefined();
    expect(parseBoundedMaxPushes('abc')).toBeUndefined();
    expect(parseBoundedMaxPushes(1)).toBe(1);
    expect(parseBoundedMaxPushes(42)).toBe(42);
    expect(parseBoundedMaxPushes(999)).toBe(MAX_MAX_PUSHES);

    expect(parseBoundedContextRatio(0)).toBeUndefined();
    expect(parseBoundedContextRatio(1)).toBeUndefined();
    expect(parseBoundedContextRatio(-0.2)).toBeUndefined();
    expect(parseBoundedContextRatio(1.5)).toBeUndefined();
    expect(parseBoundedContextRatio(0.05)).toBe(
      MIN_AUTO_COMPRESS_CONTEXT_RATIO,
    );
    expect(parseBoundedContextRatio(0.99)).toBe(
      MAX_AUTO_COMPRESS_CONTEXT_RATIO,
    );
    expect(parseBoundedContextRatio('0.65')).toBe(0.65);

    const longInstr = `hello\u200B\n\tworld ${'x'.repeat(MAX_INSTRUCTIONS_CHARS + 50)}`;
    const sanitized = sanitizeDefaultInstructions(longInstr);
    expect(sanitized.length).toBeLessThanOrEqual(MAX_INSTRUCTIONS_CHARS);
    expect(/[\p{Cc}\p{Cf}\u2028\u2029]/u.test(sanitized)).toBe(false);

    expect(
      sanitizeTrustedBotReportMarkers(['abc', '<!-- ok-1', '<!-- OK-1']),
    ).toEqual(['<!-- ok-1']);
  });

  it('applies precedence env > state > settings.json > default for maxPushes and auditOnStart', () => {
    const qwenHome = makeTmp('qwen-profile-prec-');
    writeFileSync(
      join(qwenHome, 'settings.json'),
      JSON.stringify({ autofixPr: { maxPushes: 30, auditOnStart: true } }),
      'utf8',
    );
    const fileProfile = loadWatchProfile({ QWEN_HOME: qwenHome });
    expect(resolveEffectiveMaxPushes(undefined, fileProfile)).toBe(30);
    expect(resolveEffectiveMaxPushes({ maxPushes: 45 }, fileProfile)).toBe(45);
    expect(resolveAuditOnStart(undefined, fileProfile)).toBe(true);
    expect(resolveAuditOnStart({ auditOnStart: false }, fileProfile)).toBe(
      false,
    );

    const envProfile = loadWatchProfile({
      QWEN_HOME: qwenHome,
      QWEN_AUTOFIX_PR_MAX_PUSHES: '60',
      QWEN_AUTOFIX_PR_AUDIT_ON_START: '0',
    });
    expect(resolveEffectiveMaxPushes({ maxPushes: 45 }, envProfile)).toBe(60);
    expect(resolveAuditOnStart({ auditOnStart: true }, envProfile)).toBe(false);
  });
});

describe('proactiveAuditDue, classifyKnownCiNoise & buildAutoCompressSignal', () => {
  it('signals proactiveAuditDue only on a fresh wait round when auditOnStart is enabled', () => {
    const qwenHome = makeTmp('qwen-audit-');
    const profileOn = loadWatchProfile({
      QWEN_HOME: qwenHome,
      QWEN_AUTOFIX_PR_AUDIT_ON_START: 'true',
    });
    const profileOff = loadWatchProfile({ QWEN_HOME: qwenHome });
    const freshState = {
      pushCount: 0,
      pushedShas: [],
      handledCommentIds: [],
    };

    expect(isProactiveAuditDue(freshState, { action: 'wait' }, profileOn)).toBe(
      true,
    );
    expect(
      isProactiveAuditDue(freshState, { action: 'wait' }, profileOff),
    ).toBe(false);
    // Not due if external CI/comment already needs fixing or snapshot lags.
    expect(isProactiveAuditDue(freshState, { action: 'fix' }, profileOn)).toBe(
      false,
    );
    expect(
      isProactiveAuditDue(
        freshState,
        { action: 'wait', lagging: true },
        profileOn,
      ),
    ).toBe(false);
    // Not due after a push, summary, or handled comment.
    expect(
      isProactiveAuditDue(
        { ...freshState, pushCount: 1, pushedShas: [HEAD] },
        { action: 'wait' },
        profileOn,
      ),
    ).toBe(false);
    expect(
      isProactiveAuditDue(
        { ...freshState, summarizedSha: HEAD },
        { action: 'wait' },
        profileOn,
      ),
    ).toBe(false);
    expect(
      isProactiveAuditDue(
        { ...freshState, handledCommentIds: ['IC_1'] },
        { action: 'wait' },
        profileOn,
      ),
    ).toBe(false);
  });

  it('classifies Check lint gate freshness, Host load gate, and runner disconnects from check names or logs', () => {
    const dir = makeTmp('qwen-cilog-');
    const lintLog = join(dir, '101.log');
    const loadLog = join(dir, '102.log');
    const normalLog = join(dir, '103.log');
    writeFileSync(
      lintLog,
      'Step: Check lint gate freshness\nError: branch lint gate is behind main\n',
      'utf8',
    );
    writeFileSync(
      loadLog,
      'Step: Host load gate\nHost load 24.5 exceeds threshold, aborting shard\n',
      'utf8',
    );
    writeFileSync(normalLog, 'AssertionError: expected 1 to be 2\n', 'utf8');

    const hints = classifyKnownCiNoise(
      [
        { type: 'ci_failed', check: 'Lint & Static', runId: 101 },
        { type: 'ci_failed', check: 'Unit Tests (Linux, 1/2)', runId: 102 },
        { type: 'ci_failed', check: 'Unit Tests (Linux, 2/2)', runId: 103 },
        { type: 'ci_failed', check: 'Check lint gate freshness', runId: null },
        { type: 'ci_failed', check: 'Host load gate', runId: null },
      ],
      {
        '101': { status: 'ok', path: lintLog },
        '102': { status: 'ok', path: loadLog },
        '103': { status: 'ok', path: normalLog },
      },
    );

    expect(hints.map((h) => [h.check, h.kind, h.recommendation])).toEqual([
      ['Lint & Static', 'lint_gate_freshness', 'merge_base'],
      ['Unit Tests (Linux, 1/2)', 'host_load_gate', 'rerun_or_wait'],
      ['Check lint gate freshness', 'lint_gate_freshness', 'merge_base'],
      ['Host load gate', 'host_load_gate', 'rerun_or_wait'],
    ]);

    // Multi-job ci-log with `${jobName}\t` prefixes must NOT cross-contaminate sibling jobs.
    const multiJobLog = join(dir, '200.log');
    writeFileSync(
      multiJobLog,
      [
        'Unit Tests (shard 1)\tStep: Host load gate exceeded',
        'Unit Tests (shard 2)\tAssertionError: expected true to be false',
      ].join('\n'),
      'utf8',
    );
    const multiHints = classifyKnownCiNoise(
      [
        { type: 'ci_failed', check: 'Unit Tests (shard 1)', runId: 200 },
        { type: 'ci_failed', check: 'Unit Tests (shard 2)', runId: 200 },
      ],
      { '200': { status: 'ok', path: multiJobLog } },
    );
    expect(multiHints.map((h) => [h.check, h.kind])).toEqual([
      ['Unit Tests (shard 1)', 'host_load_gate'],
    ]);

    // Per-job byte budgeting: a noisy first job must still be scanned when
    // later jobs fill more than the 64 KB global window.
    const bigMultiLog = join(dir, '201.log');
    const laterJobLines = Array.from(
      { length: 1_600 },
      (_, i) => `Unit Tests (shard 2)\tlog line ${i} ${'x'.repeat(40)}`,
    );
    writeFileSync(
      bigMultiLog,
      ['Unit Tests (shard 1)\tNo space left on device', ...laterJobLines].join(
        '\n',
      ),
      'utf8',
    );
    const bigHints = classifyKnownCiNoise(
      [
        { type: 'ci_failed', check: 'Unit Tests (shard 1)', runId: 201 },
        { type: 'ci_failed', check: 'Unit Tests (shard 2)', runId: 201 },
      ],
      { '201': { status: 'ok', path: bigMultiLog } },
    );
    expect(bigHints.map((h) => [h.check, h.kind])).toEqual([
      ['Unit Tests (shard 1)', 'runner_infra'],
    ]);
  });

  it('emits autoCompressRecommended threshold and flips recommended when contextRatio reaches threshold', () => {
    const qwenHome = makeTmp('qwen-compress-');
    const profile = loadWatchProfile({
      QWEN_HOME: qwenHome,
      QWEN_AUTOFIX_PR_AUTO_COMPRESS_CONTEXT_RATIO: '0.6',
    });
    expect(buildAutoCompressSignal(profile, undefined, {})).toMatchObject({
      threshold: 0.6,
      recommended: false,
    });
    expect(buildAutoCompressSignal(profile, 0.59, {})).toMatchObject({
      threshold: 0.6,
      recommended: false,
      contextRatio: 0.59,
    });
    expect(buildAutoCompressSignal(profile, 0.65, {})).toMatchObject({
      threshold: 0.6,
      recommended: true,
      contextRatio: 0.65,
    });
    expect(
      buildAutoCompressSignal(profile, undefined, {
        QWEN_AUTOFIX_PR_CONTEXT_RATIO: '0.72',
      }),
    ).toMatchObject({
      threshold: 0.6,
      recommended: true,
      contextRatio: 0.72,
    });
  });

  it('validates and round-trips new optional AutofixPrState fields in state.ts', () => {
    const dir = makeTmp('qwen-state-s2-');
    mkdirSync(dir, { recursive: true });
    const statePath = join(dir, 'state.json');
    const valid: AutofixPrState = {
      version: 1,
      host: 'github.com',
      owner: 'o',
      repo: 'r',
      prNumber: 7,
      branch: 'qwen-autofix/pr-7',
      headRefName: 'feat/x',
      baseRefName: 'main',
      remote: 'origin',
      pushTarget: 'origin',
      viewer: 'alice',
      prAuthor: 'owner',
      sessionId: 'sess-1',
      worktreePath: '/tmp/wt',
      lastKnownHeadSha: HEAD,
      pushedShas: [],
      handledCommentIds: [],
      postedCommentIds: [],
      commentRevisions: { IC_verify: '2026-12-15T01:00:00Z:abcdef0123456789' },
      auditOnStart: true,
      maxPushes: 35,
    };
    writeState(statePath, valid);
    expect(readState(statePath)).toEqual(valid);

    expect(
      stateDefect({ ...valid, commentRevisions: { IC_1: 123 } as never }),
    ).toBe('commentRevisions');
    expect(stateDefect({ ...valid, auditOnStart: 'yes' as never })).toBe(
      'auditOnStart',
    );
    expect(stateDefect({ ...valid, strict: 'true' as never })).toBe('strict');
    expect(stateDefect({ ...valid, maxPushes: 0 })).toBe('maxPushes');
    expect(stateDefect({ ...valid, maxPushes: 2.5 })).toBe('maxPushes');
  });
});
