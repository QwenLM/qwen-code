/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import express from 'express';
import request from 'supertest';
import type { Extension } from '@qwen-code/qwen-code-core';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { MAX_EXTENSION_WEB_UI_HTML_BYTES } from '@qwen-code/qwen-code-core/extension/extension-web-ui.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AcpSessionBridge } from '../acp-session-bridge.js';
import type { DaemonWorkspaceService } from '../workspace-service/types.js';
import { WorkspaceGenerationClosedError } from '../workspace-registry.js';
import { toExtensionEntry } from './extension-status.js';
import { registerWorkspaceExtensionRoutes } from './workspace-extensions.js';

describe('toExtensionEntry webUi projection', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-serve-ext-webui-'));
    fs.mkdirSync(path.join(tempDir, 'ui'), { recursive: true });
    fs.writeFileSync(path.join(tempDir, 'ui', 'view.html'), '<p>panel</p>');
    fs.writeFileSync(path.join(tempDir, 'GUIDE.md'), '# Guide\nDetails.');
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('omits webUi fields cleanly when an extension declares no webUi', () => {
    const ext = {
      id: 'plain',
      name: 'plain',
      version: '1.0.0',
      isActive: true,
      path: tempDir,
      config: { name: 'plain', version: '1.0.0' },
      contextFiles: [],
    } as unknown as Extension;

    const entry = toExtensionEntry(ext);
    expect('webUiPanelCount' in entry.capabilities).toBe(false);
    expect('webUiPanels' in (entry.details ?? {})).toBe(false);
    expect('webUiDetailMarkdown' in (entry.details ?? {})).toBe(false);
  });

  it('projects declarative webUi panel metadata and bounded detail Markdown without reading panel HTML', () => {
    const ext = {
      id: 'dash',
      name: 'dash',
      version: '2.0.0',
      isActive: true,
      path: tempDir,
      config: {
        name: 'dash',
        version: '2.0.0',
        webUi: {
          detailMarkdown: 'GUIDE.md',
          panels: [
            {
              id: 'overview',
              title: 'Overview',
              description: 'Read-only metrics',
              surface: 'right-panel',
              entry: 'ui/view.html',
            },
          ],
        },
      },
      contextFiles: [],
    } as unknown as Extension;

    const entry = toExtensionEntry(ext);
    expect(entry.capabilities.webUiPanelCount).toBe(1);
    expect(entry.details?.webUiPanels).toEqual([
      {
        id: 'overview',
        title: 'Overview',
        description: 'Read-only metrics',
        surface: 'right-panel',
      },
    ]);
    expect(entry.details?.webUiDetailMarkdown).toBe('# Guide\nDetails.');
  });
});

describe('GET /workspace/extensions/:name/web-ui/panels/:panelId', () => {
  let rootDir: string;
  let workspaceDir: string;
  let qwenDir: string;
  let outsideDir: string;
  let stopRoutes: (() => Promise<void>) | undefined;

  function createTestApp(opts?: { generationClosed?: boolean }) {
    const app = express();
    app.use(express.json());
    const bridge = {
      permissionPolicy: 'first-responder',
      knownClientIds: () => new Set<string>(['client-1']),
      publishWorkspaceEvent: vi.fn(),
      refreshExtensionsForAllSessions: vi.fn(async () => ({
        refreshed: 0,
        failed: 0,
      })),
      broadcastExtensionsChanged: vi.fn(),
    } as unknown as AcpSessionBridge;
    const workspaceService = {
      invalidateWorkspaceSkillsStatus: vi.fn(),
    } as unknown as DaemonWorkspaceService;

    stopRoutes = registerWorkspaceExtensionRoutes(app, {
      boundWorkspace: workspaceDir,
      bridge,
      workspace: workspaceService,
      mutate: () => (_req, _res, next) => next(),
      safeBody: (req) =>
        (req.body && typeof req.body === 'object' ? req.body : {}) as Record<
          string,
          unknown
        >,
      sendBridgeError: (res, err) => {
        if (err instanceof WorkspaceGenerationClosedError) {
          res.status(503).json({ error: err.message, code: err.code });
          return;
        }
        res.status(500).json({
          error: err instanceof Error ? err.message : String(err),
        });
      },
      isWorkspaceTrusted: () => true,
      captureGenerationAssertion: opts?.generationClosed
        ? () => () => {
            throw new WorkspaceGenerationClosedError();
          }
        : undefined,
    });
    return app;
  }

  function installFixtureExtension(
    name: string,
    manifest: Record<string, unknown>,
    files: Record<string, string>,
  ): string {
    const extPath = path.join(qwenDir, 'extensions', name);
    fs.mkdirSync(extPath, { recursive: true });
    fs.writeFileSync(
      path.join(extPath, 'qwen-extension.json'),
      JSON.stringify({ name, version: '1.0.0', ...manifest }, null, 2),
    );
    for (const [rel, content] of Object.entries(files)) {
      const fullPath = path.join(extPath, rel);
      fs.mkdirSync(path.dirname(fullPath), { recursive: true });
      fs.writeFileSync(fullPath, content);
    }
    return extPath;
  }

  beforeEach(() => {
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-webui-route-'));
    workspaceDir = path.join(rootDir, 'workspace');
    qwenDir = path.join(rootDir, '.qwen');
    outsideDir = path.join(rootDir, 'outside');
    fs.mkdirSync(workspaceDir, { recursive: true });
    fs.mkdirSync(path.join(qwenDir, 'extensions'), { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    vi.spyOn(Storage, 'getGlobalQwenDir').mockReturnValue(qwenDir);
  });

  afterEach(async () => {
    if (stopRoutes) {
      await stopRoutes();
      stopRoutes = undefined;
    }
    vi.restoreAllMocks();
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  it('serves validated panel HTML with no-store and nosniff headers, including root "..notes.html"', async () => {
    installFixtureExtension(
      'acme-ext',
      {
        webUi: {
          detailMarkdown: 'DETAIL.md',
          panels: [
            {
              id: 'status',
              title: 'Status Widget',
              description: 'Live status',
              surface: 'extension-detail',
              entry: 'ui/status.html',
            },
            {
              id: 'root-dots',
              title: 'Root Dots',
              surface: 'extension-detail',
              entry: '..notes.html',
            },
          ],
        },
      },
      {
        'DETAIL.md': '# Acme Extension',
        'ui/status.html':
          '<!doctype html><html><body><h1>OK</h1></body></html>',
        '..notes.html': '<p>Root double-dot file</p>',
      },
    );

    const app = createTestApp();

    const detailsRes = await request(app).get(
      '/workspace/extensions/acme-ext/details',
    );
    expect(detailsRes.status).toBe(200);
    expect(detailsRes.body.details.webUiDetailMarkdown).toBe(
      '# Acme Extension',
    );
    expect(detailsRes.body.details.webUiPanels).toHaveLength(2);

    const panelRes = await request(app).get(
      '/workspace/extensions/acme-ext/web-ui/panels/status',
    );
    expect(panelRes.status).toBe(200);
    expect(panelRes.headers['cache-control']).toBe('no-store');
    expect(panelRes.headers['x-content-type-options']).toBe('nosniff');
    expect(panelRes.body).toEqual({
      extensionName: 'acme-ext',
      panel: {
        id: 'status',
        title: 'Status Widget',
        description: 'Live status',
        surface: 'extension-detail',
      },
      html: '<!doctype html><html><body><h1>OK</h1></body></html>',
    });

    const dotsRes = await request(app).get(
      '/workspace/extensions/acme-ext/web-ui/panels/root-dots',
    );
    expect(dotsRes.status).toBe(200);
    expect(dotsRes.body.html).toBe('<p>Root double-dot file</p>');
  });

  it('returns 404 for unknown extension, unknown panelId, and invalid traversal panelId', async () => {
    installFixtureExtension(
      'acme-ext',
      {
        webUi: {
          panels: [
            {
              id: 'status',
              title: 'Status',
              surface: 'extension-detail',
              entry: 'ui/status.html',
            },
          ],
        },
      },
      { 'ui/status.html': '<p>OK</p>' },
    );

    const app = createTestApp();

    const missingExt = await request(app).get(
      '/workspace/extensions/missing-ext/web-ui/panels/status',
    );
    expect(missingExt.status).toBe(404);
    expect(missingExt.body.code).toBe('extension_not_found');

    const missingPanel = await request(app).get(
      '/workspace/extensions/acme-ext/web-ui/panels/does-not-exist',
    );
    expect(missingPanel.status).toBe(404);
    expect(missingPanel.body.code).toBe('web_ui_panel_not_found');

    const traversalPanel = await request(app).get(
      '/workspace/extensions/acme-ext/web-ui/panels/..%2Fsecret',
    );
    expect(traversalPanel.status).toBe(404);
    expect(traversalPanel.body.code).toBe('web_ui_panel_not_found');
  });

  it('fails closed on missing, oversized, directory, and escaping-symlink entries without leaking host paths', async () => {
    const extPath = installFixtureExtension(
      'faulty-ext',
      {
        webUi: {
          panels: [
            {
              id: 'missing',
              title: 'Missing',
              surface: 'extension-detail',
              entry: 'ui/missing.html',
            },
            {
              id: 'huge',
              title: 'Huge',
              surface: 'extension-detail',
              entry: 'ui/huge.html',
            },
            {
              id: 'dir',
              title: 'Dir',
              surface: 'extension-detail',
              entry: 'ui/dir.html',
            },
          ],
        },
      },
      {
        'ui/huge.html': 'x'.repeat(MAX_EXTENSION_WEB_UI_HTML_BYTES + 1),
      },
    );
    fs.mkdirSync(path.join(extPath, 'ui', 'dir.html'), { recursive: true });

    const secretFile = path.join(outsideDir, 'secret.html');
    fs.writeFileSync(secretFile, '<h1>SECRET</h1>');
    const escapeExtPath = installFixtureExtension(
      'escape-ext',
      {
        webUi: {
          panels: [
            {
              id: 'escape',
              title: 'Escape',
              surface: 'extension-detail',
              entry: 'ui/escape.html',
            },
          ],
        },
      },
      {},
    );
    fs.mkdirSync(path.join(escapeExtPath, 'ui'), { recursive: true });
    fs.symlinkSync(secretFile, path.join(escapeExtPath, 'ui', 'escape.html'));

    const app = createTestApp();

    const missingRes = await request(app).get(
      '/workspace/extensions/faulty-ext/web-ui/panels/missing',
    );
    expect(missingRes.status).toBe(422);
    expect(missingRes.body.code).toBe('invalid_web_ui_panel');

    const hugeRes = await request(app).get(
      '/workspace/extensions/faulty-ext/web-ui/panels/huge',
    );
    expect(hugeRes.status).toBe(422);
    expect(hugeRes.body.code).toBe('invalid_web_ui_panel');

    const dirRes = await request(app).get(
      '/workspace/extensions/faulty-ext/web-ui/panels/dir',
    );
    expect(dirRes.status).toBe(422);
    expect(dirRes.body.code).toBe('invalid_web_ui_panel');
    expect(dirRes.body.error).not.toContain(extPath);

    const escapeRes = await request(app).get(
      '/workspace/extensions/escape-ext/web-ui/panels/escape',
    );
    expect([404, 422]).toContain(escapeRes.status);
    expect(JSON.stringify(escapeRes.body)).not.toContain('SECRET');
  });

  it('rejects requests cleanly when the workspace generation is closed', async () => {
    const app = createTestApp({ generationClosed: true });
    const res = await request(app).get(
      '/workspace/extensions/acme-ext/web-ui/panels/status',
    );
    expect(res.status).toBe(503);
  });
});
