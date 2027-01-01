/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AnyDeclarativeTool } from '@qwen-code/qwen-code-core/tools/tools.js';
import { ToolNames } from '@qwen-code/qwen-code-core/tools/tool-names.js';
import { managedToolDigest } from '@qwen-code/qwen-code-core/tools/managed-tool-protocol.js';
import {
  MANAGED_CONTEXT_PROTOCOL,
  type ManagedContextBoot,
} from './managed-context-envelope.js';
import { computeManagedContextDigest } from './managed-workspace-binding.js';
import { registerManagedContextRoutes } from './managed-context-worker.js';
import {
  ALL_MANAGED_TOOL_NAMES,
  ManagedWorkerToolConfig,
  RESIDENT_MANAGED_TOOL_NAMES,
  createLazyManagedToolSet,
} from './managed-worker-tool-config.js';
import { createManagedToolSet } from './managed-runtime-toolset.js';
import {
  ManagedToolExecutor,
  type ManagedToolReference,
} from './managed-runtime-tool-executor.js';

function makeRef(
  callId: string,
  input: Record<string, unknown>,
  sessionId = 'session-a',
): ManagedToolReference {
  return {
    sessionId,
    promptId: 'prompt-1',
    callId,
    argsDigest: managedToolDigest(input),
  };
}

function responseText(payload: {
  readonly responseParts: readonly unknown[];
}): string {
  return payload.responseParts
    .map((p) =>
      p && typeof p === 'object' && 'text' in p && typeof p.text === 'string'
        ? p.text
        : '',
    )
    .join('\n');
}

describe('ManagedToolExecutor grep_search containment and isolation', () => {
  let rootParent: string;
  let workspaceDir: string;
  let outsideDir: string;
  let siblingDir: string;

  beforeEach(async () => {
    rootParent = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'managed-grep-guard-')),
    );
    workspaceDir = path.join(rootParent, 'workspace');
    outsideDir = path.join(rootParent, 'outside');
    siblingDir = path.join(workspaceDir, 'sessions', 'sibling-b');
    await fs.mkdir(siblingDir, { recursive: true });
    await fs.mkdir(outsideDir, { recursive: true });
    await fs.writeFile(
      path.join(workspaceDir, 'app.ts'),
      'export const OWN_SECRET = "NEEDLE_OWN";\n',
    );
    await fs.writeFile(
      path.join(siblingDir, 'private.ts'),
      'export const SIB_SECRET = "NEEDLE_SIBLING";\n',
    );
    await fs.writeFile(
      path.join(outsideDir, 'host.txt'),
      'HOST_SECRET_NEEDLE\n',
    );
  });

  afterEach(async () => {
    await fs.rm(rootParent, { recursive: true, force: true });
  });

  const makeExecutor = (opts?: {
    lazy?: boolean;
    root?: string;
    siblingDirs?: readonly string[] | undefined;
    ownsSibling?: (
      sessionId: string,
      realPath: string | readonly string[],
      ownDirectory: string,
    ) => Promise<boolean>;
  }) => {
    const dir = opts?.root ?? workspaceDir;
    const ownsAnotherSessionDir =
      opts?.ownsSibling ??
      (async (_sid, target) => {
        const list = typeof target === 'string' ? [target] : target;
        return list.some((p) => {
          const rel = path.relative(siblingDir, p);
          return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
        });
      });
    const siblingSessionDirsFor =
      opts && 'siblingDirs' in opts
        ? async () => opts.siblingDirs
        : async () => [siblingDir];
    return new ManagedToolExecutor(
      async ({ sessionId }) =>
        opts?.lazy
          ? createLazyManagedToolSet(dir, sessionId, dir)
          : createManagedToolSet(dir, sessionId, dir),
      undefined,
      undefined,
      undefined,
      ownsAnotherSessionDir,
      undefined,
      undefined,
      undefined,
      { siblingSessionDirsFor },
    );
  };

  it('registers grep_search in admitted/lazy/eager tool sets without adding it to resident tools', async () => {
    expect(ALL_MANAGED_TOOL_NAMES).toContain(ToolNames.GREP);
    expect(RESIDENT_MANAGED_TOOL_NAMES).not.toContain(ToolNames.GREP);

    const exec = makeExecutor({ lazy: true });
    expect(exec.hasTool(ToolNames.GREP)).toBe(true);
    const input = { pattern: 'NEEDLE_OWN' };
    const res = await exec.execute(
      makeRef('grep-ok', input),
      ToolNames.GREP,
      input,
    );
    expect(res.executionStatus).toBe('success');
    expect(responseText(res)).toContain('app.ts:1:');
    expect(responseText(res)).not.toContain(workspaceDir);
    expect(res.artifacts).toBeUndefined();
    await exec.close();
  });

  it('accepts the exact pattern and glob limits', async () => {
    const exec = makeExecutor();
    const input = { pattern: 'a'.repeat(1000), glob: 'x'.repeat(256) };
    try {
      const result = await exec.execute(
        makeRef('limits', input),
        ToolNames.GREP,
        input,
      );
      expect(result.executionStatus).toBe('success');
      expect(responseText(result)).toContain('No matches found');
    } finally {
      await exec.close();
    }
  });

  it('rejects invalid patterns, paths and glob filters', async () => {
    const exec = makeExecutor();
    const cases: Array<[string, Record<string, unknown>, RegExp]> = [
      ['empty', { pattern: '' }, /Grep pattern/],
      ['long', { pattern: 'a'.repeat(1001) }, /Grep pattern/],
      ['nul', { pattern: 'a\0b' }, /Grep pattern/],
      ['glob-long', { pattern: 'a', glob: 'x'.repeat(257) }, /256/],
      [
        'path-up',
        { pattern: 'HOST', path: '../outside' },
        /not within the Session working directory/,
      ],
      [
        'path-abs',
        { pattern: 'HOST', path: outsideDir },
        /not within the Session working directory/,
      ],
      [
        'glob-up',
        { pattern: 'HOST', glob: '../outside/*.txt' },
        /Grep glob pattern must stay within the Session working directory/,
      ],
      [
        'glob-negated-up',
        { pattern: 'HOST', glob: '!../outside/*.txt' },
        /Grep glob pattern must stay within the Session working directory/,
      ],
      [
        'glob-complex',
        { pattern: 'HOST', glob: '{1..100}/*.ts' },
        /Hosted glob patterns are limited/,
      ],
      [
        'glob-nul',
        { pattern: 'HOST', glob: '*.ts\u0000' },
        /Grep glob pattern must stay within the Session working directory/,
      ],
    ];
    for (const [id, input, pattern] of cases) {
      const res = await exec.execute(makeRef(id, input), ToolNames.GREP, input);
      expect(res.executionStatus).toBe('error');
      expect(res.error?.message).toMatch(pattern);
      expect(res.error?.message).not.toContain(workspaceDir);
      if (id !== 'path-abs') {
        expect(res.error?.message).not.toContain(outsideDir);
      }
    }
    await exec.close();
  });

  it.skipIf(process.platform === 'win32')(
    'blocks outward file symlinks, dangling symlinks, and .qwenignore symlinks (outside & sibling)',
    async () => {
      await fs.symlink(
        path.join(outsideDir, 'host.txt'),
        path.join(workspaceDir, 'link-host.txt'),
      );
      await fs.symlink(
        path.join(outsideDir, 'missing.txt'),
        path.join(workspaceDir, 'dangling-host.txt'),
      );
      const exec = makeExecutor();

      for (const [id, p] of [
        ['sym-file', 'link-host.txt'],
        ['sym-dangling', 'dangling-host.txt'],
      ]) {
        const input = { pattern: 'HOST', path: p };
        const res = await exec.execute(
          makeRef(id, input),
          ToolNames.GREP,
          input,
        );
        expect(res.executionStatus).toBe('error');
        expect(res.error?.message).toMatch(
          /not within the Session working directory/,
        );
      }

      // .qwenignore symlink to outside file vs dangling outside vs sibling session -> all identical error.
      const ignoreTargets = [
        ['ign-live', path.join(outsideDir, 'host.txt')],
        ['ign-dangling', path.join(outsideDir, 'missing.ignore')],
        ['ign-sibling', path.join(siblingDir, 'private.ts')],
      ] as const;
      const messages: string[] = [];
      for (const [id, target] of ignoreTargets) {
        const ign = path.join(workspaceDir, '.qwenignore');
        await fs.rm(ign, { force: true });
        await fs.symlink(target, ign);
        const input = { pattern: 'NEEDLE' };
        const res = await exec.execute(
          makeRef(id, input),
          ToolNames.GREP,
          input,
        );
        expect(res.executionStatus).toBe('error');
        expect(res.error?.message).toBe(
          'Grep ignore file must stay within the Session working directory.',
        );
        messages.push(res.error?.message ?? '');
      }
      expect(new Set(messages).size).toBe(1);
      await exec.close();
    },
  );

  it('checks ownership in batches before limiting matches and stops on cancellation', async () => {
    for (let i = 0; i < 30; i++) {
      await fs.writeFile(path.join(workspaceDir, `file-${i}.ts`), 'BATCH\n');
    }
    const input = { pattern: 'BATCH', limit: 1 };
    const ref = makeRef('batch-cancel', input);
    let cancel = false;
    const ownsSibling = vi.fn(
      async (_id: string, paths: string | readonly string[]) => {
        if (Array.isArray(paths) && paths.length === 30 && cancel)
          exec.cancel(ref);
        return false;
      },
    );
    const exec = makeExecutor({ ownsSibling });
    try {
      const result = await exec.execute(
        makeRef('batch', input),
        ToolNames.GREP,
        input,
      );
      expect(responseText(result)).toContain('Found 30 matches');
      expect(ownsSibling.mock.calls.length).toBeLessThanOrEqual(5);
      const batches = () =>
        ownsSibling.mock.calls.filter(
          ([, paths]) => Array.isArray(paths) && paths.length === 30,
        );
      expect(batches()).toHaveLength(2);
      ownsSibling.mockClear();
      cancel = true;
      const stopped = await exec.execute(ref, ToolNames.GREP, input);
      expect(stopped.executionStatus).toBe('cancelled');
      expect(batches()).toHaveLength(1);
      expect(responseText(stopped)).not.toContain('file-');
    } finally {
      await exec.close();
    }
  });

  it('hides sibling sessions without existence oracle (pre-exclusion, direct path, and concurrent race)', async () => {
    const exec = makeExecutor();

    // Root scan with user glob targeting sibling still returns only own matches.
    const scanInput = { pattern: 'NEEDLE', glob: '*.ts' };
    const scanRes = await exec.execute(
      makeRef('sib-scan', scanInput),
      ToolNames.GREP,
      scanInput,
    );
    expect(scanRes.executionStatus).toBe('success');
    expect(responseText(scanRes)).toContain('Found 1 match');
    expect(responseText(scanRes)).toContain('app.ts');
    expect(responseText(scanRes)).not.toContain('NEEDLE_SIBLING');

    // Direct path into sibling (existing file vs missing file) -> identical refusal.
    const existingInput = {
      pattern: 'NEEDLE',
      path: 'sessions/sibling-b/private.ts',
    };
    const missingInput = {
      pattern: 'NEEDLE',
      path: 'sessions/sibling-b/nope.ts',
    };
    const r1 = await exec.execute(
      makeRef('sib-exist', existingInput),
      ToolNames.GREP,
      existingInput,
    );
    const r2 = await exec.execute(
      makeRef('sib-miss', missingInput),
      ToolNames.GREP,
      missingInput,
    );
    expect(r1.executionStatus).toBe('error');
    expect(r2.executionStatus).toBe('error');
    expect(r1.error?.message).toMatch(
      /not within the Session working directory/,
    );
    expect(r2.error?.message).toMatch(
      /not within the Session working directory/,
    );

    // Concurrent race: siblingDir absent from pre-exclusion snapshot, caught by post-filter.
    const raceExec = makeExecutor({ siblingDirs: [] });
    const raceInput = { pattern: 'NEEDLE_SIBLING' };
    const raceRes = await raceExec.execute(
      makeRef('sib-race', raceInput),
      ToolNames.GREP,
      raceInput,
    );
    expect(raceRes.executionStatus).toBe('success');
    expect(responseText(raceRes)).toBe(
      'No matches found for pattern "NEEDLE_SIBLING" in the workspace directory.',
    );
    expect(responseText(raceRes)).not.toContain('private.ts');
    expect(responseText(raceRes)).not.toContain('SIB_SECRET');

    // Fenced mount (siblingSessionDirsFor -> undefined) fails closed.
    const fencedExec = makeExecutor({ siblingDirs: undefined });
    const fencedInput = { pattern: 'NEEDLE_OWN' };
    const fencedRes = await fencedExec.execute(
      makeRef('sib-fenced', fencedInput),
      ToolNames.GREP,
      fencedInput,
    );
    expect(fencedRes.executionStatus).toBe('error');
    expect(fencedRes.error?.message).toContain('unavailable');

    await Promise.all([exec.close(), raceExec.close(), fencedExec.close()]);
  });

  it('rejects escaping collectedFilePaths on post-verification and scrubs host paths on catch errors', async () => {
    const fakeTool: AnyDeclarativeTool = {
      name: ToolNames.GREP,
      build: () => ({
        params: {},
        getDescription: () => 'fake',
        toolLocations: () => [],
        getDefaultPermission: async () => 'allow',
        execute: async () => ({
          llmContent: `${outsideDir}/host.txt:1:LEAK`,
          returnDisplay: 'Found 1 match',
          collectedFilePaths: [path.join(outsideDir, 'host.txt')],
        }),
      }),
    } as unknown as AnyDeclarativeTool;

    const throwingTool: AnyDeclarativeTool = {
      name: ToolNames.GREP,
      build: () => ({
        params: {},
        getDescription: () => 'throw',
        toolLocations: () => [],
        getDefaultPermission: async () => 'allow',
        execute: async () => {
          throw new Error(`boom at ${path.join(workspaceDir, 'app.ts')}`);
        },
      }),
    } as unknown as AnyDeclarativeTool;

    const makeStubExecutor = (tool: AnyDeclarativeTool) =>
      new ManagedToolExecutor(async () => ({
        sessionId: 'session-a',
        directory: workspaceDir,
        workspaceRoot: workspaceDir,
        admitsDirectory: () => true,
        tools: new Map([[ToolNames.GREP, tool]]),
      }));

    const postExec = makeStubExecutor(fakeTool);
    const input = { pattern: 'LEAK' };
    const postRes = await postExec.execute(
      makeRef('post-escape', input),
      ToolNames.GREP,
      input,
    );
    expect(postRes.executionStatus).toBe('error');
    expect(postRes.error?.message).toBe(
      'Grep results must stay within the Session working directory.',
    );

    const errExec = makeStubExecutor(throwingTool);
    const errRes = await errExec.execute(
      makeRef('catch-scrub', input),
      ToolNames.GREP,
      input,
    );
    expect(errRes.executionStatus).toBe('error');
    expect(errRes.error?.message).toBe('boom at app.ts');
    expect(errRes.error?.message).not.toContain(workspaceDir);

    if (process.platform !== 'win32') {
      const wsAlias = path.join(rootParent, 'ws-alias');
      await fs.symlink(workspaceDir, wsAlias);
      const aliasThrowingExec = new ManagedToolExecutor(async () => ({
        sessionId: 'session-a',
        directory: wsAlias,
        workspaceRoot: wsAlias,
        admitsDirectory: () => true,
        tools: new Map([
          [
            ToolNames.GREP,
            {
              name: ToolNames.GREP,
              build: () => ({
                params: {},
                getDescription: () => 'throw-alias',
                toolLocations: () => [],
                getDefaultPermission: async () => 'allow',
                execute: async () => {
                  throw new Error(
                    `err ${path.join(workspaceDir, 'app.ts')} & ${path.join(wsAlias, 'app.ts')}`,
                  );
                },
              }),
            } as unknown as AnyDeclarativeTool,
          ],
        ]),
      }));
      const aliasRes = await aliasThrowingExec.execute(
        makeRef('catch-alias', input),
        ToolNames.GREP,
        input,
      );
      expect(aliasRes.executionStatus).toBe('error');
      expect(aliasRes.error?.message).not.toContain(workspaceDir);
      expect(aliasRes.error?.message).not.toContain(wsAlias);
      await aliasThrowingExec.close();
    }

    await Promise.all([postExec.close(), errExec.close()]);
  });

  it('ignores stray file_path, skips fileHistory locks, keeps fileReadCache disabled, and cancels on AbortSignal', async () => {
    const workerConfig = new ManagedWorkerToolConfig(
      workspaceDir,
      'session-a',
      workspaceDir,
    );
    expect(workerConfig.getFileReadCacheDisabled()).toBe(true);

    const historyExecute = vi.fn();
    const baseSet = createManagedToolSet(workspaceDir, 'session-a');
    const exec = new ManagedToolExecutor(async () => ({
      ...baseSet,
      fileHistory: {
        directory: workspaceDir,
        ownerSessionId: 'session-a',
        execute: historyExecute,
      } as never,
    }));

    // Stray file_path pointing outside must not hijack grep_search.
    const strayInput = {
      pattern: 'NEEDLE_OWN',
      file_path: path.join(outsideDir, 'host.txt'),
    };
    const res = await exec.execute(
      makeRef('stray-fp', strayInput),
      ToolNames.GREP,
      strayInput,
    );
    expect(res.executionStatus).toBe('success');
    expect(responseText(res)).toContain('app.ts');
    expect(historyExecute).not.toHaveBeenCalled();

    // Leading-dash path inside workspace works cleanly.
    await fs.mkdir(path.join(workspaceDir, '-dash'), { recursive: true });
    await fs.writeFile(
      path.join(workspaceDir, '-dash', 'ok.ts'),
      'DASH_HIT_TOKEN\n',
    );
    const dashInput = { pattern: 'DASH_HIT_TOKEN', path: '-dash' };
    const dashRes = await exec.execute(
      makeRef('dash-ok', dashInput),
      ToolNames.GREP,
      dashInput,
    );
    expect(dashRes.executionStatus).toBe('success');
    expect(responseText(dashRes)).toContain('-dash/ok.ts');

    // Cancellation via cancel() transitions execution to cancelled.
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const slowExec = new ManagedToolExecutor(async () => ({
      sessionId: 'session-a',
      directory: workspaceDir,
      workspaceRoot: workspaceDir,
      admitsDirectory: () => true,
      tools: new Map([
        [
          ToolNames.GREP,
          {
            name: ToolNames.GREP,
            build: () => ({
              params: {},
              getDescription: () => 'slow',
              toolLocations: () => [],
              getDefaultPermission: async () => 'allow',
              execute: async (sig: AbortSignal) => {
                release();
                await new Promise<void>((resolve) => {
                  if (sig.aborted) resolve();
                  else
                    sig.addEventListener('abort', () => resolve(), {
                      once: true,
                    });
                });
                return {
                  llmContent: 'aborted',
                  returnDisplay: 'aborted',
                  error: { message: 'aborted' },
                };
              },
            }),
          } as unknown as AnyDeclarativeTool,
        ],
      ]),
    }));
    const cancelInput = { pattern: 'SLOW' };
    const cancelRef = makeRef('cancel-1', cancelInput);
    const running = slowExec.execute(cancelRef, ToolNames.GREP, cancelInput);
    await gate;
    slowExec.cancel(cancelRef);
    const canceled = await running;
    expect(canceled.executionStatus).toBe('cancelled');

    await Promise.all([exec.close(), slowExec.close()]);
  });

  it('isolates sibling sessions end-to-end through registerManagedContextRoutes mount wiring', async () => {
    const fixtureRaw = await fs.readFile(
      path.join(
        import.meta.dirname,
        'contracts',
        'managed-context-v1.fixtures.json',
      ),
      'utf8',
    );
    const fixtureBoot = (JSON.parse(fixtureRaw) as { boot: ManagedContextBoot })
      .boot;
    const boot: ManagedContextBoot = {
      ...fixtureBoot,
      mountRoot: workspaceDir,
    };
    const app = express();
    const executor = registerManagedContextRoutes(app, boot);
    const headers = {
      authorization: `Bearer ${boot.token}`,
      'cache-control': 'no-store',
      'content-type': 'application/json',
      'x-qwen-managed-lease-id': boot.leaseId,
      'x-qwen-managed-lease-epoch': String(boot.epoch),
    };
    const install = async (sessionId: string, cwdRelative: string) => {
      const binding = {
        tenantId: boot.tenantId,
        workspaceId: boot.workspaceId,
        workspaceGeneration: boot.workspaceGeneration,
        storageId: boot.storageId,
        cwdRelative,
        contextConfigRef: 'config:bundle-grep@r1',
        contextRevision: '1',
      };
      const res = await request(app)
        .post('/internal/managed-runtime/v3/context')
        .set(headers)
        .send({
          protocolVersion: 3,
          managedContext: MANAGED_CONTEXT_PROTOCOL,
          operationId: `op-${sessionId}`,
          sessionId,
          binding,
          contextDigest: computeManagedContextDigest(binding),
        });
      expect(res.status).toBe(200);
    };

    try {
      await install('root-session', '.');
      await install('sibling-session', 'sessions/sibling-b');

      const rootInput = { pattern: 'NEEDLE', glob: '*.ts' };
      const rootRes = await executor.execute(
        makeRef('e2e-root', rootInput, 'root-session'),
        ToolNames.GREP,
        rootInput,
      );
      expect(rootRes.executionStatus).toBe('success');
      expect(responseText(rootRes)).toContain('Found 1 match');
      expect(responseText(rootRes)).toContain('app.ts');
      expect(responseText(rootRes)).not.toContain('SIB_SECRET');

      const sibInput = { pattern: 'NEEDLE' };
      const sibRes = await executor.execute(
        makeRef('e2e-sib', sibInput, 'sibling-session'),
        ToolNames.GREP,
        sibInput,
      );
      expect(sibRes.executionStatus).toBe('success');
      expect(responseText(sibRes)).toContain('private.ts');
      expect(responseText(sibRes)).not.toContain('OWN_SECRET');
    } finally {
      await executor.close();
    }
  });
});
