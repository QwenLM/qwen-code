/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as path from 'node:path';
import { promises as fsp } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { SettingScope } from '../config/settings.js';
import {
  enableMcpServer,
  host,
  makeHarness,
  makeWorkspaceService,
  stopActiveApps,
} from './workspace-qualified-rest-test-helpers.js';

afterEach(stopActiveApps);

describe('workspace-qualified MCP enable & exclusions', () => {
  it('reports the System scope when its wildcard blocks a workspace MCP enable', async () => {
    const h = await makeHarness({ token: 'secret' });
    const systemSettingsPath = path.join(h.scratch, 'system-settings.json');
    const previousPath = process.env['QWEN_CODE_SYSTEM_SETTINGS_PATH'];
    process.env['QWEN_CODE_SYSTEM_SETTINGS_PATH'] = systemSettingsPath;
    try {
      await fsp.writeFile(
        systemSettingsPath,
        JSON.stringify({ mcp: { excluded: ['*'] } }),
      );
      const response = await enableMcpServer(
        h.app,
        `/workspaces/${encodeURIComponent(h.secondaryId)}/config/mcp/docs/enable`,
        'workspace',
      );

      expect(response.status).toBe(409);
      expect(response.body).toMatchObject({
        code: 'mcp_excluded_by_pattern',
        patterns: ['*'],
        scopes: ['System'],
        error: expect.stringContaining('System'),
      });
      expect(h.persistSetting).not.toHaveBeenCalled();
    } finally {
      if (previousPath === undefined)
        delete process.env['QWEN_CODE_SYSTEM_SETTINGS_PATH'];
      else process.env['QWEN_CODE_SYSTEM_SETTINGS_PATH'] = previousPath;
      await fsp.rm(h.scratch, { recursive: true, force: true });
    }
  });

  it.each([
    { source: 'workspace settings', name: 'channel_loop', status: 409 },
    { source: '.mcp.json', name: 'channel_loop', status: 409 },
    { source: 'invalid .mcp.json entry', name: 'channel_loop', status: 200 },
    { source: 'no definition', name: 'channel_loop', status: 200 },
    { source: 'unreadable .mcp.json', name: 'channel_loop', status: 409 },
    { source: 'unparseable .mcp.json', name: 'channel_loop', status: 409 },
    {
      source: 'live wildcard exemption metadata',
      name: 'channel_loop',
      status: 409,
    },
    {
      source: 'live server row without exemption metadata',
      name: 'channel_loop',
      status: 409,
    },
    {
      source: 'workspace settings',
      name: 'channel_loop',
      status: 409,
      rejectsStatus: true,
    },
    {
      source: '.mcp.json',
      name: 'channel_loop',
      status: 409,
      rejectsStatus: true,
    },
    {
      source: 'no definition',
      name: 'channel_loop',
      status: 409,
      rejectsStatus: true,
    },
    { source: 'no definition', name: 'docs', status: 409 },
  ])(
    'handles enabling $name under a User wildcard with $source (live status rejects: $rejectsStatus)',
    async ({ source, name, status, rejectsStatus }) => {
      const h = await makeHarness({ token: 'secret' });
      const previousQwenHome = process.env['QWEN_HOME'];
      const qwenHome = path.join(h.scratch, 'qwen-home');
      process.env['QWEN_HOME'] = qwenHome;
      try {
        const settingsDir = path.join(h.secondaryCwd, '.qwen');
        const mcpServers = { channel_loop: { command: 'user-cmd' } };
        await fsp.mkdir(settingsDir, { recursive: true });
        await fsp.mkdir(qwenHome, { recursive: true });
        await fsp.writeFile(
          path.join(qwenHome, 'settings.json'),
          JSON.stringify({ mcp: { excluded: ['*'] } }),
        );
        await fsp.writeFile(
          path.join(settingsDir, 'settings.json'),
          JSON.stringify({
            mcp: { excluded: [name] },
            ...(source === 'workspace settings' ? { mcpServers } : {}),
          }),
        );
        if (source === '.mcp.json') {
          await fsp.writeFile(
            path.join(h.secondaryCwd, '.mcp.json'),
            `\uFEFF// project mcp\n${JSON.stringify({ mcpServers })}`,
          );
        }

        if (rejectsStatus) {
          vi.mocked(
            h.secondaryWorkspaceService.getWorkspaceMcpStatus,
          ).mockRejectedValue(new Error('status unavailable'));
        }
        if (source.startsWith('live ')) {
          const hasMetadata = source === 'live wildcard exemption metadata';
          vi.mocked(
            h.secondaryWorkspaceService.getWorkspaceMcpStatus,
          ).mockImplementation(async (ctx) => ({
            v: 1,
            workspaceCwd: ctx.workspaceCwd,
            initialized: true,
            servers: hasMetadata
              ? []
              : [
                  {
                    kind: 'mcp_server',
                    name: 'channel_loop',
                    status: 'ok',
                    mcpStatus: 'connected',
                    transport: 'sdk',
                    disabled: false,
                    tools: [],
                  },
                ],
            ...(hasMetadata
              ? { nonFirstPartyWildcardExemptServers: ['channel_loop'] }
              : {}),
          }));
        }
        if (source === 'unreadable .mcp.json') {
          await fsp.mkdir(path.join(h.secondaryCwd, '.mcp.json'));
        }
        if (source === 'unparseable .mcp.json') {
          await fsp.writeFile(path.join(h.secondaryCwd, '.mcp.json'), '{');
        }
        if (source === 'invalid .mcp.json entry') {
          await fsp.writeFile(
            path.join(h.secondaryCwd, '.mcp.json'),
            JSON.stringify({ mcpServers: { channel_loop: [] } }),
          );
        }

        const response = await enableMcpServer(
          h.app,
          `/workspaces/${encodeURIComponent(h.secondaryId)}/config/mcp/${encodeURIComponent(name)}/enable`,
          'workspace',
        );

        if (rejectsStatus) {
          expect(
            h.secondaryWorkspaceService.getWorkspaceMcpStatus,
          ).toHaveBeenCalledWith(
            expect.objectContaining({
              route: 'POST /workspaces/:workspace/config/mcp/:server/enable',
            }),
          );
        }
        expect(response.status).toBe(status);
        if (status === 409) {
          expect(response.body).toMatchObject({
            code: 'mcp_excluded_by_pattern',
            patterns: ['*'],
          });
          expect(h.persistSetting).not.toHaveBeenCalled();
        } else {
          expect(response.body).toMatchObject({ ok: true, changed: true });
          expect(h.persistSetting).toHaveBeenCalledExactlyOnceWith(
            h.secondaryCwd,
            SettingScope.Workspace,
            'mcp.excluded',
            [],
            expect.any(Function),
          );
        }
      } finally {
        if (previousQwenHome === undefined) delete process.env['QWEN_HOME'];
        else process.env['QWEN_HOME'] = previousQwenHome;
        await fsp.rm(h.scratch, { recursive: true, force: true });
      }
    },
  );

  it.each([
    { source: 'workspace settings', status: 409 },
    { source: '.mcp.json', status: 409 },
    { source: 'uninitialized live status', status: 200 },
    { source: 'untrusted workspace definitions', status: 200 },
    { source: 'first-party session runtime', status: 200 },
    { source: 'non-first-party session runtime', status: 409 },
    { source: 'live workspace runtime', status: 409 },
    { source: 'legacy workspace settings', status: 200 },
    { source: 'no definition', status: 200 },
  ])(
    'evaluates secondary workspaces on a user-scope channel_loop enable ($source)',
    async ({ source, status }) => {
      const untrusted = source === 'untrusted workspace definitions';
      const h = await makeHarness({
        token: 'secret',
        secondaryTrusted: !untrusted,
      });
      const previousQwenHome = process.env['QWEN_HOME'];
      const qwenHome = path.join(h.scratch, 'qwen-home');
      process.env['QWEN_HOME'] = qwenHome;
      try {
        await fsp.mkdir(qwenHome, { recursive: true });
        await fsp.writeFile(
          path.join(qwenHome, 'settings.json'),
          JSON.stringify({ mcp: { excluded: ['*', 'channel_loop'] } }),
        );
        const mcpServers = { channel_loop: { command: 'ws-cmd' } };
        const legacySettingsPath = path.join(
          h.secondaryCwd,
          '.qwen',
          'settings.json',
        );
        const legacyBytes = Buffer.from('{ "allowedTools": ["Read"] }\n');
        if (source === 'legacy workspace settings') {
          await fsp.mkdir(path.dirname(legacySettingsPath), {
            recursive: true,
          });
          await fsp.writeFile(legacySettingsPath, legacyBytes);
        }
        if (source === 'workspace settings' || untrusted) {
          const settingsDir = path.join(h.secondaryCwd, '.qwen');
          await fsp.mkdir(settingsDir, { recursive: true });
          await fsp.writeFile(
            path.join(settingsDir, 'settings.json'),
            JSON.stringify({
              mcpServers,
              ...(untrusted ? { mcp: { excluded: ['*'] } } : {}),
            }),
          );
        }
        if (source === '.mcp.json' || untrusted) {
          await fsp.writeFile(
            path.join(h.secondaryCwd, '.mcp.json'),
            JSON.stringify({ mcpServers }),
          );
        }
        if (source === 'uninitialized live status') {
          vi.mocked(
            h.secondaryWorkspaceService.getWorkspaceMcpStatus,
          ).mockImplementation(async (...args) => ({
            ...(await makeWorkspaceService('secondary').getWorkspaceMcpStatus(
              ...args,
            )),
            initialized: false,
            servers: [],
          }));
        }
        if (
          source.endsWith('session runtime') ||
          source === 'live workspace runtime'
        ) {
          vi.mocked(
            h.secondaryWorkspaceService.getWorkspaceMcpStatus,
          ).mockImplementation(async (...args) => {
            const baseline = await makeWorkspaceService(
              'channel_loop',
            ).getWorkspaceMcpStatus(...args);
            return {
              ...baseline,
              servers: source.endsWith('session runtime')
                ? []
                : baseline.servers,
              ...(source === 'non-first-party session runtime'
                ? { nonFirstPartyWildcardExemptServers: ['channel_loop'] }
                : {}),
            };
          });
        }

        const response = await enableMcpServer(
          h.app,
          '/workspace/config/mcp/channel_loop/enable',
          'user',
        );

        if (source === 'legacy workspace settings') {
          expect(await fsp.readFile(legacySettingsPath)).toEqual(legacyBytes);
        }
        expect(response.status).toBe(status);
        if (status === 409) {
          expect(response.body).toMatchObject({
            code: 'mcp_excluded_by_pattern',
            patterns: ['*'],
            scopes: ['User'],
          });
          expect(h.persistSetting).not.toHaveBeenCalled();
        } else {
          expect(response.body).toMatchObject({ ok: true, changed: true });
          if (untrusted) {
            expect(
              h.secondaryWorkspaceService.getWorkspaceMcpStatus,
            ).not.toHaveBeenCalled();
          }
          expect(h.persistSetting).toHaveBeenCalledExactlyOnceWith(
            h.primaryCwd,
            SettingScope.User,
            'mcp.excluded',
            ['*'],
            undefined,
          );
        }
      } finally {
        if (previousQwenHome === undefined) delete process.env['QWEN_HOME'];
        else process.env['QWEN_HOME'] = previousQwenHome;
        await fsp.rm(h.scratch, { recursive: true, force: true });
      }
    },
  );

  it.each([
    { workspace: 'primary', excluded: ['docs'], changed: false },
    { workspace: 'secondary', excluded: ['*'], changed: true },
  ] as const)(
    'ignores $workspace workspace exclusions on a user-scope docs enable',
    async ({ workspace, excluded, changed }) => {
      const h = await makeHarness({ token: 'secret' });
      const previousQwenHome = process.env['QWEN_HOME'];
      const qwenHome = path.join(h.scratch, 'qwen-home');
      process.env['QWEN_HOME'] = qwenHome;
      try {
        await fsp.mkdir(qwenHome, { recursive: true });
        await fsp.writeFile(
          path.join(qwenHome, 'settings.json'),
          JSON.stringify({ mcp: { excluded: changed ? ['docs'] : [] } }),
        );
        const settingsDir = path.join(
          workspace === 'primary' ? h.primaryCwd : h.secondaryCwd,
          '.qwen',
        );
        await fsp.mkdir(settingsDir, { recursive: true });
        await fsp.writeFile(
          path.join(settingsDir, 'settings.json'),
          JSON.stringify({ mcp: { excluded } }),
        );

        const response = await enableMcpServer(
          h.app,
          '/workspace/config/mcp/docs/enable',
          'user',
        );

        expect(response.status).toBe(200);
        expect(response.body).toMatchObject({ ok: true, changed });
        if (changed) {
          expect(h.persistSetting).toHaveBeenCalledExactlyOnceWith(
            h.primaryCwd,
            SettingScope.User,
            'mcp.excluded',
            [],
            undefined,
          );
        } else {
          expect(h.persistSetting).not.toHaveBeenCalled();
        }
      } finally {
        if (previousQwenHome === undefined) delete process.env['QWEN_HOME'];
        else process.env['QWEN_HOME'] = previousQwenHome;
        await fsp.rm(h.scratch, { recursive: true, force: true });
      }
    },
  );

  it.each([true, false])(
    'ignores an untrusted primary on a user-scope channel_loop enable (trusted secondary: %s)',
    async (secondaryTrusted) => {
      const h = await makeHarness({
        token: 'secret',
        primaryTrusted: false,
        secondaryTrusted,
      });
      const qwenHome = path.join(h.scratch, 'qwen-home');
      vi.stubEnv('QWEN_HOME', qwenHome);
      const remainingExclusions = secondaryTrusted ? [] : ['*'];
      try {
        const settingsDir = path.join(h.primaryCwd, '.qwen');
        await fsp.mkdir(settingsDir, { recursive: true });
        await fsp.mkdir(qwenHome, { recursive: true });
        const mcpServers = { channel_loop: { command: 'untrusted' } };
        await fsp.writeFile(
          path.join(settingsDir, 'settings.json'),
          JSON.stringify({ mcp: { excluded: ['*'] }, mcpServers }),
        );
        await fsp.writeFile(
          path.join(h.primaryCwd, '.mcp.json'),
          JSON.stringify({ mcpServers }),
        );
        await fsp.writeFile(
          path.join(qwenHome, 'settings.json'),
          JSON.stringify({
            mcp: { excluded: [...remainingExclusions, 'channel_loop'] },
          }),
        );

        const response = await enableMcpServer(
          h.app,
          '/workspace/config/mcp/channel_loop/enable',
          'user',
        );

        expect(response.status).toBe(200);
        expect(response.body).toMatchObject({ ok: true, changed: true });
        expect(h.persistSetting).toHaveBeenCalledExactlyOnceWith(
          h.primaryCwd,
          SettingScope.User,
          'mcp.excluded',
          remainingExclusions,
          undefined,
        );
        expect(
          h.primaryWorkspaceService.getWorkspaceMcpStatus,
        ).not.toHaveBeenCalled();
      } finally {
        vi.unstubAllEnvs();
        await fsp.rm(h.scratch, { recursive: true, force: true });
      }
    },
  );

  it.each([
    SettingScope.User,
    SettingScope.System,
    SettingScope.SystemDefaults,
  ])(
    'blocks channel_loop enable with a %s definition when all workspaces are untrusted',
    async (definitionScope) => {
      const h = await makeHarness({
        token: 'secret',
        primaryTrusted: false,
        secondaryTrusted: false,
      });
      const qwenHome = path.join(h.scratch, 'qwen-home');
      const system = path.join(h.scratch, 'system-settings.json');
      const systemDefaults = path.join(h.scratch, 'system-defaults.json');
      vi.stubEnv('QWEN_HOME', qwenHome);
      vi.stubEnv('QWEN_CODE_SYSTEM_SETTINGS_PATH', system);
      vi.stubEnv('QWEN_CODE_SYSTEM_DEFAULTS_PATH', systemDefaults);
      try {
        await fsp.mkdir(qwenHome);
        const definition = {
          mcpServers: { channel_loop: { command: 'user-cmd' } },
        };
        await fsp.writeFile(
          system,
          JSON.stringify(
            definitionScope === SettingScope.System ? definition : {},
          ),
        );
        await fsp.writeFile(
          systemDefaults,
          JSON.stringify(
            definitionScope === SettingScope.SystemDefaults ? definition : {},
          ),
        );
        await fsp.writeFile(
          path.join(qwenHome, 'settings.json'),
          JSON.stringify({
            ...(definitionScope === SettingScope.User ? definition : {}),
            mcp: { excluded: ['*', 'channel_loop'] },
          }),
        );

        const response = await enableMcpServer(
          h.app,
          '/workspace/config/mcp/channel_loop/enable',
          'user',
        );

        expect(response.status).toBe(409);
        expect(response.body).toMatchObject({
          code: 'mcp_excluded_by_pattern',
          patterns: ['*'],
          scopes: ['User'],
        });
        expect(h.persistSetting).not.toHaveBeenCalled();
      } finally {
        vi.unstubAllEnvs();
        await fsp.rm(h.scratch, { recursive: true, force: true });
      }
    },
  );

  it('enforces every global MCP exclusion scope when all workspaces are untrusted', async () => {
    const h = await makeHarness({
      token: 'secret',
      primaryTrusted: false,
      secondaryTrusted: false,
    });
    const qwenHome = path.join(h.scratch, 'qwen-home');
    const system = path.join(h.scratch, 'system-settings.json');
    const systemDefaults = path.join(h.scratch, 'system-defaults.json');
    vi.stubEnv('QWEN_HOME', qwenHome);
    vi.stubEnv('QWEN_CODE_SYSTEM_SETTINGS_PATH', system);
    vi.stubEnv('QWEN_CODE_SYSTEM_DEFAULTS_PATH', systemDefaults);
    try {
      await fsp.mkdir(qwenHome);
      await fsp.writeFile(
        systemDefaults,
        JSON.stringify({ mcp: { excluded: ['do*'] } }),
      );
      await fsp.writeFile(
        system,
        JSON.stringify({ mcp: { excluded: ['doc*'] } }),
      );
      await fsp.writeFile(
        path.join(qwenHome, 'settings.json'),
        JSON.stringify({ mcp: { excluded: ['docs*', 'docs'] } }),
      );

      const response = await enableMcpServer(
        h.app,
        '/workspace/config/mcp/docs/enable',
        'user',
      );

      expect(response.status).toBe(409);
      expect(response.body).toMatchObject({
        code: 'mcp_excluded_by_pattern',
        patterns: ['do*', 'doc*', 'docs*'],
        scopes: ['SystemDefaults', 'System', 'User'],
      });
      expect(h.persistSetting).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
      await fsp.rm(h.scratch, { recursive: true, force: true });
    }
  });

  it('skips live workspace MCP status calls on a user-scope docs enable', async () => {
    const h = await makeHarness({ token: 'secret' });
    try {
      const response = await enableMcpServer(
        h.app,
        '/workspace/config/mcp/docs/enable',
        'user',
      );
      expect(response.status).toBe(200);
      expect(
        h.primaryWorkspaceService.getWorkspaceMcpStatus,
      ).not.toHaveBeenCalled();
      expect(
        h.secondaryWorkspaceService.getWorkspaceMcpStatus,
      ).not.toHaveBeenCalled();
    } finally {
      await fsp.rm(h.scratch, { recursive: true, force: true });
    }
  });

  it.each(['runtime-less primary', 'unreadable sibling'])(
    'blocks user-scope channel_loop enable under a wildcard with a %s',
    async (scenario) => {
      const runtimeLess = scenario === 'runtime-less primary';
      const h = await makeHarness({
        token: 'secret',
      });
      if (runtimeLess) {
        const managed = h.workspaceRegistry.listManaged();
        vi.spyOn(h.workspaceRegistry, 'listManaged').mockReturnValue(
          managed.filter((runtime) => runtime.workspaceCwd !== h.primaryCwd),
        );
      }
      const qwenHome = path.join(h.scratch, 'qwen-home');
      vi.stubEnv('QWEN_HOME', qwenHome);
      const siblingSettings = path.join(
        h.secondaryCwd,
        '.qwen',
        'settings.json',
      );
      const invalidSettings = '{ "mcpServers": ';
      try {
        await fsp.mkdir(qwenHome);
        await fsp.writeFile(
          path.join(qwenHome, 'settings.json'),
          JSON.stringify({ mcp: { excluded: ['*'] } }),
        );
        if (runtimeLess) {
          await fsp.writeFile(
            path.join(h.primaryCwd, '.mcp.json'),
            JSON.stringify({
              mcpServers: { channel_loop: { command: 'node' } },
            }),
          );
        } else {
          await fsp.mkdir(path.dirname(siblingSettings), { recursive: true });
          await fsp.writeFile(siblingSettings, invalidSettings);
        }
        const response = await enableMcpServer(
          h.app,
          '/workspace/config/mcp/channel_loop/enable',
          'user',
        );
        expect(response.status).toBe(409);
        expect(response.body).toMatchObject({
          code: 'mcp_excluded_by_pattern',
          patterns: ['*'],
        });
        expect(h.persistSetting).not.toHaveBeenCalled();
        if (!runtimeLess) {
          expect(await fsp.readFile(siblingSettings, 'utf8')).toBe(
            invalidSettings,
          );
        }
      } finally {
        vi.unstubAllEnvs();
        await fsp.rm(h.scratch, { recursive: true, force: true });
      }
    },
  );

  it('samples both trusted workspace MCP statuses before either resolves', async () => {
    const h = await makeHarness({ token: 'secret' });
    const status = h.primaryWorkspaceService.getWorkspaceMcpStatus;
    const secondaryStatus = h.secondaryWorkspaceService.getWorkspaceMcpStatus;
    let releaseStatuses!: () => void;
    const statusesPending = new Promise<void>((resolve) => {
      releaseStatuses = resolve;
    });
    for (const readStatus of [status, secondaryStatus]) {
      const read = vi.mocked(readStatus).getMockImplementation()!;
      vi.mocked(readStatus).mockImplementation(async (...args) => {
        await statusesPending;
        return read(...args);
      });
    }
    try {
      const response = request(h.app)
        .post('/workspace/config/mcp/channel_loop/enable')
        .set('Authorization', 'Bearer secret')
        .set('Host', host())
        .send({ scope: 'user' })
        .then((res) => res);
      try {
        await vi.waitFor(() => {
          expect(status).toHaveBeenCalledOnce();
          expect(secondaryStatus).toHaveBeenCalledOnce();
        });
      } finally {
        releaseStatuses();
        await response;
      }
      expect((await response).status).toBe(200);
    } finally {
      await fsp.rm(h.scratch, { recursive: true, force: true });
    }
  });

  it('enables channel_loop by removing its exact workspace exclusion only', async () => {
    const h = await makeHarness({ token: 'secret' });
    const previousQwenHome = process.env['QWEN_HOME'];
    const qwenHome = path.join(h.scratch, 'qwen-home');
    process.env['QWEN_HOME'] = qwenHome;
    try {
      const settingsDir = path.join(h.secondaryCwd, '.qwen');
      await fsp.mkdir(settingsDir, { recursive: true });
      await fsp.writeFile(
        path.join(settingsDir, 'settings.json'),
        JSON.stringify({ mcp: { excluded: ['*', 'channel_loop'] } }),
      );

      const url = `/workspaces/${encodeURIComponent(h.secondaryId)}/config/mcp/channel_loop/enable`;
      const response = await enableMcpServer(h.app, url, 'workspace');

      expect(response.status).toBe(200);
      expect(response.body).toMatchObject({ changed: true });
      expect(h.persistSetting).toHaveBeenCalledWith(
        h.secondaryCwd,
        SettingScope.Workspace,
        'mcp.excluded',
        ['*'],
        expect.any(Function),
      );

      await fsp.mkdir(qwenHome, { recursive: true });
      await fsp.writeFile(
        path.join(qwenHome, 'settings.json'),
        JSON.stringify({ mcp: { excluded: ['channel_loop'] } }),
      );
      const blocked = await enableMcpServer(h.app, url, 'workspace');
      expect(blocked.status).toBe(409);
      expect(blocked.body).toMatchObject({
        code: 'mcp_excluded_by_pattern',
        patterns: ['channel_loop'],
      });
    } finally {
      if (previousQwenHome === undefined) {
        delete process.env['QWEN_HOME'];
      } else {
        process.env['QWEN_HOME'] = previousQwenHome;
      }
      await fsp.rm(h.scratch, { recursive: true, force: true });
    }
  });
});
