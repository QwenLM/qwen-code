/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Real-loader counterpart to workspace-settings.tighten-only.test.ts: that file
// mocks loadSettings, so its clear cases only prove the branch against an object
// they built themselves. This one writes real settings files and lets the real
// loader decide, pinning the premise the clear branch depends on — the raw
// workspace scope still carries a key the merge has already stripped.
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { makeQualifiedApp } from './workspace-settings.test-helpers.js';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import { registerWorkspaceSettingsRoutes } from './workspace-settings.js';
import {
  SettingScope,
  SETTINGS_VERSION,
} from '@qwen-code/settings/config/settings.js';

describe('tighten-only clear against the real settings loader', () => {
  let root: string;
  let home: string;
  let workspace: string;
  let workspaceFile: string;
  let previousQwenHome: string | undefined;

  function seed(user: object, workspaceSettings: object): void {
    // Seed the current version so the real loader's version normalization is a
    // no-op: the byte-exact "nothing was written" assertion must be about the
    // route, not about migration metadata.
    mkdirSync(join(home, '.qwen'), { recursive: true });
    writeFileSync(
      join(home, '.qwen', 'settings.json'),
      JSON.stringify({ $version: SETTINGS_VERSION, ...user }),
    );
    mkdirSync(join(workspace, '.qwen'), { recursive: true });
    writeFileSync(
      workspaceFile,
      JSON.stringify({ $version: SETTINGS_VERSION, ...workspaceSettings }),
    );
  }

  function makeRealApp(envOverride?: Readonly<NodeJS.ProcessEnv>) {
    const app = express();
    app.use(express.json());
    const persistSetting = vi.fn(
      async (
        cwd: string,
        _scope: SettingScope,
        key: string,
        value: unknown,
      ) => {
        const file = join(cwd, '.qwen', 'settings.json');
        const json = JSON.parse(readFileSync(file, 'utf8')) as Record<
          string,
          Record<string, unknown>
        >;
        const section = key.slice(0, key.lastIndexOf('.'));
        const leaf = key.slice(key.lastIndexOf('.') + 1);
        if (value === undefined) {
          delete json[section]?.[leaf];
        } else {
          json[section] = { ...(json[section] ?? {}), [leaf]: value };
        }
        writeFileSync(file, JSON.stringify(json, null, 2));
      },
    );
    registerWorkspaceSettingsRoutes(app, {
      boundWorkspace: workspace,
      env: envOverride ?? { QWEN_HOME: join(home, '.qwen') },
      isWorkspaceTrusted: () => true,
      workspaceRegistry: { primary: {}, list: () => [] } as never,
      mutate: () => (_req, _res, next) => next(),
      safeBody: (req) =>
        req.body && typeof req.body === 'object' ? req.body : {},
      persistSetting,
      syncImageModel: vi.fn().mockResolvedValue({ status: 'applied' }),
      updateSessionWorkflow: vi.fn().mockResolvedValue(undefined),
      updateSiblingSessionWorkflows: vi.fn().mockResolvedValue(undefined),
      broadcastSettingsChanged: vi.fn(),
      parseAndValidateClientId: () => undefined,
      includeLiveVoice: true,
    });
    return { app, persistSetting };
  }

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'qwen-tighten-real-'));
    home = join(root, 'home');
    workspace = join(root, 'ws');
    workspaceFile = join(workspace, '.qwen', 'settings.json');
    // QWEN_HOME rather than a mocked os.homedir: Storage reads the env first, so
    // the isolation holds across the built core package too.
    previousQwenHome = process.env['QWEN_HOME'];
    process.env['QWEN_HOME'] = join(home, '.qwen');
  });

  afterAll(() => {
    if (previousQwenHome === undefined) delete process.env['QWEN_HOME'];
    else process.env['QWEN_HOME'] = previousQwenHome;
    rmSync(root, { recursive: true, force: true });
  });

  it.each(['/workspace/settings', '/workspaces/primary/settings'])(
    'GET %s reports malformed JSON without repairing or moving it',
    async (url) => {
      seed({}, {});
      const { app } =
        url === '/workspace/settings'
          ? makeRealApp()
          : makeQualifiedApp({
              workspaceCwd: workspace,
              effectiveEnv: { QWEN_HOME: join(home, '.qwen') },
            });
      await request(app).get(url).expect(200);
      const broken = '{ "tools": {';
      writeFileSync(workspaceFile, broken);
      const response = await request(app).get(url);
      expect(readFileSync(workspaceFile, 'utf8')).toBe(broken);
      expect(readdirSync(join(workspace, '.qwen'))).toEqual(['settings.json']);
      expect(response.status).toBe(500);
      expect(response.body.code).toBe('internal_error');
    },
  );

  it.each(['/workspace/settings', '/workspaces/primary/settings'])(
    'GET %s tolerates an unsupported $version in memory without rewriting the file',
    async (url) => {
      seed({}, {});
      const { app } =
        url === '/workspace/settings'
          ? makeRealApp()
          : makeQualifiedApp({
              workspaceCwd: workspace,
              effectiveEnv: { QWEN_HOME: join(home, '.qwen') },
            });
      for (const version of [SETTINGS_VERSION + 5, '5']) {
        const raw = JSON.stringify({
          $version: version,
          ui: { hideTips: true },
        });
        writeFileSync(workspaceFile, raw);
        const res = await request(app).get(url).expect(200);
        expect(res.body.settings).toContainEqual(
          expect.objectContaining({
            key: 'ui.hideTips',
            values: expect.objectContaining({ workspace: true }),
          }),
        );
        expect(readFileSync(workspaceFile, 'utf8')).toBe(raw);
        expect(readdirSync(join(workspace, '.qwen'))).toEqual([
          'settings.json',
        ]);
      }
    },
  );

  it('GET /workspaces/:workspace/settings reads user settings from the runtime overlay rather than process.env', async () => {
    seed({ serve: { maxSessions: 11 } }, {});
    const overlayHome = join(root, 'overlay-home');
    mkdirSync(overlayHome, { recursive: true });
    writeFileSync(
      join(overlayHome, 'settings.json'),
      JSON.stringify({
        $version: SETTINGS_VERSION,
        serve: { maxSessions: 137 },
      }),
    );
    const { app } = makeQualifiedApp({
      workspaceCwd: workspace,
      effectiveEnv: { QWEN_HOME: overlayHome },
    });

    const res = await request(app)
      .get('/workspaces/primary/settings')
      .expect(200);
    expect(res.body.settings).toContainEqual(
      expect.objectContaining({
        key: 'serve.maxSessions',
        values: expect.objectContaining({ user: 137 }),
      }),
    );
  });

  it('clears a stored override the merge strips because User already sets it', async () => {
    // User true + workspace true: the workspace value cannot tighten, so the
    // merge drops the workspace contribution while the raw workspace scope
    // keeps it. The write must clear that stored override, not persist a dead
    // key the merge keeps stripping.
    seed(
      { tools: { workflowNameOnly: true } },
      { tools: { workflowNameOnly: true } },
    );
    const { app, persistSetting } = makeRealApp();

    const res = await request(app).post('/workspace/settings').send({
      scope: 'workspace',
      key: 'tools.workflowNameOnly',
      value: true,
    });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ unset: true });
    expect(persistSetting).toHaveBeenCalledWith(
      workspace,
      SettingScope.Workspace,
      'tools.workflowNameOnly',
      undefined,
    );
    const after = JSON.parse(readFileSync(workspaceFile, 'utf8'));
    expect(after.tools?.workflowNameOnly).toBeUndefined();
  });

  it('clears a stored override when the incoming value only matches the default', async () => {
    // The stored value equals the default, so the merge strips it and `merged`
    // carries no workflowNameOnly at all — a branch reading `merged` would see
    // no override and trap the key, while the raw workspace scope still has it.
    seed({}, { tools: { workflowNameOnly: false } });
    const { app } = makeRealApp();

    const res = await request(app).post('/workspace/settings').send({
      scope: 'workspace',
      key: 'tools.workflowNameOnly',
      value: false,
    });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ unset: true });
    const after = JSON.parse(readFileSync(workspaceFile, 'utf8'));
    expect(after.tools?.workflowNameOnly).toBeUndefined();
  });

  it('still refuses a loosening write and leaves the file untouched', async () => {
    seed(
      { tools: { workflowNameOnly: true } },
      { tools: { workflowNameOnly: true } },
    );
    const before = readFileSync(workspaceFile, 'utf8');
    const { app, persistSetting } = makeRealApp();

    const res = await request(app).post('/workspace/settings').send({
      scope: 'workspace',
      key: 'tools.workflowNameOnly',
      value: false,
    });

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('workspace_tighten_only_setting');
    expect(persistSetting).not.toHaveBeenCalled();
    expect(readFileSync(workspaceFile, 'utf8')).toBe(before);
  });

  it.each(['/workspace/settings', '/workspaces/primary/settings'])(
    'POST %s tighten-only guard never rewrites a malformed workspace file and returns JSON 500',
    async (url) => {
      seed({ tools: { workflowNameOnly: true } }, {});
      const invalid = '{ "tools": { "workflowNameOnly": true,';
      writeFileSync(workspaceFile, invalid);
      const { app, persistSetting } =
        url === '/workspace/settings'
          ? makeRealApp()
          : makeQualifiedApp({
              workspaceCwd: workspace,
              effectiveEnv: { QWEN_HOME: join(home, '.qwen') },
            });

      const res = await request(app).post(url).send({
        scope: 'workspace',
        key: 'tools.workflowNameOnly',
        value: false,
      });

      expect(res.status).toBe(500);
      expect(res.headers['content-type']).toMatch(/application\/json/);
      expect(res.body).toMatchObject({ code: 'internal_error' });
      expect(persistSetting).not.toHaveBeenCalled();
      expect(readFileSync(workspaceFile, 'utf8')).toBe(invalid);
      expect(readdirSync(join(workspace, '.qwen'))).toEqual(['settings.json']);
    },
  );

  it.each(['/workspace/settings', '/workspaces/primary/settings'])(
    'POST %s tighten-only guard returns structured JSON 500 for a malformed user file',
    async (url) => {
      seed({}, {});
      const userFile = join(home, '.qwen', 'settings.json');
      writeFileSync(userFile, '[]');
      const { app, persistSetting } =
        url === '/workspace/settings'
          ? makeRealApp()
          : makeQualifiedApp({
              workspaceCwd: workspace,
              effectiveEnv: { QWEN_HOME: join(home, '.qwen') },
            });

      const res = await request(app).post(url).send({
        scope: 'workspace',
        key: 'tools.workflowNameOnly',
        value: false,
      });

      expect(res.status).toBe(500);
      expect(res.headers['content-type']).toMatch(/application\/json/);
      expect(res.body).toMatchObject({ code: 'internal_error' });
      expect(persistSetting).not.toHaveBeenCalled();
      expect(readFileSync(userFile, 'utf8')).toBe('[]');
      expect(readdirSync(join(home, '.qwen'))).toEqual(['settings.json']);
    },
  );

  it.each(['/workspace/settings', '/workspaces/primary/settings'])(
    'POST %s tighten-only guard resolves user baseline from the runtime env rather than process.env',
    async (url) => {
      // process.env.QWEN_HOME has workflowNameOnly: false while workspace holds
      // true (so against process.env, incoming false would return 200 unset).
      // The runtime overlay sets workflowNameOnly: true, so the guard must use
      // the runtime overlay and reject workspace false with 400 loosening.
      seed(
        { tools: { workflowNameOnly: false } },
        { tools: { workflowNameOnly: true } },
      );
      const overlayHome = join(root, 'tighten-overlay-home');
      mkdirSync(overlayHome, { recursive: true });
      writeFileSync(
        join(overlayHome, 'settings.json'),
        JSON.stringify({
          $version: SETTINGS_VERSION,
          tools: { workflowNameOnly: true },
        }),
      );
      const { app, persistSetting } =
        url === '/workspace/settings'
          ? makeRealApp({ QWEN_HOME: overlayHome })
          : makeQualifiedApp({
              workspaceCwd: workspace,
              effectiveEnv: { QWEN_HOME: overlayHome },
            });

      const res = await request(app).post(url).send({
        scope: 'workspace',
        key: 'tools.workflowNameOnly',
        value: false,
      });

      expect(res.status).toBe(400);
      expect(res.body.code).toBe('workspace_tighten_only_setting');
      expect(persistSetting).not.toHaveBeenCalled();
    },
  );
});
