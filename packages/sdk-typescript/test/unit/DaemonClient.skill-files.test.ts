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
      restFetch.mockResolvedValueOnce(
        Response.json({
          skillName: 'my-skill',
          level: scope === 'workspace' ? 'project' : 'user',
          scope,
          writable: true,
          files: [{ path: 'SKILL.md', size: 42 }],
        }),
      );
      await filesClient.listFiles('my-skill', { level: 'project' });
      expect(restFetch.mock.calls[0]?.[0]).toBe(
        `${baseUrl}${prefix}/my-skill/files?level=project`,
      );
      restFetch.mockResolvedValueOnce(
        Response.json({
          skillName: 'my-skill',
          path: 'scripts/run.sh',
          content: '#!/bin/sh\n',
          size: 10,
          writable: true,
        }),
      );
      await filesClient.readFile('my-skill', 'scripts/run.sh');
      expect(restFetch.mock.calls[1]?.[0]).toBe(
        `${baseUrl}${prefix}/my-skill/file?path=scripts%2Frun.sh`,
      );
      restFetch.mockResolvedValueOnce(
        Response.json({ skillName: 'new-skill', scope }),
      );
      await filesClient.create({
        name: 'new-skill',
        description: 'Desc',
        scope,
      });
      expect(restFetch.mock.calls[2]?.[0]).toBe(`${baseUrl}${prefix}/create`);
      expect(restFetch.mock.calls[2]?.[1]?.method).toBe('POST');
      restFetch.mockResolvedValueOnce(
        Response.json({
          skillName: 'my-skill',
          scope,
          path: 'SKILL.md',
          size: 50,
          created: false,
        }),
      );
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
      restFetch.mockResolvedValueOnce(
        Response.json({
          skillName: 'my-skill',
          scope,
          path: 'notes.md',
          deleted: true,
        }),
      );
      await filesClient.deleteFile('my-skill', 'notes.md', scope);
      expect(restFetch.mock.calls[4]?.[0]).toBe(
        `${baseUrl}${prefix}/my-skill/file?scope=${scope}&path=notes.md`,
      );
      expect(restFetch.mock.calls[4]?.[1]?.method).toBe('DELETE');
      restFetch.mockResolvedValueOnce(
        Response.json({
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
        }),
      );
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
    const mutations = [
      [
        () =>
          filesClient.create({
            name: 'new-skill',
            description: 'Desc',
            scope: 'global',
          }),
        '/workspace/config/skills/create',
        'POST /workspace/config/skills/create',
        'POST',
      ],
      [
        () =>
          filesClient.writeFile('my-skill', {
            scope: 'global',
            path: 'SKILL.md',
            content: 'x',
          }),
        '/workspace/config/skills/my-skill/file',
        'PUT /workspace/config/skills/:name/file',
        'PUT',
      ],
      [
        () => filesClient.deleteFile('my-skill', 'notes.md', 'global'),
        '/workspace/config/skills/my-skill/file?scope=global&path=notes.md',
        'DELETE /workspace/config/skills/:name/file',
        'DELETE',
      ],
    ] as const;
    for (const [run, url, label, method] of mutations) {
      await run();
      expect(request).toHaveBeenLastCalledWith(
        url,
        label,
        expect.objectContaining({ method, timeoutMs: 130_000 }),
      );
    }
    await filesClient.refreshFromSource('my-skill', 'global');
    expect(request).toHaveBeenLastCalledWith(
      '/workspace/config/skills/my-skill/refresh-source',
      'POST /workspace/config/skills/:name/refresh-source',
      {
        method: 'POST',
        body: { scope: 'global' },
        mode: 'rest',
        timeoutMs: 130_000,
      },
    );
    await filesClient.refreshFromSource('my-skill', 'global', {
      timeoutMs: 5_000,
    });
    expect(request).toHaveBeenLastCalledWith(
      '/workspace/config/skills/my-skill/refresh-source',
      'POST /workspace/config/skills/:name/refresh-source',
      expect.objectContaining({ timeoutMs: 5_000 }),
    );
    await filesClient.writeFile(
      'my-skill',
      { scope: 'global', path: 'SKILL.md', content: 'x' },
      { timeoutMs: 5_000 },
    );
    expect(request).toHaveBeenLastCalledWith(
      '/workspace/config/skills/my-skill/file',
      'PUT /workspace/config/skills/:name/file',
      expect.objectContaining({ timeoutMs: 5_000 }),
    );
  });
});
