/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { findRecordedModel } from '../legacy-providers.js';
import { createModelLookup } from '../legacy-settings-keys.js';
import {
  filterMergedSessions,
  listMergedSessions,
  materializeCatalogItem,
  materializeLegacySessionById,
  materializeLegacySessionByTarget,
  parseMigrationIntent,
  prepareLegacyTranscripts,
  probeFirstRecordCwd,
} from './index.js';
import { resolveProjectTranscriptDirs } from './legacy-paths.js';

function writeSampleLegacySession(
  filePath: string,
  sessionId: string,
  cwd: string,
  text: string,
  mtime: Date,
  padBytes = 0,
): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const rec = {
    uuid: `u-${sessionId}`,
    parentUuid: null,
    sessionId,
    cwd,
    gitBranch: 'feat/demo',
    timestamp: mtime.toISOString(),
    type: 'user',
    message: {
      role: 'user',
      parts: [{ text: padBytes > 0 ? text + 'x'.repeat(padBytes) : text }],
    },
  };
  fs.writeFileSync(filePath, JSON.stringify(rec) + '\n', 'utf8');
  fs.utimesSync(filePath, mtime, mtime);
}

describe('prepareLegacyTranscripts & on-demand catalog', () => {
  let tmpDir: string;
  let configHome: string;
  let projectCwd: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-legacy-prep-'));
    configHome = path.join(tmpDir, 'qwen-home');
    projectCwd = path.join(tmpDir, 'foo-bar');
    fs.mkdirSync(projectCwd, { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('only triggers startup migration on explicit --resume or --continue', () => {
    const id = '11111111-1111-1111-1111-111111111111';
    expect(parseMigrationIntent(['--resume', id])).toEqual({
      kind: 'resume-id',
      sessionId: id,
    });
    expect(parseMigrationIntent([`--resume=${id}`])).toEqual({
      kind: 'resume-id',
      sessionId: id,
    });
    expect(parseMigrationIntent(['--resume', 'My Custom Title'])).toEqual({
      kind: 'resume-title',
      query: 'My Custom Title',
    });
    expect(parseMigrationIntent(['--continue'])).toEqual({ kind: 'continue' });
    expect(parseMigrationIntent([])).toEqual({ kind: 'none' });
    expect(parseMigrationIntent(['-p', 'hello'])).toEqual({ kind: 'none' });
    expect(parseMigrationIntent(['--version'])).toEqual({ kind: 'none' });
  });

  it('does ZERO conversion on normal startup while aligning QWEN_HOME', () => {
    const dirs = resolveProjectTranscriptDirs(configHome, projectCwd);
    const id = '11111111-1111-1111-1111-111111111111';
    writeSampleLegacySession(
      path.join(dirs.legacyChatsDir, `${id}.jsonl`),
      id,
      projectCwd,
      'should not auto migrate',
      new Date('2026-11-29T10:00:00Z'),
    );

    const env: NodeJS.ProcessEnv = { QWEN_HOME: configHome };
    const summary = prepareLegacyTranscripts({
      argv: [],
      cwd: projectCwd,
      env,
    });

    expect(summary).toEqual({
      intent: 'none',
      migratedCount: 0,
      skippedCount: 0,
    });
    expect(env['QWEN_CONFIG_DIR']).toBe(path.resolve(configHome));
    expect(
      fs.existsSync(path.join(dirs.harnessProjectDir, `${id}.jsonl`)),
    ).toBe(false);
  });

  it('lists Harness and Legacy sessions read-only, deduplicates, filters by search, and converts only on demand', () => {
    const siblingCwd = path.join(tmpDir, 'foo_bar');
    fs.mkdirSync(siblingCwd, { recursive: true });
    const dirs = resolveProjectTranscriptDirs(configHome, projectCwd);

    const legacyId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
    const foreignId = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
    const harnessId = 'cccccccc-cccc-cccc-cccc-cccccccccccc';

    const legacyPath = path.join(dirs.legacyChatsDir, `${legacyId}.jsonl`);
    writeSampleLegacySession(
      legacyPath,
      legacyId,
      projectCwd,
      'Fix auth bug in login',
      new Date('2026-11-29T10:00:00Z'),
    );
    fs.writeFileSync(
      path.join(dirs.legacyChatsDir, `${legacyId}.title.json`),
      JSON.stringify({
        version: 1,
        displayName: 'Auth Login Fix',
        source: 'manual',
      }),
      'utf8',
    );

    // Foreign colliding cwd (with >12 KiB first line) must be excluded
    const foreignPath = path.join(dirs.legacyChatsDir, `${foreignId}.jsonl`);
    writeSampleLegacySession(
      foreignPath,
      foreignId,
      siblingCwd,
      'foreign session',
      new Date('2026-11-29T12:00:00Z'),
      12_000,
    );
    expect(probeFirstRecordCwd(foreignPath)).toEqual({
      kind: 'cwd',
      cwd: siblingCwd,
    });
    expect(probeFirstRecordCwd(foreignPath, 4096)).toEqual({
      kind: 'unreadable',
    });

    // Harness native session
    fs.mkdirSync(dirs.harnessProjectDir, { recursive: true });
    const harnessPath = path.join(dirs.harnessProjectDir, `${harnessId}.jsonl`);
    fs.writeFileSync(
      harnessPath,
      [
        JSON.stringify({
          type: 'user',
          uuid: 'hu1',
          parentUuid: null,
          isSidechain: false,
          userType: 'external',
          cwd: projectCwd,
          sessionId: harnessId,
          version: '1.0.0',
          timestamp: '2026-11-30T10:00:00Z',
          message: { role: 'user', content: 'Refactor router' },
        }),
        JSON.stringify({
          type: 'custom-title',
          sessionId: harnessId,
          customTitle: 'Router Refactor',
        }),
      ].join('\n') + '\n',
      'utf8',
    );

    const items = listMergedSessions({
      argv: [],
      cwd: projectCwd,
      env: { QWEN_HOME: configHome, QWEN_CONFIG_DIR: configHome },
    });

    // Pure read-only: legacy file was NOT converted yet
    expect(
      fs.existsSync(path.join(dirs.harnessProjectDir, `${legacyId}.jsonl`)),
    ).toBe(false);
    expect(items.map((i) => ({ id: i.sessionId, source: i.source }))).toEqual([
      { id: harnessId, source: 'harness' },
      { id: legacyId, source: 'legacy' },
    ]);

    // Search filters across both Harness and legacy sessions
    expect(filterMergedSessions(items, 'auth').map((i) => i.sessionId)).toEqual(
      [legacyId],
    );
    expect(
      filterMergedSessions(items, 'router').map((i) => i.sessionId),
    ).toEqual([harnessId]);

    // Convert ONLY when user selects the legacy item
    const legacyItem = items.find((i) => i.sessionId === legacyId)!;
    expect(materializeCatalogItem(legacyItem, projectCwd)).toBe(true);
    expect(
      fs.existsSync(path.join(dirs.harnessProjectDir, `${legacyId}.jsonl`)),
    ).toBe(true);

    // After materialization, listing deduplicates and shows it as Harness
    const afterItems = listMergedSessions({
      argv: [],
      cwd: projectCwd,
      env: { QWEN_HOME: configHome, QWEN_CONFIG_DIR: configHome },
    });
    expect(afterItems.find((i) => i.sessionId === legacyId)?.source).toBe(
      'harness',
    );
  });

  it('migrates only the targeted session on --resume <uuid> or --resume <title>', () => {
    const dirs = resolveProjectTranscriptDirs(configHome, projectCwd);
    const id1 = '11111111-1111-1111-1111-111111111111';
    const id2 = '22222222-2222-2222-2222-222222222222';
    writeSampleLegacySession(
      path.join(dirs.legacyChatsDir, `${id1}.jsonl`),
      id1,
      projectCwd,
      'first',
      new Date('2026-11-28T10:00:00Z'),
    );
    writeSampleLegacySession(
      path.join(dirs.legacyChatsDir, `${id2}.jsonl`),
      id2,
      projectCwd,
      'second',
      new Date('2026-11-29T10:00:00Z'),
    );
    fs.writeFileSync(
      path.join(dirs.legacyChatsDir, `${id1}.title.json`),
      JSON.stringify({
        version: 1,
        displayName: 'Target Title',
        source: 'manual',
      }),
      'utf8',
    );

    const byTitle = materializeLegacySessionByTarget('Target Title', {
      cwd: projectCwd,
      env: { QWEN_HOME: configHome, QWEN_CONFIG_DIR: configHome },
    });
    expect(byTitle).toEqual({ sessionId: id1, migrated: true });
    expect(
      fs.existsSync(path.join(dirs.harnessProjectDir, `${id1}.jsonl`)),
    ).toBe(true);
    expect(
      fs.existsSync(path.join(dirs.harnessProjectDir, `${id2}.jsonl`)),
    ).toBe(false);
  });

  it('respects --continue mtime guard when Harness already has a newer session', () => {
    const dirs = resolveProjectTranscriptDirs(configHome, projectCwd);
    const legacyId = '66666666-6666-6666-6666-666666666666';
    writeSampleLegacySession(
      path.join(dirs.legacyChatsDir, `${legacyId}.jsonl`),
      legacyId,
      projectCwd,
      'older legacy',
      new Date('2026-11-28T10:00:00Z'),
    );
    fs.mkdirSync(dirs.harnessProjectDir, { recursive: true });
    const harnessFile = path.join(
      dirs.harnessProjectDir,
      '99999999-9999-9999-9999-999999999999.jsonl',
    );
    fs.writeFileSync(harnessFile, '{"type":"user"}\n', 'utf8');
    const newerTime = new Date('2026-11-30T10:00:00Z');
    fs.utimesSync(harnessFile, newerTime, newerTime);

    const summary = prepareLegacyTranscripts({
      argv: ['--continue'],
      cwd: projectCwd,
      env: { QWEN_CONFIG_DIR: configHome, QWEN_HOME: configHome },
    });
    expect(summary).toEqual({
      intent: 'continue',
      migratedCount: 0,
      skippedCount: 1,
    });
    expect(
      fs.existsSync(path.join(dirs.harnessProjectDir, `${legacyId}.jsonl`)),
    ).toBe(false);
  });

  it('migrates from QWEN_HOME into separate QWEN_CONFIG_DIR on --continue', () => {
    const legacyHome = path.join(tmpDir, 'legacy-home');
    const harnessHome = path.join(tmpDir, 'harness-home');
    const dirs = resolveProjectTranscriptDirs(
      legacyHome,
      projectCwd,
      process.platform,
      harnessHome,
    );
    const id = 'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee';
    writeSampleLegacySession(
      path.join(dirs.legacyChatsDir, `${id}.jsonl`),
      id,
      projectCwd,
      'cross home',
      new Date('2026-11-29T10:00:00Z'),
    );

    const summary = prepareLegacyTranscripts({
      argv: ['--continue'],
      cwd: projectCwd,
      env: { QWEN_HOME: legacyHome, QWEN_CONFIG_DIR: harnessHome },
    });
    expect(summary).toEqual({
      intent: 'continue',
      migratedCount: 1,
      skippedCount: 0,
      resolvedSessionId: id,
    });
    expect(
      fs.existsSync(path.join(dirs.harnessProjectDir, `${id}.jsonl`)),
    ).toBe(true);
  });

  it('resolves --cwd / --workspace / -w before migrating --resume (R2-1)', () => {
    const otherDir = path.join(tmpDir, 'other-dir');
    const targetDir = path.join(tmpDir, 'target-dir');
    fs.mkdirSync(otherDir, { recursive: true });
    fs.mkdirSync(targetDir, { recursive: true });
    const realTargetDir = fs.realpathSync(targetDir).normalize('NFC');

    const targetDirs = resolveProjectTranscriptDirs(configHome, realTargetDir);
    const legacyId = '12121212-1212-1212-1212-121212121212';
    writeSampleLegacySession(
      path.join(targetDirs.legacyChatsDir, `${legacyId}.jsonl`),
      legacyId,
      realTargetDir,
      'target repo prompt',
      new Date('2026-11-29T10:00:00Z'),
    );

    const summary = prepareLegacyTranscripts({
      argv: ['--cwd', targetDir, '--resume', legacyId],
      cwd: otherDir,
      env: { QWEN_HOME: configHome, QWEN_CONFIG_DIR: configHome },
    });
    expect(summary).toEqual({
      intent: 'resume-id',
      migratedCount: 1,
      skippedCount: 0,
      resolvedSessionId: legacyId,
    });
    expect(
      fs.existsSync(
        path.join(targetDirs.harnessProjectDir, `${legacyId}.jsonl`),
      ),
    ).toBe(true);
  });

  it('scopes --continue mtime gate to current project when colliding foreign harness session is newer (R2-2)', () => {
    const ownCwd = path.join(tmpDir, 'foo-bar');
    const foreignCwd = path.join(tmpDir, 'foo_bar');
    fs.mkdirSync(ownCwd, { recursive: true });
    fs.mkdirSync(foreignCwd, { recursive: true });

    const dirs = resolveProjectTranscriptDirs(configHome, ownCwd);
    const ownLegacyId = '34343434-3434-3434-3434-343434343434';
    writeSampleLegacySession(
      path.join(dirs.legacyChatsDir, `${ownLegacyId}.jsonl`),
      ownLegacyId,
      ownCwd,
      'own older legacy session',
      new Date('2026-11-29T11:00:00Z'),
    );

    // Foreign colliding project has a newer Harness transcript in the same sanitized bucket
    fs.mkdirSync(dirs.harnessProjectDir, { recursive: true });
    const foreignHarnessFile = path.join(
      dirs.harnessProjectDir,
      '56565656-5656-5656-5656-565656565656.jsonl',
    );
    fs.writeFileSync(
      foreignHarnessFile,
      `${JSON.stringify({ type: 'user', cwd: foreignCwd })}\n`,
      'utf8',
    );
    const foreignNewer = new Date('2026-11-30T12:00:00Z');
    fs.utimesSync(foreignHarnessFile, foreignNewer, foreignNewer);

    const summary = prepareLegacyTranscripts({
      argv: ['--continue'],
      cwd: ownCwd,
      env: { QWEN_HOME: configHome, QWEN_CONFIG_DIR: configHome },
    });
    expect(summary).toEqual({
      intent: 'continue',
      migratedCount: 1,
      skippedCount: 0,
      resolvedSessionId: ownLegacyId,
    });
    expect(
      fs.existsSync(path.join(dirs.harnessProjectDir, `${ownLegacyId}.jsonl`)),
    ).toBe(true);
  });

  it('does not double-apply relative --cwd when materializeLegacySessionByTarget receives post-chdir cwd', () => {
    const targetDir = path.join(tmpDir, 'subproj');
    fs.mkdirSync(targetDir, { recursive: true });
    const realTargetDir = fs.realpathSync(targetDir).normalize('NFC');
    const dirs = resolveProjectTranscriptDirs(configHome, realTargetDir);
    const id = '78787878-7878-7878-7878-787878787878';
    writeSampleLegacySession(
      path.join(dirs.legacyChatsDir, `${id}.jsonl`),
      id,
      realTargetDir,
      'post-chdir target',
      new Date('2026-11-29T10:00:00Z'),
    );

    const res = materializeLegacySessionByTarget(id, {
      argv: ['--cwd', './subproj'],
      cwd: realTargetDir,
      env: { QWEN_HOME: configHome, QWEN_CONFIG_DIR: configHome },
    });
    expect(res).toEqual({ sessionId: id, migrated: true });
    expect(
      fs.existsSync(path.join(dirs.harnessProjectDir, `${id}.jsonl`)),
    ).toBe(true);
  });

  it('excludes colliding foreign project Harness sessions from listMergedSessions', () => {
    const ownCwd = path.join(tmpDir, 'proj-a');
    const foreignCwd = path.join(tmpDir, 'proj_a');
    fs.mkdirSync(ownCwd, { recursive: true });
    fs.mkdirSync(foreignCwd, { recursive: true });
    const dirs = resolveProjectTranscriptDirs(configHome, ownCwd);
    fs.mkdirSync(dirs.harnessProjectDir, { recursive: true });

    const ownHarnessId = '90909090-9090-9090-9090-909090909090';
    const foreignHarnessId = '91919191-9191-9191-9191-919191919191';
    fs.writeFileSync(
      path.join(dirs.harnessProjectDir, `${ownHarnessId}.jsonl`),
      `${JSON.stringify({ type: 'user', cwd: ownCwd, message: { role: 'user', content: 'own prompt' } })}\n`,
      'utf8',
    );
    fs.writeFileSync(
      path.join(dirs.harnessProjectDir, `${foreignHarnessId}.jsonl`),
      `${JSON.stringify({ type: 'user', cwd: foreignCwd, message: { role: 'user', content: 'foreign prompt' } })}\n`,
      'utf8',
    );

    const items = listMergedSessions({
      cwd: ownCwd,
      env: { QWEN_HOME: configHome, QWEN_CONFIG_DIR: configHome },
    });
    expect(items.map((i) => i.sessionId)).toEqual([ownHarnessId]);
  });

  describe('materializeLegacySessionById', () => {
    const id = 'abababab-abab-4bab-8bab-abababababab';
    const env = () => ({ QWEN_HOME: configHome, QWEN_CONFIG_DIR: configHome });
    const system = (
      uuid: string,
      subtype: string,
      systemPayload: Record<string, unknown>,
    ) => ({ uuid, sessionId: id, type: 'system', subtype, systemPayload });

    function writeSession(cwd: string, records: Array<{ uuid: string }>) {
      const dirs = resolveProjectTranscriptDirs(configHome, cwd);
      const srcPath = path.join(dirs.legacyChatsDir, `${id}.jsonl`);
      fs.mkdirSync(dirs.legacyChatsDir, { recursive: true });
      const text = records
        .map((record, i) =>
          JSON.stringify({
            parentUuid: records[i - 1]?.uuid ?? null,
            cwd,
            ...record,
          }),
        )
        .join('\n');
      fs.writeFileSync(srcPath, `${text}\n`);
      return {
        srcPath,
        dstPath: path.join(dirs.harnessProjectDir, `${id}.jsonl`),
      };
    }

    const turn = [
      {
        uuid: 'u1',
        sessionId: id,
        type: 'user',
        message: { role: 'user', parts: [{ text: 'hi' }] },
      },
      {
        uuid: 'a1',
        sessionId: id,
        type: 'assistant',
        model: 'served-model',
        message: { role: 'model', parts: [{ text: 'hello' }] },
      },
    ];

    it('stores the resolved session model and reports the mode, once', () => {
      const { srcPath, dstPath } = writeSession(projectCwd, [
        system('s1', 'session_model', {
          modelId: 'set-model',
          authType: 'openai',
          baseUrl: 'http://a/v1',
        }),
        system('m1', 'session_approval_mode', { mode: 'default' }),
        ...turn,
        system('m2', 'session_approval_mode', {
          mode: 'plan',
          prePlanMode: 'default',
          planExecutionMode: 'yolo',
        }),
      ]);
      const before = fs.readFileSync(srcPath, 'utf8');
      const recorded: unknown[] = [];
      const convert = () =>
        materializeLegacySessionById(id, {
          cwd: projectCwd,
          env: env(),
          argv: [],
          resolveModelId: (model) => {
            recorded.push(model);
            return `openai/${model.modelId}`;
          },
        });

      expect(convert()).toEqual({
        status: 'migrated',
        approvalMode: { mode: 'plan', planExecutionMode: 'yolo' },
      });
      // The model the session was set to, not the one that served the reply.
      expect(recorded).toEqual([
        { modelId: 'set-model', authType: 'openai', baseUrl: 'http://a/v1' },
      ]);
      const converted = fs.readFileSync(dstPath, 'utf8');
      expect(converted).toContain('"model":"openai/set-model"');
      expect(fs.readFileSync(srcPath, 'utf8')).toBe(before);

      expect(convert()).toEqual({ status: 'already-imported' });
      expect(fs.readFileSync(dstPath, 'utf8')).toBe(converted);
      fs.unlinkSync(srcPath);
      expect(convert()).toEqual({ status: 'already-imported' });
    });

    it.each([
      { source: 'the user snapshot', replySessionModel: undefined },
      { source: 'the assistant record', replySessionModel: 'primary-model' },
    ])(
      'uses the session model from $source after a fallback reply',
      ({ replySessionModel }) => {
        const { dstPath } = writeSession(projectCwd, [
          {
            ...turn[0]!,
            executionContext: {
              modelId: replySessionModel ? 'prior-model' : 'primary-model',
              authType: 'openai',
            },
          },
          { ...turn[1]!, sessionModelId: replySessionModel },
        ]);

        materializeLegacySessionById(id, {
          cwd: projectCwd,
          env: env(),
          argv: [],
          resolveModelId: ({ modelId }) => `openai/${modelId}`,
        });

        expect(fs.readFileSync(dstPath, 'utf8')).toMatch(
          /"type":"runtime-config",.*"model":"openai\/primary-model"/,
        );
      },
    );

    it('restores the recorded Qwen account when a custom provider has the same model', () => {
      const model = 'qwen3.8-max';
      const { dstPath } = writeSession(projectCwd, [
        {
          ...turn[0]!,
          executionContext: { modelId: model, authType: 'qwen-subscription' },
        },
        { ...turn[1]!, model },
      ]);
      const lookup = createModelLookup({
        providers: {
          'qwen-subscription': { models: [{ model }] },
          alibaba: { models: [{ model }] },
        },
        model: { name: `alibaba/${model}` },
      });

      materializeLegacySessionById(id, {
        cwd: projectCwd,
        env: env(),
        argv: [],
        resolveModelId: (recorded) => findRecordedModel(lookup, recorded),
      });

      expect(fs.readFileSync(dstPath, 'utf8')).toMatch(
        /"type":"runtime-config",.*"model":"qwen-subscription\/qwen3\.8-max"/,
      );
    });

    it('keeps the recorded id of a model no provider has', () => {
      const { dstPath } = writeSession(projectCwd, turn);
      const { status } = materializeLegacySessionById(id, {
        cwd: projectCwd,
        env: env(),
        argv: [],
        resolveModelId: () => undefined,
      });
      expect(status).toBe('migrated');
      expect(fs.readFileSync(dstPath, 'utf8')).toMatch(
        /"type":"runtime-config",.*"model":"served-model"/,
      );
    });

    it('leaves sessions it must not convert', () => {
      const foreign = path.join(tmpDir, 'foo_bar');
      const { dstPath } = writeSession(foreign, turn);
      const convert = (sessionId: string) =>
        materializeLegacySessionById(sessionId, {
          cwd: projectCwd,
          env: env(),
          argv: [],
        });
      expect(convert(id)).toEqual({ status: 'none' });
      expect(convert('hi')).toEqual({ status: 'none' });

      writeSession(projectCwd, [
        system('h1', 'managed_session_header_v1', {}),
        ...turn,
      ]);
      expect(convert(id)).toEqual({ status: 'managed' });
      expect(fs.existsSync(dstPath)).toBe(false);
    });
  });
});
