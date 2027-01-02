/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AcpHttpTransport } from '../../src/daemon/AcpHttpTransport.js';
import { DaemonClient } from '../../src/daemon/DaemonClient.js';
import { createDaemonSkillFilesClient } from '../../src/daemon/skill-files.js';
afterEach(() => vi.restoreAllMocks());
const baseUrl = 'https://daemon.example/api';
function setup() {
  const restFetch = vi.fn<typeof fetch>();
  const transport = new AcpHttpTransport(baseUrl, 'tok', restFetch);
  const client = new DaemonClient({
    baseUrl: `${baseUrl}/`,
    token: 'tok',
    transport,
  });
  return { client, restFetch };
}
describe('DaemonClient.workspaceConfigSkillFiles', () => {
  it.each([
    {
      label: 'primary',
      prefix: '/workspace/config/skills',
      scope: 'global' as const,
      getClient: (client: DaemonClient) => client.workspaceConfigSkillFiles(),
    },
    {
      label: 'workspace-qualified',
      prefix: '/workspaces/%2Frepo%20a/config/skills',
      scope: 'workspace' as const,
      getClient: (client: DaemonClient) =>
        client.workspaceByCwd('/repo a').workspaceConfigSkillFiles(),
    },
  ])(
    'routes all 6 Skill file operations over REST for $label client',
    async ({ prefix, scope, getClient }) => {
      const { client, restFetch } = setup();
      const filesClient = getClient(client);
      const ok = (value: unknown) =>
        restFetch.mockResolvedValueOnce(Response.json(value));
      ok({
        skillName: 'my-skill',
        level: scope === 'workspace' ? 'project' : 'user',
        scope,
        writable: true,
        files: [{ path: 'SKILL.md', size: 42 }],
      });
      await filesClient.listFiles('my-skill', { level: 'project' });
      expect(restFetch.mock.calls[0]?.[0]).toBe(
        `${baseUrl}${prefix}/my-skill/files?level=project`,
      );
      ok({
        skillName: 'my-skill',
        path: 'scripts/run.sh',
        content: '#!/bin/sh\n',
        size: 10,
        writable: true,
      });
      await filesClient.readFile('my-skill', 'scripts/run.sh');
      expect(restFetch.mock.calls[1]?.[0]).toBe(
        `${baseUrl}${prefix}/my-skill/file?path=scripts%2Frun.sh`,
      );
      ok({ skillName: 'new-skill', scope });
      await filesClient.create({
        name: 'new-skill',
        description: 'Desc',
        scope,
      });
      expect(restFetch.mock.calls[2]?.[0]).toBe(`${baseUrl}${prefix}/create`);
      expect(restFetch.mock.calls[2]?.[1]?.method).toBe('POST');
      ok({
        skillName: 'my-skill',
        scope,
        path: 'SKILL.md',
        size: 50,
        created: false,
      });
      await filesClient.writeFile('my-skill', {
        scope,
        path: 'SKILL.md',
        content: 'updated',
        createOnly: true,
      });
      expect(restFetch.mock.calls[3]?.[0]).toBe(
        `${baseUrl}${prefix}/my-skill/file`,
      );
      expect(restFetch.mock.calls[3]?.[1]?.method).toBe('PUT');
      const writeBody = restFetch.mock.calls[3]?.[1]?.body;
      const parsedWriteBody =
        typeof writeBody === 'string' ? JSON.parse(writeBody) : writeBody;
      expect(parsedWriteBody).toMatchObject({
        scope,
        path: 'SKILL.md',
        content: 'updated',
        createOnly: true,
      });
      ok({
        skillName: 'my-skill',
        scope,
        path: 'notes.md',
        deleted: true,
      });
      await filesClient.deleteFile('my-skill', 'notes.md', scope);
      expect(restFetch.mock.calls[4]?.[0]).toBe(
        `${baseUrl}${prefix}/my-skill/file?scope=${scope}&path=notes.md`,
      );
      expect(restFetch.mock.calls[4]?.[1]?.method).toBe('DELETE');
      ok({
        skillName: 'my-skill',
        scope,
        source: {
          type: 'github',
          url: 'https://raw.githubusercontent.com/a/b/main/SKILL.md',
          installedAt: '2026-12-22T00:00:00.000Z',
        },
        changes: {
          added: [],
          updated: ['SKILL.md'],
          removed: [],
          unchanged: 0,
        },
      });
      await filesClient.refreshFromSource('my-skill', scope);
      expect(restFetch.mock.calls[5]?.[0]).toBe(
        `${baseUrl}${prefix}/my-skill/refresh-source`,
      );
      expect(restFetch.mock.calls[5]?.[1]?.method).toBe('POST');
    },
  );
  it('uses a 130s timeout for mutating calls and source refresh and honors overrides', async () => {
    const request = vi.fn().mockResolvedValue({});
    const filesClient = createDaemonSkillFilesClient(
      request,
      '/workspace/config/skills',
    );
    const file = { scope: 'global', path: 'SKILL.md', content: 'x' };
    const mutations = [
      () =>
        filesClient.create({ name: 's', description: 'd', scope: 'global' }),
      () => filesClient.writeFile('s', file),
      () => filesClient.deleteFile('s', 'notes.md', 'global'),
      () => filesClient.refreshFromSource('s', 'global'),
    ];
    for (const run of mutations) {
      await run();
      expect(request.mock.lastCall?.[2]).toMatchObject({
        timeoutMs: 130_000,
      });
    }
    await filesClient.writeFile('s', file, { timeoutMs: 5_000 });
    expect(request.mock.lastCall?.[2]).toMatchObject({ timeoutMs: 5_000 });
    await filesClient.refreshFromSource('s', 'global', { timeoutMs: 5_000 });
    expect(request.mock.lastCall?.[2]).toMatchObject({ timeoutMs: 5_000 });
  });
});
