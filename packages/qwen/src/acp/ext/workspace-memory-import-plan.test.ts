/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Config } from '@qwen-code/core';
import {
  handleWorkspaceMemoryImportPlan,
  isValidStructuredMemoryDocument,
  MEMORY_IMPORT_BUDGET,
} from './workspace-memory-import-plan.js';
import type { WorkspaceMemoryHost } from './workspace-memory.js';

const ID_A = 'a'.repeat(64);
const ID_B = 'b'.repeat(64);

const VALID_DOC = `---
name: Prefers pnpm
description: "Prefers pnpm for JavaScript packages"
type: user
category: tech_stack
keywords:
  - "pnpm package manager"
  - "javascript tooling"
usage_scenarios:
  - "installing project dependencies"
---

Always use pnpm for JavaScript work.
`;

function createFakeConfig(options: {
  cwd: string;
  projectMemoryDir: string;
  autoMemoryEnabled?: boolean;
  userScopeEnabled?: boolean;
  projectScopeEnabled?: boolean;
  dispose?: () => Promise<void>;
}): Config {
  const autoMemoryEnabled = options.autoMemoryEnabled ?? true;
  const userScopeEnabled = options.userScopeEnabled ?? true;
  const projectScopeEnabled = options.projectScopeEnabled ?? true;
  return {
    getSessionId: () => 'session-1',
    getWorkingDir: () => options.cwd,
    getTargetDir: () => options.cwd,
    isAutoMemoryEnabled: () =>
      autoMemoryEnabled && (userScopeEnabled || projectScopeEnabled),
    isAutoMemoryUserScopeEnabled: () => autoMemoryEnabled && userScopeEnabled,
    isAutoMemoryProjectScopeEnabled: () =>
      autoMemoryEnabled && projectScopeEnabled,
    dispose: options.dispose ?? (async () => {}),
    storage: {
      getProjectMemoryTempDir: () => options.projectMemoryDir,
    },
  } as unknown as Config;
}

const CONFIG_HOME_DIR_OVERRIDE_KEY = Symbol.for('cli.configHomeDirOverride');

describe('workspace memory import/plan', () => {
  let root: string;
  let workspaceA: string;
  let workspaceB: string;
  let projectMemA: string;
  let prevConfigHomeOverride: string | undefined;

  beforeEach(async () => {
    root = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-import-plan-')),
    );
    workspaceA = path.join(root, 'ws-a');
    workspaceB = path.join(root, 'ws-b');
    projectMemA = path.join(root, 'qwen-home', 'projects', 'ws-a', 'memory');
    await Promise.all([
      fs.mkdir(workspaceA, { recursive: true }),
      fs.mkdir(workspaceB, { recursive: true }),
      fs.mkdir(path.join(root, 'qwen-home'), { recursive: true }),
    ]);
    const globalObj = globalThis as Record<symbol, string | undefined>;
    prevConfigHomeOverride = globalObj[CONFIG_HOME_DIR_OVERRIDE_KEY];
    globalObj[CONFIG_HOME_DIR_OVERRIDE_KEY] = path.join(root, 'qwen-home');
  });

  afterEach(async () => {
    const globalObj = globalThis as Record<symbol, string | undefined>;
    if (prevConfigHomeOverride === undefined) {
      delete globalObj[CONFIG_HOME_DIR_OVERRIDE_KEY];
    } else {
      globalObj[CONFIG_HOME_DIR_OVERRIDE_KEY] = prevConfigHomeOverride;
    }
    await fs.rm(root, { recursive: true, force: true });
  });

  function makeHost(
    overrides: Partial<WorkspaceMemoryHost> = {},
  ): WorkspaceMemoryHost {
    const config = createFakeConfig({
      cwd: workspaceA,
      projectMemoryDir: projectMemA,
    });
    return {
      getActiveSessionIds: () => ['s1'],
      getSessionConfig: (id) => (id === 's1' ? config : undefined),
      getPrimaryDirectory: () => workspaceA,
      isWorkspaceTrusted: () => true,
      ...overrides,
    };
  }

  it('returns validated import plan without writing any files', async () => {
    const plan = {
      items: [
        {
          id: ID_A,
          decision: 'new' as const,
          reason: 'New preference',
          documents: [VALID_DOC],
        },
        {
          id: ID_B,
          decision: 'duplicate' as const,
          reason: 'Already known',
          documents: [],
        },
      ],
    };
    let capturedPrompt = '';
    let capturedSystemPrompt = '';
    const host = makeHost({
      runModel: async (req) => {
        capturedPrompt = req.prompt;
        capturedSystemPrompt = req.systemPrompt;
        return (
          `Reading {"id": "${ID_A}"} now. Ignoring wrong plan {"items":[{"id":"${ID_A}","decision":"skip","reason":"wrong count","documents":[]}]}. Consolidating 2 sources; {project-scoped} notes stay separate.\n` +
          '```json\n' +
          JSON.stringify(plan) +
          '\n```'
        );
      },
    });

    const result = await handleWorkspaceMemoryImportPlan(
      {
        scope: 'user',
        sources: [
          { id: ID_A, content: 'I use pnpm' },
          { id: ID_B, content: 'I own a cup' },
        ],
        existing: [{ ref: 'user:cup.md', content: 'cup', indexOnly: true }],
      },
      host,
    );

    expect(result).toEqual(plan);
    expect(capturedSystemPrompt).toContain('16,384 bytes');
    expect(capturedPrompt.indexOf('I use pnpm')).toBeGreaterThan(-1);
    expect(capturedPrompt.indexOf('I use pnpm')).toBeLessThan(
      capturedPrompt.indexOf('user:cup.md'),
    );
    await expect(fs.access(projectMemA)).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('rejects unavailable memory, missing session, cwd mismatch, disabled scope, and untrusted workspace with -32602', async () => {
    const validParams = {
      scope: 'user',
      sources: [{ id: ID_A, content: 'hello' }],
      existing: [],
    };

    const hosts: Array<[string, WorkspaceMemoryHost]> = [
      ['no session', makeHost({ getActiveSessionIds: () => [] })],
      [
        'cwd mismatch',
        makeHost({
          getPrimaryDirectory: () => workspaceB,
        }),
      ],
      [
        'memory disabled',
        makeHost({
          getSessionConfig: () =>
            createFakeConfig({
              cwd: workspaceA,
              projectMemoryDir: projectMemA,
              autoMemoryEnabled: false,
            }),
        }),
      ],
      [
        'user scope disabled',
        makeHost({
          getSessionConfig: () =>
            createFakeConfig({
              cwd: workspaceA,
              projectMemoryDir: projectMemA,
              userScopeEnabled: false,
            }),
        }),
      ],
      ['untrusted workspace', makeHost({ isWorkspaceTrusted: () => false })],
    ];

    for (const [, host] of hosts) {
      await expect(
        handleWorkspaceMemoryImportPlan(validParams, host),
      ).rejects.toMatchObject({ code: -32602 });
    }
  });

  it('rejects invalid input budgets and shapes with -32602', async () => {
    const host = makeHost({ runModel: async () => '{"items":[]}' });
    const badInputs = [
      { scope: 'team', sources: [{ id: ID_A, content: 'x' }], existing: [] },
      { scope: 'user', sources: [], existing: [] },
      {
        scope: 'user',
        sources: [{ id: 'not-hex', content: 'x' }],
        existing: [],
      },
      {
        scope: 'user',
        sources: [
          { id: ID_A, content: 'x' },
          { id: ID_A, content: 'y' },
        ],
        existing: [],
      },
      {
        scope: 'user',
        sources: Array.from(
          { length: MEMORY_IMPORT_BUDGET.batchSections + 1 },
          (_, i) => ({
            id: i.toString(16).padStart(64, '0'),
            content: 'x',
          }),
        ),
        existing: [],
      },
      {
        scope: 'user',
        sources: [
          {
            id: ID_A,
            content: 'x'.repeat(MEMORY_IMPORT_BUDGET.sourceBytes + 1),
          },
        ],
        existing: [],
      },
      {
        scope: 'user',
        sources: [{ id: ID_A, content: 'x' }],
        existing: [
          {
            ref: 'a.md',
            content: 'y'.repeat(MEMORY_IMPORT_BUDGET.contextBytes + 1),
          },
        ],
      },
    ];
    for (const params of badInputs) {
      await expect(
        handleWorkspaceMemoryImportPlan(params, host),
      ).rejects.toMatchObject({ code: -32602 });
    }
  });

  it('rejects invalid model outputs', async () => {
    const validParams = {
      scope: 'user',
      sources: [{ id: ID_A, content: 'I use pnpm' }],
      existing: [],
    };
    const badAnswers = [
      'not json',
      JSON.stringify({ items: [] }),
      JSON.stringify({
        items: [
          { id: ID_B, decision: 'skip', reason: 'wrong id', documents: [] },
        ],
      }),
      JSON.stringify({
        items: [
          { id: ID_A, decision: 'new', reason: 'empty docs', documents: [] },
        ],
      }),
      JSON.stringify({
        items: [
          {
            id: ID_A,
            decision: 'duplicate',
            reason: 'docs on duplicate',
            documents: [VALID_DOC],
          },
        ],
      }),
      JSON.stringify({
        items: [
          {
            id: ID_A,
            decision: 'new',
            reason: 'invalid doc',
            documents: ['---\nname: missing fields\n---\n\nbody'],
          },
        ],
      }),
      JSON.stringify({
        items: [
          {
            id: ID_A,
            decision: 'new',
            reason: 'reference not allowed in user scope',
            documents: [VALID_DOC.replace('type: user', 'type: reference')],
          },
        ],
      }),
    ];
    for (const answer of badAnswers) {
      const host = makeHost({ runModel: async () => answer });
      await expect(
        handleWorkspaceMemoryImportPlan(validParams, host),
      ).rejects.toThrow();
    }

    // Mirror direction: project scope rejects type: user but allows type: reference.
    const projectUserDocHost = makeHost({
      runModel: async () =>
        JSON.stringify({
          items: [
            {
              id: ID_A,
              decision: 'new',
              reason: 'user type in project scope',
              documents: [VALID_DOC],
            },
          ],
        }),
    });
    await expect(
      handleWorkspaceMemoryImportPlan(
        { ...validParams, scope: 'project' },
        projectUserDocHost,
      ),
    ).rejects.toThrow();

    const projectRefHost = makeHost({
      runModel: async () =>
        JSON.stringify({
          items: [
            {
              id: ID_A,
              decision: 'new',
              reason: 'project reference link',
              documents: [VALID_DOC.replace('type: user', 'type: reference')],
            },
          ],
        }),
    });
    await expect(
      handleWorkspaceMemoryImportPlan(
        { ...validParams, scope: 'project' },
        projectRefHost,
      ),
    ).resolves.toMatchObject({
      items: [{ id: ID_A, decision: 'new' }],
    });

    // R4-2: cover the remaining allowed combinations (project+project, feedback in both scopes).
    const projectTypeHost = makeHost({
      runModel: async () =>
        JSON.stringify({
          items: [
            {
              id: ID_A,
              decision: 'new',
              reason: 'project fact',
              documents: [VALID_DOC.replace('type: user', 'type: project')],
            },
          ],
        }),
    });
    await expect(
      handleWorkspaceMemoryImportPlan(
        { ...validParams, scope: 'project' },
        projectTypeHost,
      ),
    ).resolves.toMatchObject({
      items: [{ id: ID_A, decision: 'new' }],
    });

    const feedbackHost = makeHost({
      runModel: async () =>
        JSON.stringify({
          items: [
            {
              id: ID_A,
              decision: 'new',
              reason: 'workflow feedback',
              documents: [VALID_DOC.replace('type: user', 'type: feedback')],
            },
          ],
        }),
    });
    for (const scope of ['user', 'project'] as const) {
      await expect(
        handleWorkspaceMemoryImportPlan(
          { ...validParams, scope },
          feedbackHost,
        ),
      ).resolves.toMatchObject({
        items: [{ id: ID_A, decision: 'new' }],
      });
    }
  });

  it('validates structured memory frontmatter rules', () => {
    expect(isValidStructuredMemoryDocument(VALID_DOC)).toBe(true);
    // Block scalar, folded scalar, trailing comments, and unquoted # content.
    expect(
      isValidStructuredMemoryDocument(
        [
          '---',
          'name: Fix #1 Prefers pnpm',
          'description: |',
          '  Prefers pnpm for JS packages',
          'type: user # comment',
          'category: tech_stack',
          'keywords:',
          '  - "pnpm manager" # comment',
          '  - "js packages"',
          'usage_scenarios:',
          '  - "installing deps"',
          '---',
          '',
          'Always use pnpm.',
        ].join('\n'),
      ),
    ).toBe(true);
    expect(
      isValidStructuredMemoryDocument(
        [
          '---',
          'name: Folded desc',
          'description: >-',
          '  Prefers pnpm for JS packages',
          'type: user',
          'category: tech_stack',
          'keywords: ["pnpm manager", "js packages"]',
          'usage_scenarios: ["installing deps"]',
          '---',
          '',
          'Always use pnpm.',
        ].join('\n'),
      ),
    ).toBe(true);
    // Invalid YAML shapes rejected by core's parser.
    expect(
      isValidStructuredMemoryDocument(
        VALID_DOC.replace('name: Prefers pnpm', 'name: [URGENT] Prefers pnpm'),
      ),
    ).toBe(false);
    expect(
      isValidStructuredMemoryDocument(
        VALID_DOC.replace(
          'keywords:\n  - "pnpm package manager"\n  - "javascript tooling"',
          'keywords: [{a: 1}, "js packages"]',
        ),
      ),
    ).toBe(false);
    expect(
      isValidStructuredMemoryDocument(
        VALID_DOC.replace(
          'name: Prefers pnpm',
          'name: Prefers pnpm\nname: Duplicate',
        ),
      ),
    ).toBe(false);
    expect(
      isValidStructuredMemoryDocument(
        VALID_DOC.replace('category: tech_stack', 'category: invented_cat'),
      ),
    ).toBe(false);
    expect(
      isValidStructuredMemoryDocument(
        VALID_DOC.replace('  - "javascript tooling"\n', ''),
      ),
    ).toBe(false);
  });

  it('uses and disposes a detached Config when no active session matches, and blocks untrusted workspaces first', async () => {
    const disposes: Array<() => Promise<void>> = [];
    let disposeCalls = 0;
    const createDetachedConfig = async (cwd: string) => {
      const dispose = async () => {
        disposeCalls++;
      };
      disposes.push(dispose);
      return createFakeConfig({
        cwd,
        projectMemoryDir: projectMemA,
        dispose,
      });
    };

    const plan = {
      items: [
        {
          id: ID_A,
          decision: 'new' as const,
          reason: 'Durable preference',
          documents: [VALID_DOC],
        },
      ],
    };

    const okHost = makeHost({
      getActiveSessionIds: () => [],
      createDetachedConfig,
      runModel: async () => JSON.stringify(plan),
    });
    await expect(
      handleWorkspaceMemoryImportPlan(
        {
          scope: 'user',
          sources: [{ id: ID_A, content: 'I use pnpm' }],
          existing: [],
        },
        okHost,
      ),
    ).resolves.toEqual(plan);
    expect(disposeCalls).toBe(1);

    // Disposes even when the model fails.
    const failingHost = makeHost({
      getActiveSessionIds: () => [],
      createDetachedConfig,
      runModel: async () => {
        throw new Error('upstream down');
      },
    });
    await expect(
      handleWorkspaceMemoryImportPlan(
        {
          scope: 'user',
          sources: [{ id: ID_A, content: 'I use pnpm' }],
          existing: [],
        },
        failingHost,
      ),
    ).rejects.toThrow('upstream down');
    expect(disposeCalls).toBe(2);

    // Untrusted workspace must reject before creating a detached Config.
    const untrustedHost = makeHost({
      getActiveSessionIds: () => [],
      isWorkspaceTrusted: () => false,
      createDetachedConfig,
      runModel: async () => JSON.stringify(plan),
    });
    await expect(
      handleWorkspaceMemoryImportPlan(
        {
          scope: 'user',
          sources: [{ id: ID_A, content: 'I use pnpm' }],
          existing: [],
        },
        untrustedHost,
      ),
    ).rejects.toMatchObject({ code: -32602 });
    expect(disposes).toHaveLength(2);
  });
});
