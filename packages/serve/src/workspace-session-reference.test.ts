/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SessionReferenceService } from '@qwen-code/qwen-code-core/services/session-reference-service.js';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import {
  createWorkspaceRegistry,
  type WorkspaceRegistry,
  type WorkspaceRuntime,
} from './workspace-registry.js';
import { createWorkspaceRuntimeSessionService } from './workspace-runtime-storage.js';
import { readWorkspaceSessionReference } from './workspace-session-reference.js';

describe('cross-workspace session references', () => {
  const sessionId = randomUUID();
  let root: string;
  let registry: WorkspaceRegistry;
  let receiver: WorkspaceRuntime;
  let source: WorkspaceRuntime;
  let workspaceGeneration: string;

  function runtime(name: string): WorkspaceRuntime {
    return {
      primary: name === 'receiver',
      workspaceId: name,
      workspaceCwd: join(root, name),
      sessionRuntimeBaseDir: join(root, name + '-storage'),
      trusted: true,
      env: { mode: 'parent-process', overlayKeys: [] },
      bridge: { hasSessionOrPendingRegistration: () => false },
      routeFileSystemFactory: {},
    } as unknown as WorkspaceRuntime;
  }

  async function seed(
    owner: WorkspaceRuntime,
    text: string,
    sourceType = 'default',
    state: 'active' | 'archived' = 'active',
  ) {
    const service = createWorkspaceRuntimeSessionService(owner);
    const file = join(
      service.getChatsDirForArchiveState(state),
      sessionId + '.jsonl',
    );
    const common = {
      sessionId,
      cwd: owner.workspaceCwd,
      timestamp: new Date().toISOString(),
    };
    const uuid = randomUUID();
    const records = [
      {
        ...common,
        uuid,
        parentUuid: null,
        type: 'system',
        subtype: 'session_source',
        systemPayload: { sourceType },
      },
      {
        ...common,
        uuid: randomUUID(),
        parentUuid: uuid,
        type: 'user',
        message: { role: 'user', parts: [{ text }] },
      },
    ];
    await mkdir(dirname(file), { recursive: true });
    await writeFile(
      file,
      records.map((r) => JSON.stringify(r)).join('\n') + '\n',
    );
  }

  const probe = () =>
    readWorkspaceSessionReference(registry, receiver, { sessionId });
  const read = (cursor?: string) =>
    readWorkspaceSessionReference(registry, receiver, {
      sessionId,
      workspaceGeneration,
      cursor,
    });

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'qwen-reference-'));
    receiver = runtime('receiver');
    source = runtime('source');
    registry = createWorkspaceRegistry([receiver, source]);
    workspaceGeneration =
      registry.getEntryByWorkspaceId('source')!.current!.guard.id!;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(root, { recursive: true, force: true });
  });

  it('probes only metadata, rejects duplicate owners and pins pages to the original owner', async () => {
    const pages = vi.spyOn(SessionReferenceService.prototype, 'readPage');
    await seed(source, 'beginning' + 'x'.repeat(9000) + 'end');
    expect(await probe()).toEqual({ workspaceGeneration });
    const other = runtime('other');
    registry.add(other);
    await seed(other, 'another owner');
    expect(await probe()).toBeUndefined();
    expect(pages).not.toHaveBeenCalled();
    const heads = vi.spyOn(
      SessionService.prototype,
      'readSessionReferenceSource',
    );
    const page = await read();
    if (!page || !('text' in page) || !page.nextCursor) {
      throw new Error('Expected a page with a cursor');
    }
    expect(page.text).toContain('xxxend');
    expect(await read(page.nextCursor)).toMatchObject({
      text: expect.stringContaining('beginning'),
    });
    expect(heads).toHaveBeenCalled();
    for (const service of heads.mock.contexts) {
      expect(service).toBeInstanceOf(SessionService);
      expect((service as SessionService).getProjectRoot()).toBe(
        source.workspaceCwd,
      );
    }
  });

  it('does not follow a removed workspace when the same path is registered again', async () => {
    await seed(source, 'original');
    expect(await probe()).toEqual({ workspaceGeneration });
    registry.beginDrain(source);
    expect(await read()).toBeUndefined();
    registry.completeDrain(source);
    registry.add(runtime('source'));
    expect(await read()).toBeUndefined();
    expect(await probe()).toEqual({
      workspaceGeneration:
        registry.getEntryByWorkspaceId('source')!.current!.guard.id,
    });
  });

  it('does not redirect pending or archived local sessions to a foreign namesake', async () => {
    await seed(source, 'other');
    const pending = vi.spyOn(
      receiver.bridge,
      'hasSessionOrPendingRegistration',
    );
    pending.mockReturnValueOnce(true);
    expect(await probe()).toBeUndefined();
    expect(await probe()).toEqual({ workspaceGeneration });
    await seed(receiver, 'local', 'default', 'archived');
    expect(await probe()).toBeUndefined();
  });

  it.each(['source', 'receiver'])(
    'discards the page when %s loses trust during the read',
    async (name) => {
      await seed(source, 'private');
      const target = name === 'source' ? source : receiver;
      vi.spyOn(
        SessionReferenceService.prototype,
        'readPage',
      ).mockImplementationOnce(async () => {
        Object.assign(target, { trusted: false });
        return { text: 'private', truncated: false };
      });
      expect(await read()).toBeUndefined();
      expect(await probe()).toBeUndefined();
    },
  );

  it('excludes hidden, untrusted, SSH, managed and internal sources', async () => {
    await seed(source, 'available');
    const hidden = runtime('hidden');
    registry.add(hidden);
    await seed(hidden, 'hidden', 'agent');
    for (const [name, overrides] of Object.entries({
      untrusted: { trusted: false },
      ssh: { routeFileSystemFactory: { sshWorkspace: {} } },
      scratch: { provenance: 'managed-scratch' },
      live: { provenance: 'live-conversation' },
    })) {
      const excluded = Object.assign(runtime(name), overrides);
      registry.add(excluded);
      await seed(excluded, 'excluded');
    }
    expect(await probe()).toEqual({ workspaceGeneration });
  });

  it('rejects malformed IDs and oversized or unbound cursors before file access', async () => {
    const heads = vi.spyOn(
      SessionService.prototype,
      'readSessionReferenceSource',
    );
    for (const request of [
      { sessionId: '../invalid' },
      { sessionId, cursor: 'unbound' },
    ]) {
      expect(
        await readWorkspaceSessionReference(registry, receiver, request),
      ).toBeUndefined();
    }
    expect(await read('x'.repeat(4097))).toBeUndefined();
    expect(heads).not.toHaveBeenCalled();
  });
});
