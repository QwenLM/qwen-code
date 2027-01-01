/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { access, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { expect } from 'vitest';
import { SERVE_CONTROL_EXT_METHODS } from '../../src/child/methods.js';
import type { MemoryImportPlanResult } from '../../src/child/families/memory.js';
import { conformance } from '../conformance.js';
import { callTool, reply } from '../fake-model.js';

type Params = Record<string, unknown>;

const {
  workspaceMemoryRememberAvailability,
  workspaceMemoryRemember,
  workspaceMemoryForget,
  workspaceMemoryDream,
  workspaceMemoryImportPlan,
} = SERVE_CONTROL_EXT_METHODS;

const INVALID_PARAMS = { code: -32602 };

/** Where the memories of the user are, for the daemon too. */
const defaultUserMemory = (runtimeDir: string): string =>
  path.join(runtimeDir, 'memories');

/** Those of the project. The child makes the directory for the first request. */
async function defaultProjectMemory(runtimeDir: string): Promise<string> {
  const entries = await readdir(runtimeDir, { recursive: true });
  const dirs = entries.filter((entry) => path.basename(entry) === 'memory');
  expect(dirs).toHaveLength(1);
  return path.join(runtimeDir, dirs[0]!);
}

/** A memory with everything that a child may want to have in one. */
const memory = (type: 'user' | 'project', text: string): string => `---
name: ${text}
description: ${text}
type: ${type}
category: ${type === 'user' ? 'hobbies' : 'project_introduction'}
keywords:
  - drinks
  - breaks
usage_scenarios:
  - planning a break
---

${text}
`;

conformance.daemonToChildRequest(
  workspaceMemoryRememberAvailability,
  async ({ daemon, project }) => {
    expect(
      await daemon.request(workspaceMemoryRememberAvailability, {
        cwd: project,
      }),
    ).toEqual({ available: true });
  },
);

conformance.daemonToChildRequest(
  workspaceMemoryRemember,
  async ({ daemon, model, act, child, home, project, runtimeDir }) => {
    const remember = (params: Params) =>
      daemon.request(workspaceMemoryRemember, {
        cwd: project,
        contextMode: 'workspace',
        ...params,
      });

    const userDir =
      child.memory?.userDir({ home, runtimeDir }) ??
      defaultUserMemory(runtimeDir);
    const forUser = path.join(userDir, 'tea.md');
    const tea = memory('user', 'The user drinks tea');
    const teaMarker = child.memory?.rememberProposal
      ? model.scriptPlain(() =>
          reply(
            child.memory!.rememberProposal!({
              scope: 'user',
              name: 'tea',
              description: 'User beverage preference',
              type: 'user',
              content: 'The user drinks tea',
            }),
          ),
        )
      : model.scriptQuoted(
          act('createFile', { path: forUser, content: tea }),
          reply('done'),
        );
    expect(
      await remember({
        content: `I drink tea ${teaMarker}`,
        contextMode: 'clean',
        scope: 'user',
      }),
    ).toMatchObject({ filesTouched: [forUser], touchedScopes: ['user'] });
    if (child.memory?.rememberProposal) {
      const saved = await readFile(forUser, 'utf8');
      expect(saved).toContain('name: tea');
      expect(saved).toContain('description: User beverage preference');
      expect(saved).toContain('type: user');
      expect(saved).toContain('\n\nThe user drinks tea\n');
    } else {
      expect(await readFile(forUser, 'utf8')).toBe(tea);
    }

    // The model writes nothing.
    await expect(remember({ content: 'Nothing' })).rejects.toMatchObject({
      code: -32099,
      data: { errorKind: 'remember_no_update' },
    });

    const projectDir = child.memory?.projectDir
      ? await child.memory.projectDir({ home, runtimeDir, project })
      : await defaultProjectMemory(runtimeDir);
    const forProject = path.join(projectDir, 'cups.md');
    const cups = memory('project', 'The project counts cups');
    const cupsMarker = child.memory?.rememberProposal
      ? model.scriptPlain(() =>
          reply(
            child.memory!.rememberProposal!({
              scope: 'project',
              name: 'cups',
              description: 'Project cup counter',
              type: 'project',
              content: 'The project counts cups',
            }),
          ),
        )
      : model.scriptQuoted(
          act('createFile', { path: forProject, content: cups }),
          reply('done'),
        );
    expect(
      await remember({ content: `We count cups ${cupsMarker}` }),
    ).toMatchObject({ filesTouched: [forProject], touchedScopes: ['project'] });
    if (child.memory?.rememberProposal) {
      const saved = await readFile(forProject, 'utf8');
      expect(saved).toContain('name: cups');
      expect(saved).toContain('description: Project cup counter');
      expect(saved).toContain('type: project');
      expect(saved).toContain('\n\nThe project counts cups\n');
    } else {
      expect(await readFile(forProject, 'utf8')).toBe(cups);
    }

    for (const refused of [
      { content: ' ' },
      { content: 'x'.repeat(65 * 1024) },
      { content: 'Tea', contextMode: 'unknown' },
      { content: 'Tea', scope: 'unknown' },
    ]) {
      await expect(
        remember(refused),
        JSON.stringify(refused).slice(0, 80),
      ).rejects.toMatchObject(INVALID_PARAMS);
    }
  },
);

conformance.daemonToChildRequest(
  workspaceMemoryForget,
  async ({ daemon, model, child, home, project, runtimeDir }) => {
    const forget = (params: Params) =>
      daemon.request(workspaceMemoryForget, { cwd: project, ...params });
    const text = 'The user likes green chairs';
    const userDir =
      child.memory?.userDir({ home, runtimeDir }) ??
      defaultUserMemory(runtimeDir);
    const filePath = path.join(userDir, 'chairs.md');
    await mkdir(path.dirname(filePath), { recursive: true });
    await writeFile(filePath, memory('user', text));

    // It is not a memory of the project.
    const nothing = {
      removedEntries: [],
      touchedTopics: [],
      touchedScopes: [],
    };
    const projectMarker = child.memory?.forgetReply
      ? ` ${model.scriptPlain(() => reply(child.memory!.forgetReply!([])))}`
      : '';
    expect(
      await forget({ query: `${text}${projectMarker}`, scope: 'project' }),
    ).toMatchObject(nothing);
    await access(filePath);
    // Delete the matching user memory.
    const candidateId =
      child.memory?.forgetCandidateId?.('user', 'chairs.md') ??
      'user:chairs.md';
    const userMarker = child.memory?.forgetReply
      ? ` ${model.scriptPlain(() => reply(child.memory!.forgetReply!([candidateId])))}`
      : '';
    expect(await forget({ query: `${text}${userMarker}` })).toMatchObject({
      removedEntries: [{ topic: 'user', summary: text, filePath }],
      touchedTopics: ['user'],
      touchedScopes: ['user'],
    });
    await expect(access(filePath)).rejects.toMatchObject({ code: 'ENOENT' });
    const emptyMarker = child.memory?.forgetReply
      ? ` ${model.scriptPlain(() => reply(child.memory!.forgetReply!([])))}`
      : '';
    expect(await forget({ query: `${text}${emptyMarker}` })).toMatchObject(
      nothing,
    );

    for (const refused of [
      { query: ' ' },
      { query: 'x'.repeat(65 * 1024) },
      { query: text, scope: 'unknown' },
    ]) {
      await expect(
        forget(refused),
        JSON.stringify(refused).slice(0, 80),
      ).rejects.toMatchObject(INVALID_PARAMS);
    }
  },
);

conformance.daemonToChildRequest(
  workspaceMemoryDream,
  async ({ daemon, model, act, project, runtimeDir }) => {
    const dream = () => daemon.request(workspaceMemoryDream, { cwd: project });
    const nothing = { touchedTopics: [], dedupedEntries: 0 };
    expect(await dream()).toMatchObject(nothing);

    const dir = await defaultProjectMemory(runtimeDir);
    const tidied = path.join(dir, 'tidied.md');
    const marker = model.scriptQuoted(
      act('createFile', {
        path: tidied,
        content: memory('project', 'The project counts spoons'),
      }),
      reply('done'),
    );
    // The child tells the model the names of the files.
    await writeFile(
      path.join(dir, `${marker}.md`),
      memory('project', 'The project counts forks'),
    );
    expect(await dream()).toMatchObject({
      touchedTopics: ['project'],
      dedupedEntries: 0,
    });
    await access(tidied);
    // The model has no more to do.
    expect(await dream()).toMatchObject(nothing);
  },
);

conformance.daemonToChildRequest(
  workspaceMemoryImportPlan,
  async ({ daemon, model, child }) => {
    const [tea, cups] = ['a'.repeat(64), 'b'.repeat(64)];
    const plan: MemoryImportPlanResult = {
      items: [
        {
          id: tea,
          decision: 'new',
          reason: 'Not known yet',
          documents: [memory('user', 'The user drinks tea')],
        },
        {
          id: cups,
          decision: 'duplicate',
          reason: 'Known already',
          documents: [],
        },
      ],
    };
    const { giveImportPlan } = child.toolCalls;
    const marker = giveImportPlan
      ? model.scriptQuoted(callTool(giveImportPlan(plan)))
      : model.scriptPlain(() => reply(JSON.stringify(plan)));

    expect(
      await daemon.request(workspaceMemoryImportPlan, {
        scope: 'user',
        sources: [
          { id: tea, content: `I drink tea ${marker}` },
          { id: cups, content: 'I own a cup' },
        ],
        existing: [
          { ref: 'cup.md', content: memory('user', 'The user owns a cup') },
          { ref: 'plate.md', content: 'About plates', indexOnly: true },
        ],
      }),
    ).toEqual(plan);
    const asked = JSON.stringify(model.requests(marker)[0]?.messages);
    expect(asked).toContain('I own a cup');
    expect(asked).toContain('The user owns a cup');
  },
);
