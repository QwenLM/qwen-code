/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { expect, vi } from 'vitest';
import type { MethodName } from '../../src/child/contract.js';
import {
  DAEMON_OWNED_STANDALONE_CREATION_KEY,
  type ManagedConversationBindingParams,
} from '../../src/child/families/lifecycle.js';
import {
  ACTIVE_WORK_HEARTBEAT_META_KEY,
  CHANNEL_LIVENESS_META_KEY,
  CHANNEL_STARTUP_PROFILE_META_KEY,
  EXTERNAL_TOOL_GUARD_READY_META_KEY,
  SESSION_RETIREMENT_RECEIPT_META_KEY,
  SESSION_SOURCE_META_KEY,
} from '../../src/child/meta-keys.js';
import {
  ACTIVE_WORK_NOTIFICATION_METHOD,
  PREPARE_SHUTDOWN_EXT_METHOD,
  SERVE_CONTROL_EXT_METHODS,
  SERVE_STATUS_EXT_METHODS,
} from '../../src/child/methods.js';
import type { OptionalCapability } from '../child-under-test.js';
import { conformance } from '../conformance.js';
import type { Daemon } from '../daemon.js';
import { hang, reply } from '../fake-model.js';
import initializeRequest from '../initialize-request.json' with { type: 'json' };
import { directoryIdentityFromStat } from '../sandbox.js';

const TEXT = expect.stringMatching(/./);
const WAIT = { timeout: 30_000 };
const OFFERED = initializeRequest._meta;

// The answers that make the bridge use what it offered.
const ACCEPTED: Record<OptionalCapability, unknown> = {
  [ACTIVE_WORK_HEARTBEAT_META_KEY]: {
    v: OFFERED[ACTIVE_WORK_HEARTBEAT_META_KEY].v,
    // Both may differ from the offer.
    intervalMs: expect.any(Number),
    categories: expect.any(Array),
  },
  [CHANNEL_LIVENESS_META_KEY]: OFFERED[CHANNEL_LIVENESS_META_KEY],
  [CHANNEL_STARTUP_PROFILE_META_KEY]: expect.objectContaining(
    OFFERED[CHANNEL_STARTUP_PROFILE_META_KEY],
  ),
  [SESSION_RETIREMENT_RECEIPT_META_KEY]:
    OFFERED[SESSION_RETIREMENT_RECEIPT_META_KEY],
};

conformance.scenario(
  'answers the handshake',
  async ({ daemon, child: { unsupported } }) => {
    const { protocolVersion, _meta } = await daemon.handshake;
    expect(protocolVersion).toBe(initializeRequest.protocolVersion);
    // The daemon refuses a child without the guard.
    expect(_meta?.[EXTERNAL_TOOL_GUARD_READY_META_KEY]).toBe('required-v1');
    for (const [key, accepted] of Object.entries(ACCEPTED)) {
      const lacking =
        unsupported.capabilities?.[key as OptionalCapability] !== undefined;
      expect(_meta?.[key], key).toEqual(lacking ? undefined : accepted);
    }
  },
);

conformance.scenario(
  'opens a session under the id the daemon asks for',
  async ({ daemon }) => {
    const sessionId = randomUUID();
    expect(await daemon.newSession(sessionId)).toBe(sessionId);
  },
);

conformance.scenario(
  "answers a prompt with the model's reply",
  async ({ daemon, model }) => {
    const sessionId = await daemon.newSession();
    const marker = model.script(reply('PONG'));

    const { stopReason } = await daemon.prompt(sessionId, `PING ${marker}`);

    expect(stopReason).toBe('end_turn');
    expect(daemon.answerText(sessionId)).toBe('PONG');
  },
);

conformance.scenario(
  'ends a cancelled prompt and takes the next one',
  async ({ daemon, model }) => {
    const sessionId = await daemon.newSession();
    const waiting = model.script(hang());
    const turn = daemon.prompt(sessionId, `Wait ${waiting}`);
    let finished = false;
    try {
      await vi.waitFor(() => expect(model.requests(waiting)).toHaveLength(1), {
        timeout: 30_000,
      });

      await daemon.cancel(sessionId);

      const result = await turn;
      finished = true;
      expect(result.stopReason).toBe('cancelled');
    } finally {
      if (!finished) {
        void turn.catch(() => {});
        await daemon.cancel(sessionId).catch(() => {});
      }
    }
    const next = model.script(reply('PONG'));
    expect(await daemon.prompt(sessionId, `PING ${next}`)).toMatchObject({
      stopReason: 'end_turn',
    });
    expect(daemon.answerText(sessionId)).toMatch(/PONG$/);
  },
);

conformance.daemonToChildRequest(
  SERVE_CONTROL_EXT_METHODS.sessionClose,
  async ({ daemon, model }) => {
    const { sessionClose } = SERVE_CONTROL_EXT_METHODS;
    const sessionId = await daemon.newSession();
    const otherSessionId = await daemon.newSession();

    expect(
      await daemon.request(sessionClose, { sessionId, drainTimeoutMs: 5000 }),
    ).toEqual({ sessionId, closed: true });
    await expect(daemon.request(sessionClose, {})).rejects.toMatchObject({
      code: -32602,
    });

    const marker = model.script(reply('PONG'));
    await expect(
      daemon.prompt(sessionId, `PING ${marker}`),
    ).rejects.toBeDefined();
    expect(model.requests(marker)).toEqual([]);

    const next = model.script(reply('PONG'));
    expect(await daemon.prompt(otherSessionId, `PING ${next}`)).toMatchObject({
      stopReason: 'end_turn',
    });
    expect(daemon.answerText(otherSessionId)).toBe('PONG');
  },
);

conformance.daemonToChildRequest(
  SERVE_STATUS_EXT_METHODS.channelPing,
  async ({ daemon }) => {
    const { channelPing } = SERVE_STATUS_EXT_METHODS;
    for (const nonce of [0, 41]) {
      expect(await daemon.request(channelPing, { v: 1, nonce })).toEqual({
        v: 1,
        nonce,
      });
    }
    for (const params of [{ v: 1, nonce: -1 }, { v: 1 }, { v: 2, nonce: 1 }]) {
      await expect(daemon.request(channelPing, params)).rejects.toMatchObject({
        code: -32602,
      });
    }
  },
);

conformance.daemonToChildRequest(
  SERVE_STATUS_EXT_METHODS.workspaceResource,
  async ({ daemon, project }) => {
    const { rssBytes, cpuPercent } = await daemon.request(
      SERVE_STATUS_EXT_METHODS.workspaceResource,
      { cwd: project },
    );
    expect(rssBytes).toBeGreaterThan(0);
    expect(cpuPercent).toBeGreaterThanOrEqual(0);
    expect(cpuPercent).toBeLessThanOrEqual(100);
  },
);

conformance.daemonToChildRequest(
  SERVE_CONTROL_EXT_METHODS.sessionCd,
  async ({ daemon, project }) => {
    const { sessionCd } = SERVE_CONTROL_EXT_METHODS;
    const sessionId = await daemon.newSession();
    const inside = path.join(project, 'inside');
    await mkdir(inside);
    const allowedRoots = [project];

    expect(
      await daemon.request(sessionCd, {
        sessionId,
        path: inside,
        allowedRoots,
      }),
    ).toEqual({
      previousCwd: project,
      newCwd: inside,
      warnings: expect.any(Array),
    });

    // The daemon turns `errorKind` into the status of its own answer.
    await expect(
      daemon.request(sessionCd, {
        sessionId,
        path: path.dirname(project),
        allowedRoots,
      }),
    ).rejects.toMatchObject({
      code: -32004,
      data: { errorKind: 'containment_violation' },
    });
    await expect(
      daemon.request(sessionCd, {
        sessionId,
        path: path.join(project, 'none'),
      }),
    ).rejects.toMatchObject({
      code: -32002,
      data: { errorKind: 'directory_not_found' },
    });
    await expect(
      daemon.request(sessionCd, { sessionId, path: 'inside' }),
    ).rejects.toMatchObject({ code: -32602 });

    // None of the refused changes moved the session.
    expect(
      await daemon.request(sessionCd, { sessionId, path: project }),
    ).toMatchObject({ previousCwd: inside, newCwd: project });
  },
);

/** A new session that is to work in a directory of its own. */
async function standaloneSession(daemon: Daemon, home: string) {
  const sessionId = randomUUID();
  // Nobody else may use either directory.
  const mode = 0o700;
  const root = path.join(home, 'conversations');
  await mkdir(root, { recursive: true, mode });
  const hash = createHash('sha256').update(sessionId).digest('hex');
  const name = `conversation-${hash}`;
  const directory = path.join(root, name);
  await mkdir(directory, { mode });
  await daemon.newSession(sessionId, root, {
    [SESSION_SOURCE_META_KEY]: {
      sourceType: 'standalone',
      [DAEMON_OWNED_STANDALONE_CREATION_KEY]: true,
    },
  });
  const binding: ManagedConversationBindingParams = {
    sessionId,
    conversationDirectoryExpectation: {
      canonicalSessionId: sessionId,
      root: directoryIdentityFromStat(root, await lstat(root)),
      child: {
        name,
        ...directoryIdentityFromStat(directory, await lstat(directory)),
      },
    },
  };
  return {
    sessionId,
    binding,
    move: () =>
      daemon.request(SERVE_CONTROL_EXT_METHODS.sessionCd, {
        ...binding,
        path: directory,
        allowedRoots: [root],
        managedRelocation: 'live-conversation',
      }),
    /** Requires that it is too early for this, not that nobody knows it. */
    async refuses(method: MethodName): Promise<void> {
      const answer = await daemon.request(method, binding).catch((error) => {
        if (error.code === -32601) throw error;
        return error;
      });
      expect(answer).toMatchObject({
        code: -32004,
        data: { errorKind: TEXT },
      });
    },
  };
}

conformance.daemonToChildRequest(
  SERVE_CONTROL_EXT_METHODS.sessionManagedConversationBindingCommit,
  async ({ daemon, home }) => {
    const { sessionManagedConversationBindingCommit: commit } =
      SERVE_CONTROL_EXT_METHODS;
    const { sessionId, binding, move, refuses } = await standaloneSession(
      daemon,
      home,
    );
    await refuses(commit);
    await move();

    // The daemon sends it again when an answer was lost.
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(await daemon.request(commit, binding)).toEqual({
        sessionId,
        committed: true,
      });
    }
    await expect(daemon.request(commit, { sessionId })).rejects.toMatchObject({
      code: -32004,
    });
  },
);

conformance.daemonToChildRequest(
  SERVE_CONTROL_EXT_METHODS.sessionManagedConversationBindingRelease,
  async ({ daemon, home, model }) => {
    const {
      sessionManagedConversationBindingCommit: commit,
      sessionManagedConversationBindingRelease: release,
    } = SERVE_CONTROL_EXT_METHODS;
    const { sessionId, binding, move, refuses } = await standaloneSession(
      daemon,
      home,
    );
    await refuses(release);
    await move();
    await refuses(release);
    await daemon.request(commit, binding);
    const marker = model.script(reply('PONG'));
    const prompt = () => daemon.prompt(sessionId, `PING ${marker}`);
    await expect(prompt()).rejects.toMatchObject({ code: -32004 });

    for (let attempt = 0; attempt < 2; attempt++) {
      expect(await daemon.request(release, binding)).toEqual({
        sessionId,
        released: true,
      });
    }
    await prompt();
    expect(daemon.answerText(sessionId)).toContain('PONG');
  },
);

conformance.daemonToChildRequest(
  SERVE_CONTROL_EXT_METHODS.sessionParent,
  async ({ daemon }) => {
    const { sessionParent } = SERVE_CONTROL_EXT_METHODS;
    const sessionId = await daemon.newSession();
    const parentSessionId = await daemon.newSession();

    // The daemon sends it again when an answer was lost.
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(
        await daemon.request(sessionParent, { sessionId, parentSessionId }),
      ).toEqual({ sessionId, parentSessionId, persisted: true });
    }
    await expect(
      daemon.request(sessionParent, { sessionId }),
    ).rejects.toMatchObject({ code: -32602 });
  },
);

conformance.daemonToChildRequest(
  SERVE_CONTROL_EXT_METHODS.sessionSource,
  async ({ daemon }) => {
    const { sessionSource } = SERVE_CONTROL_EXT_METHODS;
    const sessionId = await daemon.newSession();
    const source = {
      sessionId,
      sourceType: 'default',
      sourceId: 'conformance:1',
    };

    // A session keeps its first source. The daemon may send it again.
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(await daemon.request(sessionSource, source)).toEqual({
        ...source,
        persisted: true,
      });
    }
    const other = { sessionId, sourceType: 'default' };
    expect(await daemon.request(sessionSource, other)).toEqual({
      ...other,
      persisted: false,
      reason: 'write_not_confirmed',
    });

    // Only the daemon may use `standalone`, and it says so in the request.
    for (const refused of [{}, { sourceType: 'standalone' }]) {
      await expect(
        daemon.request(sessionSource, { sessionId, ...refused }),
      ).rejects.toMatchObject({ code: -32602 });
    }
  },
);

conformance.daemonToChildRequest(
  SERVE_CONTROL_EXT_METHODS.workspaceChange,
  async ({ daemon, project }) => {
    const { workspaceChange } = SERVE_CONTROL_EXT_METHODS;
    await daemon.newSession();
    const extra = path.join(path.dirname(project), 'changed');
    await mkdir(extra);
    const change = { v: 1, tightening: false, cwd: project };

    const changes = [
      { kind: 'permissions', scope: 'workspace' },
      { kind: 'settings' },
      { kind: 'sessionWorkflow', enabled: false },
      { kind: 'modelProviders' },
      { kind: 'skills', reason: 'all' },
      { kind: 'directories', action: 'add', path: extra },
      { kind: 'directories', action: 'remove', path: extra },
    ];
    for (const [index, params] of changes.entries()) {
      const revision = index + 1;
      expect(
        await daemon.request(workspaceChange, {
          ...change,
          revision,
          ...params,
        }),
        params.kind,
      ).toMatchObject({ v: 1, revision, acknowledged: true });
    }

    // An acknowledgement would tell the daemon that the sessions have it.
    for (const params of [
      { revision: 9, kind: 'unknown' },
      { kind: 'settings' },
    ]) {
      await expect(
        daemon.request(workspaceChange, { ...change, ...params }),
      ).rejects.toMatchObject({ code: -32602 });
    }
  },
);

conformance.daemonToChildRequest(
  SERVE_CONTROL_EXT_METHODS.workspaceDirectories,
  async ({ daemon, project }) => {
    const { workspaceDirectories } = SERVE_CONTROL_EXT_METHODS;
    const extra = path.join(path.dirname(project), 'extra');
    await mkdir(extra);
    const result = (directories: string[], changed: boolean) => ({
      primaryDirectory: project,
      directories,
      changed,
      warnings: expect.any(Array),
    });
    const add = { action: 'add', path: extra };
    const remove = { action: 'remove', path: extra };

    expect(await daemon.request(workspaceDirectories, add)).toEqual(
      result([extra], true),
    );
    expect(await daemon.request(workspaceDirectories, add)).toEqual(
      result([extra], false),
    );
    expect(await daemon.request(workspaceDirectories, remove)).toEqual(
      result([], true),
    );

    // The daemon turns `errorKind` into the status of its own answer.
    await expect(
      daemon.request(workspaceDirectories, {
        action: 'add',
        path: path.join(project, 'none'),
      }),
    ).rejects.toMatchObject({
      code: -32002,
      data: { errorKind: 'directory_not_found' },
    });
    await expect(
      daemon.request(workspaceDirectories, { action: 'add', path: 'extra' }),
    ).rejects.toMatchObject({ code: -32602 });
  },
);

conformance.daemonToChildRequest(
  SERVE_CONTROL_EXT_METHODS.workspaceReload,
  async ({ daemon, model, project }) => {
    const { workspaceReload } = SERVE_CONTROL_EXT_METHODS;
    const idle = await daemon.newSession();
    const busy = await daemon.newSession();
    const waiting = model.script(hang());
    const turn = daemon.prompt(busy, `Wait ${waiting}`);
    let finished = false;
    try {
      await vi.waitFor(() => expect(model.requests(waiting)).toHaveLength(1), {
        timeout: 30_000,
      });

      const reload = await daemon.request(workspaceReload, { cwd: project });
      expect(reload).toEqual({
        env: { updatedKeys: expect.any(Array), removedKeys: expect.any(Array) },
        changedKeys: expect.any(Array),
        sessionsRefreshed: expect.arrayContaining([idle]),
        sessionsSkipped: expect.arrayContaining([busy]),
      });
      expect(reload['sessionsRefreshed']).not.toContain(busy);
      await daemon.cancel(busy);
      await turn;
      finished = true;
    } finally {
      if (!finished) {
        void turn.catch(() => {});
        await daemon.cancel(busy).catch(() => {});
      }
    }

    expect(
      await daemon.request(workspaceReload, {
        cwd: project,
        modelPreferencesOnly: true,
      }),
    ).toEqual({
      sessionsRefreshed: expect.any(Array),
      sessionsSkipped: expect.any(Array),
    });
    expect(
      await daemon.request(workspaceReload, {
        cwd: project,
        generatedUiOnly: true,
      }),
    ).toEqual({ restartRequired: expect.any(Boolean) });
  },
);

conformance.childToDaemonNotification(
  ACTIVE_WORK_NOTIFICATION_METHOD,
  async ({ daemon }) => {
    const sessionsIn = (params: Record<string, unknown>) =>
      params['sessions'] as Array<{ sessionId: string; holds: unknown[] }>;
    const lists = (sessionId: string) => (params: Record<string, unknown>) =>
      sessionsIn(params).some((session) => session.sessionId === sessionId);
    const kept = await daemon.newSession();
    const closed = await daemon.newSession();

    const before = await daemon.nextNotification(
      ACTIVE_WORK_NOTIFICATION_METHOD,
      lists(closed),
    );
    expect(before).toMatchObject({ v: 1, seq: expect.any(Number) });
    // Every report names all sessions. One without holds may be closed.
    expect(sessionsIn(before)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ sessionId: kept, holds: [] }),
        expect.objectContaining({ sessionId: closed, holds: [] }),
      ]),
    );

    await daemon.request(SERVE_CONTROL_EXT_METHODS.sessionClose, {
      sessionId: closed,
      drainTimeoutMs: 5000,
    });

    await daemon.nextNotification(
      ACTIVE_WORK_NOTIFICATION_METHOD,
      (params) =>
        (params['seq'] as number) > (before['seq'] as number) &&
        lists(kept)(params) &&
        !lists(closed)(params),
    );
  },
);

conformance.daemonToChildRequest(
  PREPARE_SHUTDOWN_EXT_METHOD,
  async ({ daemon, project, act, take, restart }) => {
    expect(await daemon.request(PREPARE_SHUTDOWN_EXT_METHOD, {})).toEqual({});
    const next = await restart();
    try {
      // Without this the daemon would not send the request.
      const { _meta } = await next.handshake;
      expect(_meta?.[PREPARE_SHUTDOWN_EXT_METHOD]).toBe(1);

      const sessionId = await next.newSession();
      const pidFile = path.join(project, 'shell.pid');
      const command = `echo $$ > '${pidFile}'; sleep 60`;
      await take(sessionId, act('runInBackground', { command }));
      const pid = await vi.waitFor(async () => {
        const text = await readFile(pidFile, 'utf8');
        expect(text).toMatch(/^\d+\n$/);
        return Number(text);
      }, WAIT);
      await next.request(PREPARE_SHUTDOWN_EXT_METHOD, {});
      await vi.waitFor(
        () => expect(() => process.kill(pid, 0)).toThrow('ESRCH'),
        WAIT,
      );
      await expect(next.newSession()).rejects.toBeDefined();
    } finally {
      await restart();
    }
  },
);
