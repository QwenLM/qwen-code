/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import express from 'express';
import request from 'supertest';
import { registerWorkspaceModelsRoutes } from './workspace-models.js';
import {
  WorkspaceGenerationClosedError,
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';

const mockedHome = vi.hoisted(() => ({ dir: '' }));
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const homedir = () => mockedHome.dir || actual.homedir();
  return { ...actual, default: { ...actual, homedir }, homedir };
});

let rootDir: string;
let homeDir: string;
let primaryCwd: string;
let secondaryCwd: string;
let untrustedCwd: string;
let prevQwenHome: string | undefined;

function writeSettings(dir: string, settings: Record<string, unknown>): void {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'settings.json'),
    JSON.stringify(settings, null, 2),
  );
}

beforeEach(() => {
  rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ws-models-qualified-'));
  homeDir = path.join(rootDir, 'home');
  primaryCwd = path.join(rootDir, 'primary');
  secondaryCwd = path.join(rootDir, 'secondary');
  untrustedCwd = path.join(rootDir, 'untrusted');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(primaryCwd, { recursive: true });
  fs.mkdirSync(secondaryCwd, { recursive: true });
  fs.mkdirSync(untrustedCwd, { recursive: true });
  mockedHome.dir = homeDir;
  prevQwenHome = process.env['QWEN_HOME'];
  process.env['QWEN_HOME'] = homeDir;
  writeSettings(homeDir, {});
  writeSettings(path.join(primaryCwd, '.qwen'), {
    modelProviders: {
      openai: [{ id: 'primary-model', baseUrl: 'https://primary.example/v1' }],
    },
  });
  writeSettings(path.join(secondaryCwd, '.qwen'), {
    modelProviders: {
      openai: [
        { id: 'secondary-model', baseUrl: 'https://secondary.example/v1' },
      ],
    },
  });
});

afterEach(() => {
  mockedHome.dir = '';
  if (prevQwenHome === undefined) delete process.env['QWEN_HOME'];
  else process.env['QWEN_HOME'] = prevQwenHome;
  fs.rmSync(rootDir, { recursive: true, force: true });
});

function makeApp(opts?: { closedSecondary?: boolean }) {
  const runtime = (
    workspaceId: string,
    workspaceCwd: string,
    trusted: boolean,
    primary = false,
    closed = false,
  ) =>
    ({
      workspaceId,
      workspaceCwd,
      trusted,
      primary,
      env: { mode: 'runtime-overlay', effectiveEnv: {}, overlayKeys: [] },
      generationGuard: {
        assertOpen: () => {
          if (closed) {
            throw new WorkspaceGenerationClosedError();
          }
        },
      },
    }) as unknown as WorkspaceRuntime;

  const registry = createWorkspaceRegistry([
    runtime('primary', primaryCwd, true, true),
    runtime('secondary', secondaryCwd, true, false, opts?.closedSecondary),
    runtime('untrusted', untrustedCwd, false),
  ]);

  const app = express();
  app.use(express.json());
  const mutate = () => (_req: unknown, _res: unknown, next: () => void) =>
    next();
  registerWorkspaceModelsRoutes(app, {
    boundWorkspace: primaryCwd,
    workspaceRegistry: registry,
    env: { QWEN_HOME: homeDir },
    isWorkspaceTrusted: () => true,
    mutate,
    safeBody: (req) =>
      req.body && typeof req.body === 'object'
        ? (req.body as Record<string, unknown>)
        : {},
    persistSettings: vi.fn(),
    updateModelContextWindow: vi.fn(),
    broadcastSettingsChanged: vi.fn(),
    parseAndValidateClientId: () => undefined,
  });
  return app;
}

describe('GET /workspaces/:workspace/models', () => {
  it('lists model configurations from the selected trusted workspace instead of primary', async () => {
    const app = makeApp();
    const res = await request(app)
      .get('/workspaces/secondary/models')
      .expect(200);
    const ids = (res.body.models as Array<{ modelId: string }>).map(
      (m) => m.modelId,
    );
    expect(ids).toEqual(['secondary-model']);
  });

  it('refuses unknown, untrusted, and draining workspaces without falling back to primary', async () => {
    await request(makeApp()).get('/workspaces/missing/models').expect(400);
    await request(makeApp()).get('/workspaces/untrusted/models').expect(403);
    await request(makeApp({ closedSecondary: true }))
      .get('/workspaces/secondary/models')
      .expect(503);
  });
});
