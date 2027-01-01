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
    storage: {
      getProjectMemoryTempDir: () => options.projectMemoryDir,
    },
  } as unknown as Config;
}

describe('workspace memory import/plan', () => {
  let root: string;
  let workspaceA: string;
  let workspaceB: string;
  let projectMemA: string;
  let prevConfigDir: string | undefined;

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
    prevConfigDir = process.env['QWEN_CONFIG_DIR'];
    process.env['QWEN_CONFIG_DIR'] = path.join(root, 'qwen-home');
  });

  afterEach(async () => {
    if (prevConfigDir === undefined) {
      delete process.env['QWEN_CONFIG_DIR'];
    } else {
      process.env['QWEN_CONFIG_DIR'] = prevConfigDir;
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
    const host = makeHost({
      runModel: async (req) => {
        capturedPrompt = req.prompt;
        return '```json\n' + JSON.stringify(plan) + '\n```';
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
    ];
    for (const answer of badAnswers) {
      const host = makeHost({ runModel: async () => answer });
      await expect(
        handleWorkspaceMemoryImportPlan(validParams, host),
      ).rejects.toThrow();
    }
  });

  it('validates structured memory frontmatter rules', () => {
    expect(isValidStructuredMemoryDocument(VALID_DOC)).toBe(true);
    expect(
      isValidStructuredMemoryDocument(
        [
          '---',
          'name: [URGENT] Prefers pnpm',
          'description: "Prefers pnpm"',
          'type: user',
          'category: tech_stack',
          'keywords:',
          '- "pnpm manager"',
          '- "js packages"',
          'usage_scenarios:',
          '- "installing deps"',
          '---',
          '',
          'Always use pnpm.',
        ].join('\n'),
      ),
    ).toBe(true);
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
});
