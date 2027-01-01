/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import { expect, vi } from 'vitest';
import {
  SERVE_CONTROL_EXT_METHODS,
  SERVE_STATUS_EXT_METHODS,
} from '../../src/child/methods.js';
import type {
  ServeSessionAgentsStatus,
  ServeSessionAgentTrace,
  ServeSessionTeamStatus,
} from '../../src/child/families/agents.js';
import { conformance } from '../conformance.js';
import type { Daemon } from '../daemon.js';
import { callTool, hang, reply, type Step } from '../fake-model.js';

type Params = Record<string, unknown>;

const { sessionAgents, sessionAgentTrace, sessionTeam } =
  SERVE_STATUS_EXT_METHODS;
const { sessionForkAgent, workspaceAgentGenerate } = SERVE_CONTROL_EXT_METHODS;

const INVALID_PARAMS = { code: -32602 };
const WAIT = { timeout: 30_000 };

const agentsOf = async (
  daemon: Daemon,
  sessionId: string,
): Promise<ServeSessionAgentsStatus> =>
  (await daemon.request(sessionAgents, {
    sessionId,
  })) as unknown as ServeSessionAgentsStatus;

conformance.daemonToChildRequest(
  sessionForkAgent,
  async ({ daemon, model, take }) => {
    const sessionId = await daemon.newSession();
    await take(sessionId, [], 'The word is PING.');

    const marker = model.scriptQuoted(reply('PONG'));
    const directive = `Say the word ${marker}`;
    expect(
      await daemon.request(sessionForkAgent, { sessionId, directive }),
    ).toEqual({
      sessionId,
      description: expect.stringMatching(/^Say the word/),
      launched: true,
    });
    await vi.waitFor(
      () =>
        expect(JSON.stringify(model.requests(marker)[0]?.messages)).toContain(
          'The word is PING.',
        ),
      WAIT,
    );

    for (const refused of [
      { sessionId, directive: ' ' },
      { directive },
      { sessionId: randomUUID(), directive },
    ]) {
      await expect(
        daemon.request(sessionForkAgent, refused),
        JSON.stringify(refused),
      ).rejects.toMatchObject(INVALID_PARAMS);
    }
  },
);

conformance.daemonToChildRequest(
  workspaceAgentGenerate,
  async ({ daemon, model, child }) => {
    const agent = {
      name: 'line-counter',
      description: 'Use this agent when lines need to be counted.',
      systemPrompt: 'You count lines.',
    };
    const { giveAgent } = child.toolCalls;
    const marker = model.scriptQuoted(
      giveAgent ? callTool(giveAgent(agent)) : reply(JSON.stringify(agent)),
    );
    const generate = (description: string) =>
      daemon.request(workspaceAgentGenerate, { description });
    expect(await generate(`Counts lines ${marker}`)).toEqual(agent);

    for (const refused of [' ', 'x'.repeat(4097)]) {
      await expect(
        generate(refused),
        refused.slice(0, 10),
      ).rejects.toMatchObject(INVALID_PARAMS);
    }
  },
);

conformance.daemonToChildRequest(
  sessionAgents,
  async ({ daemon, model, act, take }) => {
    const sessionId = await daemon.newSession();
    expect(await agentsOf(daemon, sessionId)).toEqual({
      v: 1,
      sessionId,
      now: expect.any(Number),
      tasks: [],
    });

    const ends = `Count ${model.script(reply('COUNTED'))}`;
    const waits = `Wait ${model.script(hang())}`;
    const background = true;
    await take(sessionId, [
      act('startAgent', {
        description: 'Counts lines',
        prompt: ends,
        background,
      }),
      act('startAgent', {
        description: 'Never ends',
        prompt: waits,
        background,
      }),
    ]);
    const agent = {
      kind: 'agent',
      id: expect.stringMatching(/./),
      label: expect.any(String),
      startTime: expect.any(Number),
      runtimeMs: expect.any(Number),
      isBackgrounded: true,
    };
    await vi.waitFor(async () => {
      const { tasks } = await agentsOf(daemon, sessionId);
      expect(tasks).toHaveLength(2);
      expect(tasks).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            ...agent,
            description: 'Counts lines',
            status: 'completed',
            endTime: expect.any(Number),
          }),
          expect.objectContaining({
            ...agent,
            description: 'Never ends',
            status: 'running',
          }),
        ]),
      );
    }, WAIT);

    // Another session has none of them.
    expect(await agentsOf(daemon, await daemon.newSession())).toMatchObject({
      tasks: [],
    });
    await expect(daemon.request(sessionAgents, {})).rejects.toMatchObject(
      INVALID_PARAMS,
    );
  },
);

conformance.daemonToChildRequest(
  sessionAgentTrace,
  async ({ daemon, model, act, take }) => {
    const sessionId = await daemon.newSession();
    const trace = async (params: Params = {}) =>
      (await daemon.request(sessionAgentTrace, {
        sessionId,
        ...params,
      })) as unknown as ServeSessionAgentTrace;
    const nothing = { nodes: [], rootAgentIds: [], warnings: [] };
    expect(await trace()).toEqual({ v: 1, sessionId, ...nothing });

    const start = (description: string, ...steps: Step[]) =>
      act('startAgent', {
        description,
        prompt: `Count ${model.script(...steps, reply('COUNTED'))}`,
        background: false,
      });
    await take(sessionId, [start('Outer', start('Inner')), start('Alone')]);
    const { nodes, rootAgentIds, warnings } = await trace();
    expect(nodes).toHaveLength(3);
    const idOf = (name: string): string =>
      nodes.find(({ description }) => description === name)!.agentId;
    const [outerId, innerId, aloneId] = ['Outer', 'Inner', 'Alone'].map(idOf);
    const node = {
      agentId: expect.stringMatching(/./),
      agentType: expect.stringMatching(/./),
      parentSessionId: sessionId,
      createdAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT/),
      lineageState: 'complete',
    };
    expect(nodes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          ...node,
          description: 'Outer',
          parentAgentId: null,
          rootAgentId: outerId,
        }),
        expect.objectContaining({
          ...node,
          description: 'Inner',
          parentAgentId: outerId,
          rootAgentId: outerId,
        }),
        expect.objectContaining({
          ...node,
          description: 'Alone',
          parentAgentId: null,
          rootAgentId: aloneId,
        }),
      ]),
    );
    expect(rootAgentIds.toSorted()).toEqual([outerId, aloneId].toSorted());
    expect(warnings).toEqual([]);

    const tree = await trace({ rootAgentId: outerId });
    expect(tree.nodes.map(({ agentId }) => agentId).toSorted()).toEqual(
      [outerId, innerId].toSorted(),
    );
    expect(tree.rootAgentIds).toEqual([outerId]);
    expect(await trace({ rootAgentId: 'none' })).toMatchObject(nothing);
    for (const rootAgentId of ['', 'x'.repeat(501)]) {
      await expect(
        trace({ rootAgentId }),
        rootAgentId.slice(0, 10),
      ).rejects.toMatchObject(INVALID_PARAMS);
    }
  },
);

conformance.daemonToChildRequest(
  sessionTeam,
  async ({ daemon, child, act, take }) => {
    const sessionId = await daemon.newSession();
    const team = async (params: Params = {}) =>
      (await daemon.request(sessionTeam, {
        sessionId,
        ...params,
      })) as unknown as ServeSessionTeamStatus;
    const none = { v: 1, sessionId, team: null };
    // A child without this tool gives every session a team.
    const { createTeam } = child.toolCalls;
    expect(await team()).toMatchObject(
      createTeam
        ? { ...none, state: 'not_found' }
        : { state: 'persisted', team: { members: [{ isLead: true }] } },
    );

    await take(sessionId, [
      ...(createTeam ? [callTool(createTeam({ name: 'counters' }))] : []),
      act('startTeammate', { name: 'first', prompt: 'Count the lines' }),
    ]);
    const live = await team();
    const member = {
      agentId: expect.stringMatching(/./),
      status: expect.stringMatching(/^(running|idle|completed)$/),
    };
    expect(live).toEqual({
      v: 1,
      sessionId,
      state: 'live',
      team: expect.objectContaining({
        name: expect.stringMatching(/./),
        createdAt: expect.any(Number),
        leadAgentId: expect.stringMatching(/./),
        members: [
          expect.objectContaining({
            ...member,
            name: expect.any(String),
            isLead: true,
          }),
          expect.objectContaining({ ...member, name: 'first', isLead: false }),
        ],
        tasks: [],
        updatedAt: expect.any(Number),
      }),
    });

    const { name: teamName, createdAt } = live.team!;
    expect(await team({ teamName, createdAt })).toMatchObject({
      state: 'live',
      team: { name: teamName, createdAt },
    });
    expect(await team({ teamName, createdAt: createdAt + 1 })).toEqual({
      ...none,
      state: 'replaced',
    });
    expect(await team({ teamName: 'no-such-team' })).toEqual({
      ...none,
      state: 'ended',
    });
    for (const refused of [
      { teamName: ' ' },
      { teamName: 'x'.repeat(129) },
      { createdAt: 0 },
    ]) {
      await expect(
        team(refused),
        JSON.stringify(refused),
      ).rejects.toMatchObject(INVALID_PARAMS);
    }
  },
);
