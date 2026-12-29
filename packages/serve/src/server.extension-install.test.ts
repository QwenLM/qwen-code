/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  request,
  createServeApp,
  expectFixtureIntervalsReleased,
  restoreEnv,
  fakeBridge,
  mockTmpdir,
  baseOpts,
  WS_BOUND,
} from './__tests__/server-test-fixture.js';
import { existsSync, promises as fsp } from 'node:fs';
import * as os from 'node:os';
import { resetHomeEnvBootstrapForTesting } from '@qwen-code/settings/config/settings.js';
import * as path from 'node:path';
import { describe, it, expect, vi } from 'vitest';
import { ExtensionManager } from '@qwen-code/qwen-code-core/extension/extensionManager.js';
import { type ServeOptions } from './types.js';
import {
  resetTrustedFoldersForTesting,
  TRUSTED_FOLDERS_FILENAME,
} from '@qwen-code/settings/config/trustedFolders.js';
import {
  testExtension,
  mockExtensionManagerMethods,
} from './__tests__/server-extension-fixture.js';

describe('createServeApp', () => {
  // `vi.waitFor` defaults to a 1000ms deadline, which is a developer-machine
  // figure: on the shared pool the archive install and its settle take longer
  // than that, and release run 33713579913 lost both of these cases with
  // --retry=2 already on. The wait is scaffolding for the state these cases
  // assert, never the thing under test, so it gets the room the host needs.
  const ARCHIVE_WAIT = { timeout: 15_000 };

  describe('read-only status routes', () => {
    it('returns workspace extensions status without depending on a live session', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );
      const res = await request(app)
        .get('/workspace/extensions')
        .set('Host', `127.0.0.1:${baseOpts.port}`);

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        v: 1,
        workspaceCwd: WS_BOUND,
        initialized: true,
      });
      expect(Array.isArray(res.body.extensions)).toBe(true);
      expect(bridge.workspaceExtensionsCalls).toBe(0);
    });

    it('caches local workspace extension status briefly', async () => {
      expectFixtureIntervalsReleased();
      const now = Date.now();
      const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
      const restore = mockExtensionManagerMethods();
      try {
        const bridge = fakeBridge();
        const app = createServeApp(
          { ...baseOpts, workspace: WS_BOUND },
          undefined,
          { bridge },
        );

        const read = () =>
          request(app)
            .get('/workspace/extensions')
            .set('Host', `127.0.0.1:${baseOpts.port}`);
        const first = await read();
        const second = await read();

        expect(first.status).toBe(200);
        expect(second.status).toBe(200);
        expect(
          vi.mocked(ExtensionManager.prototype.refreshCache),
        ).toHaveBeenCalledTimes(1);

        clock.mockReturnValue(now + 2_001);
        expect((await read()).status).toBe(200);
        expect(
          vi.mocked(ExtensionManager.prototype.refreshCache),
        ).toHaveBeenCalledTimes(2);
      } finally {
        clock.mockRestore();
        restore();
      }
    });

    it('redacts extension source URLs in workspace extension status', async () => {
      const restore = mockExtensionManagerMethods({
        getLoadedExtensions: () => [
          {
            ...testExtension('private-ext'),
            installMetadata: {
              source: 'https://user:token@example.com/private-ext',
              originSource: 'QwenCode',
            },
          },
        ],
      });
      try {
        const bridge = fakeBridge();
        const app = createServeApp(
          { ...baseOpts, workspace: WS_BOUND },
          undefined,
          { bridge },
        );

        const res = await request(app)
          .get('/workspace/extensions')
          .set('Host', `127.0.0.1:${baseOpts.port}`);

        expect(res.status).toBe(200);
        expect(res.body.extensions[0]).toMatchObject({
          source: 'https://***REDACTED***@example.com/private-ext',
          originSource: 'QwenCode',
        });
      } finally {
        restore();
      }
    });

    it('omits source and updates for one-time snapshot status', async () => {
      const restore = mockExtensionManagerMethods({
        getLoadedExtensions: () => [
          {
            ...testExtension('snapshot-ext'),
            installMetadata: {
              source: 'snapshot',
              type: 'snapshot',
              installId: 'a'.repeat(64),
            },
          },
        ],
      });
      try {
        const app = createServeApp(
          { ...baseOpts, workspace: WS_BOUND },
          undefined,
          { bridge: fakeBridge() },
        );

        const res = await request(app)
          .get('/workspace/extensions')
          .set('Host', `127.0.0.1:${baseOpts.port}`);

        expect(res.status).toBe(200);
        expect(res.body.extensions[0]).toMatchObject({
          installType: 'snapshot',
          credentialPersistence: 'one_time',
          updateState: 'not updatable',
        });
        expect(res.body.extensions[0]).not.toHaveProperty('source');
      } finally {
        restore();
      }
    });

    it('installs uploaded extension archives and removes the temporary files', async () => {
      let localSourcePath = '';
      let recordedSource = '';
      let uploadedContent = '';
      const restore = mockExtensionManagerMethods({
        async prepareExtensionInstall(options) {
          localSourcePath = options.localSourcePath ?? '';
          recordedSource = options.installMetadata.source;
          uploadedContent = await fsp.readFile(localSourcePath, 'utf8');
          return testExtension('uploaded-ext');
        },
      });
      try {
        const tokenOpts: ServeOptions = { ...baseOpts, token: 'secret' };
        const bridge = fakeBridge({ knownClientIds: ['client-1'] });
        const app = createServeApp(
          { ...tokenOpts, workspace: WS_BOUND },
          undefined,
          { bridge },
        );

        const res = await request(app)
          .post(
            '/workspace/extensions/install-archive?filename=DEMO.TAR.GZ&consent=true',
          )
          .set('Host', `127.0.0.1:${tokenOpts.port}`)
          .set('Authorization', 'Bearer secret')
          .set('X-Qwen-Client-Id', 'client-1')
          .set('Content-Type', 'application/octet-stream')
          .send(Buffer.from('archive-content'));

        expect(res.status).toBe(202);
        expect(res.body).toMatchObject({ accepted: true });
        await vi.waitFor(() => {
          expect(bridge.extensionEvents.at(-1)).toMatchObject({
            status: 'installed',
            source: 'upload:DEMO.TAR.GZ',
            name: 'uploaded-ext',
          });
        }, ARCHIVE_WAIT);
        expect(recordedSource).toMatch(
          /^upload:v1:[0-9a-f-]{36}:DEMO\.TAR\.GZ$/,
        );
        expect(localSourcePath).toMatch(/extension\.tar\.gz$/);
        expect(uploadedContent).toBe('archive-content');
        expect(existsSync(localSourcePath)).toBe(false);

        const maxLengthFilename = `${'a'.repeat(251)}.ZIP`;
        const boundary = await request(app)
          .post(
            `/workspace/extensions/install-archive?filename=${maxLengthFilename}&consent=true`,
          )
          .set('Host', `127.0.0.1:${tokenOpts.port}`)
          .set('Authorization', 'Bearer secret')
          .set('X-Qwen-Client-Id', 'client-1')
          .set('Content-Type', 'application/octet-stream')
          .send(Buffer.from('boundary-content'));

        expect(boundary.status).toBe(202);
        await vi.waitFor(() => {
          expect(bridge.extensionEvents.at(-1)).toMatchObject({
            status: 'installed',
            source: `upload:${maxLengthFilename}`,
          });
        }, ARCHIVE_WAIT);
        expect(recordedSource).toMatch(/^upload:v1:[0-9a-f-]{36}:/);
        expect(recordedSource.endsWith(`:${maxLengthFilename}`)).toBe(true);
        expect(localSourcePath).toMatch(/extension\.zip$/);
        expect(uploadedContent).toBe('boundary-content');
        expect(existsSync(localSourcePath)).toBe(false);
      } finally {
        restore();
      }
    });

    it('validates extension archive upload metadata and body', async () => {
      const tokenOpts: ServeOptions = { ...baseOpts, token: 'secret' };
      const app = createServeApp(
        { ...tokenOpts, workspace: WS_BOUND },
        undefined,
        { bridge: fakeBridge() },
      );
      const upload = (query: string, body = Buffer.from('archive')) =>
        request(app)
          .post(`/workspace/extensions/install-archive?${query}`)
          .set('Host', `127.0.0.1:${tokenOpts.port}`)
          .set('Authorization', 'Bearer secret')
          .set('Content-Type', 'application/octet-stream')
          .send(body);

      const missingConsent = await upload('filename=demo.zip');
      expect(missingConsent.status).toBe(400);
      expect(missingConsent.body.error).toContain('explicit consent');

      const denied = await upload('filename=demo.zip&consent=false');
      expect(denied.status).toBe(400);
      expect(denied.body.error).toContain('explicit consent');

      const unsupported = await upload('filename=demo.tgz&consent=true');
      expect(unsupported.status).toBe(400);
      expect(unsupported.body.error).toContain('.zip or .tar.gz');

      for (const query of [
        'consent=true',
        'filename=&consent=true',
        'filename=..%2Fevil.zip&consent=true',
        'filename=..%5Cevil.zip&consent=true',
        'filename=bad%01name.zip&consent=true',
        `filename=${encodeURIComponent(`${'a'.repeat(252)}.zip`)}&consent=true`,
        `filename=${encodeURIComponent(`${'é'.repeat(128)}.zip`)}&consent=true`,
      ]) {
        const invalid = await upload(query);
        expect(invalid.status).toBe(400);
        expect(invalid.body.error).toContain('.zip or .tar.gz');
      }

      const empty = await upload(
        'filename=demo.tar.gz&consent=true',
        Buffer.alloc(0),
      );
      expect(empty.status).toBe(400);
      expect(empty.body.error).toContain('empty');

      const wrongType = await request(app)
        .post(
          '/workspace/extensions/install-archive?filename=demo.zip&consent=true',
        )
        .set('Host', `127.0.0.1:${tokenOpts.port}`)
        .set('Authorization', 'Bearer secret')
        .set('Content-Type', 'text/plain')
        .send('archive');
      expect(wrongType.status).toBe(415);
    });

    it('rejects extension archives larger than 10 MB', async () => {
      const restore = mockExtensionManagerMethods();
      try {
        const tokenOpts: ServeOptions = { ...baseOpts, token: 'secret' };
        const app = createServeApp(
          { ...tokenOpts, workspace: WS_BOUND },
          undefined,
          { bridge: fakeBridge() },
        );
        const upload = (body: Buffer) =>
          request(app)
            .post(
              '/workspace/extensions/install-archive?filename=demo.zip&consent=true',
            )
            .set('Host', `127.0.0.1:${tokenOpts.port}`)
            .set('Authorization', 'Bearer secret')
            .set('Content-Type', 'application/octet-stream')
            .send(body);

        const boundary = await upload(Buffer.alloc(10 * 1024 * 1024));
        expect(boundary.status).toBe(202);
        await vi.waitFor(
          async () => {
            const poll = await request(app)
              .get(
                `/workspace/extensions/operations/${boundary.body.operationId}`,
              )
              .set('Host', `127.0.0.1:${tokenOpts.port}`)
              .set('Authorization', 'Bearer secret');
            expect(poll.body.status).toBe('succeeded');
          },
          { timeout: 10_000 },
        );

        const oversized = await upload(Buffer.alloc(10 * 1024 * 1024 + 1));
        expect(oversized.status).toBe(413);
        expect(oversized.body).toEqual({
          error: 'Request body too large (max 10 MB)',
        });
      } finally {
        restore();
      }
    });

    it('removes failed uploads and redacts their temporary path', async () => {
      let localSourcePath = '';
      const restore = mockExtensionManagerMethods({
        async prepareExtensionInstall(options) {
          localSourcePath = options.localSourcePath ?? '';
          throw Object.assign(
            new Error(
              `Could not read ${localSourcePath} from ${options.installMetadata.source}: disk full`,
            ),
            { code: 'ENOSPC' },
          );
        },
      });
      try {
        const tokenOpts: ServeOptions = { ...baseOpts, token: 'secret' };
        const bridge = fakeBridge();
        const app = createServeApp(
          { ...tokenOpts, workspace: WS_BOUND },
          undefined,
          { bridge },
        );
        const install = await request(app)
          .post(
            '/workspace/extensions/install-archive?filename=demo.zip&consent=true',
          )
          .set('Host', `127.0.0.1:${tokenOpts.port}`)
          .set('Authorization', 'Bearer secret')
          .set('Content-Type', 'application/octet-stream')
          .send(Buffer.from('archive'));

        await vi.waitFor(async () => {
          const poll = await request(app)
            .get(`/workspace/extensions/operations/${install.body.operationId}`)
            .set('Host', `127.0.0.1:${tokenOpts.port}`)
            .set('Authorization', 'Bearer secret');
          expect(poll.body).toMatchObject({
            status: 'failed',
            code: 'ENOSPC',
            source: 'upload:demo.zip',
          });
          expect(poll.body.error).toContain('<extension-upload-dir>');
          expect(poll.body.error).toContain('upload:demo.zip');
          expect(poll.body.error).not.toContain('upload:v1:');
          expect(poll.body.error).not.toContain(path.dirname(localSourcePath));
        });
        expect(bridge.extensionEvents.at(-1)).toMatchObject({
          status: 'failed',
          error: expect.stringContaining('<extension-upload-dir>'),
        });
        expect(JSON.stringify(bridge.extensionEvents.at(-1))).not.toContain(
          path.dirname(localSourcePath),
        );
        expect(JSON.stringify(bridge.extensionEvents.at(-1))).not.toContain(
          'upload:v1:',
        );
        expect(existsSync(path.dirname(localSourcePath))).toBe(false);
      } finally {
        restore();
      }
    });

    it('redacts temporary upload directory creation failures', async () => {
      const restore = mockExtensionManagerMethods();
      mockTmpdir.value = '/private/upload-root';
      try {
        const tokenOpts: ServeOptions = { ...baseOpts, token: 'secret' };
        const app = createServeApp(
          { ...tokenOpts, workspace: WS_BOUND },
          undefined,
          { bridge: fakeBridge() },
        );
        const install = await request(app)
          .post(
            '/workspace/extensions/install-archive?filename=demo.zip&consent=true',
          )
          .set('Host', `127.0.0.1:${tokenOpts.port}`)
          .set('Authorization', 'Bearer secret')
          .set('Content-Type', 'application/octet-stream')
          .send(Buffer.from('archive'));

        await vi.waitFor(async () => {
          const poll = await request(app)
            .get(`/workspace/extensions/operations/${install.body.operationId}`)
            .set('Host', `127.0.0.1:${tokenOpts.port}`)
            .set('Authorization', 'Bearer secret');
          expect(poll.body).toMatchObject({
            status: 'failed',
            code: 'ENOENT',
            source: 'upload:demo.zip',
            error: 'Could not create the temporary extension upload directory',
          });
          expect(JSON.stringify(poll.body)).not.toContain(
            '/private/upload-root',
          );
        });
      } finally {
        mockTmpdir.value = undefined;
        restore();
      }
    });

    it('rejects a superseded archive install that requests input', async () => {
      let releaseFirst: (() => void) | undefined;
      const firstBlocked = new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
      let installCount = 0;
      let requestSetting:
        | ((setting: {
            name: string;
            description: string;
            envVar: string;
          }) => Promise<string>)
        | undefined;
      const restore = mockExtensionManagerMethods({
        async prepareExtensionInstall() {
          installCount += 1;
          if (installCount === 1) {
            const manager = this as unknown as {
              requestSetting?: typeof requestSetting;
            };
            requestSetting = manager.requestSetting?.bind(manager);
            await firstBlocked;
            await requestSetting?.({
              name: 'API key',
              description: 'API key used by this extension',
              envVar: 'API_KEY',
            });
          }
          return testExtension(`uploaded-${installCount}`);
        },
      });
      try {
        const tokenOpts: ServeOptions = { ...baseOpts, token: 'secret' };
        const app = createServeApp(
          { ...tokenOpts, workspace: WS_BOUND },
          undefined,
          { bridge: fakeBridge() },
        );
        const upload = () =>
          request(app)
            .post(
              '/workspace/extensions/install-archive?filename=demo.zip&consent=true',
            )
            .set('Host', `127.0.0.1:${tokenOpts.port}`)
            .set('Authorization', 'Bearer secret')
            .set('Content-Type', 'application/octet-stream')
            .send(Buffer.from('archive'));

        const first = await upload();
        await vi.waitFor(() => expect(requestSetting).toBeDefined());
        await vi.waitFor(async () => {
          const poll = await request(app)
            .get(`/workspace/extensions/operations/${first.body.operationId}`)
            .set('Host', `127.0.0.1:${tokenOpts.port}`)
            .set('Authorization', 'Bearer secret');
          expect(poll.body.status).toBe('running');
        });
        const second = await upload();
        releaseFirst?.();

        await vi.waitFor(async () => {
          const firstPoll = await request(app)
            .get(`/workspace/extensions/operations/${first.body.operationId}`)
            .set('Host', `127.0.0.1:${tokenOpts.port}`)
            .set('Authorization', 'Bearer secret');
          const secondPoll = await request(app)
            .get(`/workspace/extensions/operations/${second.body.operationId}`)
            .set('Host', `127.0.0.1:${tokenOpts.port}`)
            .set('Authorization', 'Bearer secret');
          expect(firstPoll.body.status).toBe('failed');
          expect(firstPoll.body.error).toContain('by a new install request');
          expect(secondPoll.body.status).toBe('succeeded');
        });

        await expect(
          requestSetting?.({
            name: 'API key',
            description: 'API key',
            envVar: 'API_KEY',
          }),
        ).rejects.toThrow('Extension operation already completed');
      } finally {
        releaseFirst?.();
        restore();
      }
    });

    it('clears superseded archive state after settling without input', async () => {
      let releaseFirst: (() => void) | undefined;
      const firstBlocked = new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
      let installCount = 0;
      let requestSetting:
        | ((setting: {
            name: string;
            description: string;
            envVar: string;
          }) => Promise<string>)
        | undefined;
      const restore = mockExtensionManagerMethods({
        async prepareExtensionInstall() {
          installCount += 1;
          if (installCount === 1) {
            const manager = this as unknown as {
              requestSetting?: typeof requestSetting;
            };
            requestSetting = manager.requestSetting?.bind(manager);
            await firstBlocked;
          }
          return testExtension(`uploaded-${installCount}`);
        },
      });
      try {
        const tokenOpts: ServeOptions = { ...baseOpts, token: 'secret' };
        const app = createServeApp(
          { ...tokenOpts, workspace: WS_BOUND },
          undefined,
          { bridge: fakeBridge() },
        );
        const upload = () =>
          request(app)
            .post(
              '/workspace/extensions/install-archive?filename=demo.zip&consent=true',
            )
            .set('Host', `127.0.0.1:${tokenOpts.port}`)
            .set('Authorization', 'Bearer secret')
            .set('Content-Type', 'application/octet-stream')
            .send(Buffer.from('archive'));

        const first = await upload();
        await vi.waitFor(
          () => expect(requestSetting).toBeDefined(),
          ARCHIVE_WAIT,
        );
        const second = await upload();
        await vi.waitFor(async () => {
          const poll = await request(app)
            .get(`/workspace/extensions/operations/${second.body.operationId}`)
            .set('Host', `127.0.0.1:${tokenOpts.port}`)
            .set('Authorization', 'Bearer secret');
          expect(poll.body.status).toBe('succeeded');
        }, ARCHIVE_WAIT);
        releaseFirst?.();
        await vi.waitFor(async () => {
          const poll = await request(app)
            .get(`/workspace/extensions/operations/${first.body.operationId}`)
            .set('Host', `127.0.0.1:${tokenOpts.port}`)
            .set('Authorization', 'Bearer secret');
          expect(poll.body.status).toBe('succeeded');
        }, ARCHIVE_WAIT);

        await expect(
          requestSetting?.({
            name: 'API key',
            description: 'API key',
            envVar: 'API_KEY',
          }),
        ).rejects.toThrow('Extension operation already completed');
      } finally {
        releaseFirst?.();
        restore();
      }
    });

    it('queues extension install without a workspace client id', async () => {
      const restore = mockExtensionManagerMethods();
      const tokenOpts: ServeOptions = { ...baseOpts, token: 'secret' };
      const bridge = fakeBridge();
      const app = createServeApp(
        { ...tokenOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );

      try {
        const res = await request(app)
          .post('/workspace/extensions/install')
          .set('Host', `127.0.0.1:${tokenOpts.port}`)
          .set('Authorization', 'Bearer secret')
          .send({ source: 'https://example.com/installed-ext', consent: true });

        expect(res.status).toBe(202);
        await vi.waitFor(() => {
          expect(bridge.extensionEvents.at(-1)).toMatchObject({
            status: 'installed',
            source: 'https://example.com/installed-ext',
          });
        });
      } finally {
        restore();
      }
    });

    it('rejects extension install from an unknown workspace client id', async () => {
      const tokenOpts: ServeOptions = { ...baseOpts, token: 'secret' };
      const bridge = fakeBridge({ knownClientIds: ['client-1'] });
      const app = createServeApp(
        { ...tokenOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );

      const res = await request(app)
        .post('/workspace/extensions/install')
        .set('Host', `127.0.0.1:${tokenOpts.port}`)
        .set('Authorization', 'Bearer secret')
        .set('X-Qwen-Client-Id', 'client-2')
        .send({ source: 'owner/repo', consent: true });

      expect(res.status).toBe(400);
      expect(res.body.code).toBe('invalid_client_id');
    });

    it('does not treat unknown workspace trust as trusted for extension install', async () => {
      const previousQwenHome = process.env['QWEN_HOME'];
      const previousTrustedFoldersPath =
        process.env['QWEN_CODE_TRUSTED_FOLDERS_PATH'];
      const tempHome = await fsp.mkdtemp(
        path.join(os.tmpdir(), 'qwen-extension-trust-'),
      );
      let managerTrustedFlag: boolean | undefined;
      const restore = mockExtensionManagerMethods({
        async prepareExtensionInstall() {
          managerTrustedFlag = (
            this as unknown as { isWorkspaceTrusted?: boolean }
          ).isWorkspaceTrusted;
          return testExtension('installed-ext');
        },
      });
      try {
        process.env['QWEN_HOME'] = tempHome;
        process.env['QWEN_CODE_TRUSTED_FOLDERS_PATH'] = path.join(
          tempHome,
          TRUSTED_FOLDERS_FILENAME,
        );
        await fsp.writeFile(
          path.join(tempHome, 'settings.json'),
          JSON.stringify({ security: { folderTrust: { enabled: true } } }),
          'utf8',
        );
        resetHomeEnvBootstrapForTesting();
        resetTrustedFoldersForTesting();

        const tokenOpts: ServeOptions = { ...baseOpts, token: 'secret' };
        const bridge = fakeBridge({ knownClientIds: ['client-1'] });
        const app = createServeApp(
          { ...tokenOpts, workspace: WS_BOUND },
          undefined,
          { bridge },
        );

        const res = await request(app)
          .post('/workspace/extensions/install')
          .set('Host', `127.0.0.1:${tokenOpts.port}`)
          .set('Authorization', 'Bearer secret')
          .set('X-Qwen-Client-Id', 'client-1')
          .send({ source: 'https://example.com/installed-ext', consent: true });

        expect(res.status).toBe(202);
        await vi.waitFor(() => {
          expect(managerTrustedFlag).toBe(false);
        });
      } finally {
        restore();
        await fsp.rm(tempHome, { recursive: true, force: true });
        restoreEnv('QWEN_HOME', previousQwenHome);
        restoreEnv(
          'QWEN_CODE_TRUSTED_FOLDERS_PATH',
          previousTrustedFoldersPath,
        );
        resetHomeEnvBootstrapForTesting();
        resetTrustedFoldersForTesting();
      }
    });

    it('queues extension install and refreshes active sessions', async () => {
      let submittedSetting: string | undefined;
      const restore = mockExtensionManagerMethods({
        async prepareExtensionInstall() {
          const manager = this as unknown as {
            requestSetting?: (setting: {
              name: string;
              description: string;
              envVar: string;
              sensitive?: boolean;
            }) => Promise<string>;
          };
          submittedSetting = await manager.requestSetting?.({
            name: 'API key',
            description: 'API key used by this extension',
            envVar: 'API_KEY',
            sensitive: true,
          });
          return testExtension('installed-ext');
        },
      });
      try {
        const tokenOpts: ServeOptions = { ...baseOpts, token: 'secret' };
        const bridge = fakeBridge({ knownClientIds: ['client-1'] });
        const app = createServeApp(
          { ...tokenOpts, workspace: WS_BOUND },
          undefined,
          { bridge },
        );

        const res = await request(app)
          .post('/workspace/extensions/install')
          .set('Host', `127.0.0.1:${tokenOpts.port}`)
          .set('Authorization', 'Bearer secret')
          .set('X-Qwen-Client-Id', 'client-1')
          .send({
            source: 'https://example.com/installed-ext',
            ref: 'v1.2.3',
            autoUpdate: true,
            allowPreRelease: true,
            consent: true,
          });

        expect(res.status).toBe(202);
        expect(res.body).toMatchObject({ accepted: true });
        expect(res.body.operationId).toEqual(expect.any(String));
        let interactionId = '';
        await vi.waitFor(async () => {
          const poll = await request(app)
            .get(
              `/workspace/extensions/operations/${encodeURIComponent(
                res.body.operationId as string,
              )}`,
            )
            .set('Host', `127.0.0.1:${tokenOpts.port}`)
            .set('Authorization', 'Bearer secret');
          expect(poll.body).toMatchObject({
            status: 'waiting_for_input',
            interaction: {
              kind: 'setting',
              setting: {
                name: 'API key',
                sensitive: true,
              },
            },
          });
          interactionId = poll.body.interaction.id as string;
        });
        const invalidSetting = await request(app)
          .post(
            `/workspace/extensions/operations/${encodeURIComponent(
              res.body.operationId as string,
            )}/interactions/${encodeURIComponent(interactionId)}`,
          )
          .set('Host', `127.0.0.1:${tokenOpts.port}`)
          .set('Authorization', 'Bearer secret')
          .set('X-Qwen-Client-Id', 'client-1')
          .send({ value: 123 });
        expect(invalidSetting.status).toBe(400);

        const stillWaiting = await request(app)
          .get(
            `/workspace/extensions/operations/${encodeURIComponent(
              res.body.operationId as string,
            )}`,
          )
          .set('Host', `127.0.0.1:${tokenOpts.port}`)
          .set('Authorization', 'Bearer secret');
        expect(stillWaiting.body).toMatchObject({
          status: 'waiting_for_input',
          interaction: { id: interactionId, kind: 'setting' },
        });

        const answer = await request(app)
          .post(
            `/workspace/extensions/operations/${encodeURIComponent(
              res.body.operationId as string,
            )}/interactions/${encodeURIComponent(interactionId)}`,
          )
          .set('Host', `127.0.0.1:${tokenOpts.port}`)
          .set('Authorization', 'Bearer secret')
          .set('X-Qwen-Client-Id', 'client-1')
          .send({ value: 'super-secret' });
        expect(answer.status).toBe(200);
        expect(answer.body).toEqual({ accepted: true });
        const completedOperation = await request(app)
          .get(
            `/workspace/extensions/operations/${encodeURIComponent(
              res.body.operationId as string,
            )}`,
          )
          .set('Host', `127.0.0.1:${tokenOpts.port}`)
          .set('Authorization', 'Bearer secret');
        expect(JSON.stringify(completedOperation.body)).not.toContain(
          'super-secret',
        );
        await vi.waitFor(() => {
          expect(bridge.extensionEvents.at(-1)).toMatchObject({
            status: 'installed',
            source: 'https://example.com/installed-ext',
            name: 'installed-ext',
            version: '1.2.3',
            refreshed: 1,
            failed: 0,
          });
        });
        expect(
          vi.mocked(ExtensionManager.prototype.prepareExtensionInstall),
        ).toHaveBeenCalledWith(
          expect.objectContaining({
            installMetadata: expect.objectContaining({
              ref: 'v1.2.3',
              autoUpdate: true,
              allowPreRelease: true,
            }),
          }),
        );
        expect(submittedSetting).toBe('super-secret');

        const poll = await request(app)
          .get(
            `/workspace/extensions/operations/${encodeURIComponent(
              res.body.operationId as string,
            )}`,
          )
          .set('Host', `127.0.0.1:${tokenOpts.port}`)
          .set('Authorization', 'Bearer secret');
        expect(poll.status).toBe(200);
        expect(poll.body).toMatchObject({
          v: 1,
          operationId: res.body.operationId,
          operation: 'install',
          status: 'succeeded',
          source: 'https://example.com/installed-ext',
          result: {
            status: 'installed',
            source: 'https://example.com/installed-ext',
            name: 'installed-ext',
            version: '1.2.3',
            refreshed: 1,
            failed: 0,
          },
        });
        expect(JSON.stringify(poll.body)).not.toContain('super-secret');
      } finally {
        restore();
      }
    });

    it('accepts a marketplace plugin selection while installing', async () => {
      let submittedPlugin: string | undefined;
      const restore = mockExtensionManagerMethods({
        async prepareExtensionInstall() {
          const manager = this as unknown as {
            requestChoicePlugin?: (marketplace: {
              name: string;
              owner: { name: string; email: string };
              plugins: Array<{
                name: string;
                source: string;
                category?: string;
                tags?: string[];
              }>;
            }) => Promise<string>;
          };
          submittedPlugin = await manager.requestChoicePlugin?.({
            name: 'example-marketplace',
            owner: { name: 'Example', email: 'example@example.com' },
            plugins: [
              {
                name: 'example-plugin',
                source:
                  'https://user:token@example.com/plugin?token=secret#private',
                category: 'tools',
                tags: ['example'],
              },
            ],
          });
          return testExtension('example-plugin');
        },
      });
      try {
        const tokenOpts: ServeOptions = { ...baseOpts, token: 'secret' };
        const bridge = fakeBridge({ knownClientIds: ['client-1'] });
        const app = createServeApp(
          { ...tokenOpts, workspace: WS_BOUND },
          undefined,
          { bridge },
        );
        const install = await request(app)
          .post('/workspace/extensions/install')
          .set('Host', `127.0.0.1:${tokenOpts.port}`)
          .set('Authorization', 'Bearer secret')
          .set('X-Qwen-Client-Id', 'client-1')
          .send({ source: 'https://example.com/marketplace', consent: true });

        let interactionId = '';
        await vi.waitFor(async () => {
          const poll = await request(app)
            .get(
              `/workspace/extensions/operations/${encodeURIComponent(
                install.body.operationId as string,
              )}`,
            )
            .set('Host', `127.0.0.1:${tokenOpts.port}`)
            .set('Authorization', 'Bearer secret');
          expect(poll.body).toMatchObject({
            status: 'waiting_for_input',
            interaction: {
              kind: 'marketplace_plugin',
              marketplace: { name: 'example-marketplace' },
              plugins: [
                {
                  name: 'example-plugin',
                  source: 'https://***REDACTED***@example.com/plugin',
                  category: 'tools',
                  tags: ['example'],
                },
              ],
            },
          });
          expect(JSON.stringify(poll.body)).not.toContain('user:token');
          interactionId = poll.body.interaction.id as string;
        });
        const invalid = await request(app)
          .post(
            `/workspace/extensions/operations/${encodeURIComponent(
              install.body.operationId as string,
            )}/interactions/${encodeURIComponent(interactionId)}`,
          )
          .set('Host', `127.0.0.1:${tokenOpts.port}`)
          .set('Authorization', 'Bearer secret')
          .set('X-Qwen-Client-Id', 'client-1')
          .send({ pluginName: 'missing-plugin' });
        expect(invalid.status).toBe(400);

        const missing = await request(app)
          .post(
            `/workspace/extensions/operations/${encodeURIComponent(
              install.body.operationId as string,
            )}/interactions/missing-interaction`,
          )
          .set('Host', `127.0.0.1:${tokenOpts.port}`)
          .set('Authorization', 'Bearer secret')
          .send({ pluginName: 'example-plugin' });
        expect(missing.status).toBe(404);

        const answer = await request(app)
          .post(
            `/workspace/extensions/operations/${encodeURIComponent(
              install.body.operationId as string,
            )}/interactions/${encodeURIComponent(interactionId)}`,
          )
          .set('Host', `127.0.0.1:${tokenOpts.port}`)
          .set('Authorization', 'Bearer secret')
          .set('X-Qwen-Client-Id', 'client-1')
          .send({ pluginName: 'example-plugin' });
        expect(answer.status).toBe(200);
        await vi.waitFor(() => {
          expect(submittedPlugin).toBe('example-plugin');
          expect(bridge.extensionEvents.at(-1)).toMatchObject({
            status: 'installed',
            name: 'example-plugin',
          });
        });
      } finally {
        restore();
      }
    });

    it('fails an install when a marketplace has no plugins', async () => {
      const restore = mockExtensionManagerMethods({
        async prepareExtensionInstall() {
          const manager = this as unknown as {
            requestChoicePlugin?: (marketplace: {
              name: string;
              owner: { name: string; email: string };
              plugins: [];
            }) => Promise<string>;
          };
          await manager.requestChoicePlugin?.({
            name: 'empty-marketplace',
            owner: { name: 'Example', email: 'example@example.com' },
            plugins: [],
          });
          return testExtension('unreachable');
        },
      });
      try {
        const tokenOpts: ServeOptions = { ...baseOpts, token: 'secret' };
        const app = createServeApp(
          { ...tokenOpts, workspace: WS_BOUND },
          undefined,
          { bridge: fakeBridge() },
        );
        const install = await request(app)
          .post('/workspace/extensions/install')
          .set('Host', `127.0.0.1:${tokenOpts.port}`)
          .set('Authorization', 'Bearer secret')
          .send({ source: 'https://example.com/marketplace', consent: true });

        await vi.waitFor(async () => {
          const poll = await request(app)
            .get(`/workspace/extensions/operations/${install.body.operationId}`)
            .set('Host', `127.0.0.1:${tokenOpts.port}`)
            .set('Authorization', 'Bearer secret');
          expect(poll.body).toMatchObject({
            status: 'failed',
            error: expect.stringContaining('has no plugins'),
          });
        });
      } finally {
        restore();
      }
    });

    it('cancels an extension interaction from the client', async () => {
      const restore = mockExtensionManagerMethods({
        async prepareExtensionInstall() {
          const manager = this as unknown as {
            requestSetting?: (setting: {
              name: string;
              description: string;
              envVar: string;
            }) => Promise<string>;
          };
          await manager.requestSetting?.({
            name: 'API key',
            description: 'API key used by this extension',
            envVar: 'API_KEY',
          });
          return testExtension('installed-ext');
        },
      });
      try {
        const tokenOpts: ServeOptions = { ...baseOpts, token: 'secret' };
        const app = createServeApp(
          { ...tokenOpts, workspace: WS_BOUND },
          undefined,
          { bridge: fakeBridge() },
        );
        const install = await request(app)
          .post('/workspace/extensions/install')
          .set('Host', `127.0.0.1:${tokenOpts.port}`)
          .set('Authorization', 'Bearer secret')
          .send({ source: 'https://example.com/installed-ext', consent: true });

        let interactionId = '';
        await vi.waitFor(async () => {
          const poll = await request(app)
            .get(`/workspace/extensions/operations/${install.body.operationId}`)
            .set('Host', `127.0.0.1:${tokenOpts.port}`)
            .set('Authorization', 'Bearer secret');
          expect(poll.body.status).toBe('waiting_for_input');
          interactionId = poll.body.interaction.id as string;
        });

        const cancel = await request(app)
          .post(
            `/workspace/extensions/operations/${install.body.operationId}/interactions/${interactionId}`,
          )
          .set('Host', `127.0.0.1:${tokenOpts.port}`)
          .set('Authorization', 'Bearer secret')
          .send({ cancelled: true });
        expect(cancel.status).toBe(200);

        await vi.waitFor(async () => {
          const poll = await request(app)
            .get(`/workspace/extensions/operations/${install.body.operationId}`)
            .set('Host', `127.0.0.1:${tokenOpts.port}`)
            .set('Authorization', 'Bearer secret');
          expect(poll.body.status).toBe('failed');
          expect(poll.body.error).toContain('cancelled');
        });
      } finally {
        restore();
      }
    });

    it('fails an extension operation when its interaction times out', async () => {
      let expireInteraction: (() => void) | undefined;
      const realSetTimeout = globalThis.setTimeout;
      const timeoutSpy = vi
        .spyOn(globalThis, 'setTimeout')
        .mockImplementation(((handler, timeout, ...args) => {
          if (
            typeof timeout === 'number' &&
            timeout > 9 * 60_000 &&
            timeout <= 10 * 60_000 &&
            typeof handler === 'function'
          ) {
            expireInteraction = () => handler(...args);
            return -1 as unknown as ReturnType<typeof setTimeout>;
          }
          return realSetTimeout(handler, timeout, ...args);
        }) as typeof setTimeout);
      const restore = mockExtensionManagerMethods({
        async prepareExtensionInstall() {
          const manager = this as unknown as {
            requestSetting?: (setting: {
              name: string;
              description: string;
              envVar: string;
            }) => Promise<string>;
          };
          await manager.requestSetting?.({
            name: 'API key',
            description: 'API key used by this extension',
            envVar: 'API_KEY',
          });
          return testExtension('installed-ext');
        },
      });
      try {
        const tokenOpts: ServeOptions = { ...baseOpts, token: 'secret' };
        const app = createServeApp(
          { ...tokenOpts, workspace: WS_BOUND },
          undefined,
          { bridge: fakeBridge() },
        );
        const install = await request(app)
          .post('/workspace/extensions/install')
          .set('Host', `127.0.0.1:${tokenOpts.port}`)
          .set('Authorization', 'Bearer secret')
          .send({ source: 'https://example.com/installed-ext', consent: true });

        await vi.waitFor(async () => {
          const poll = await request(app)
            .get(`/workspace/extensions/operations/${install.body.operationId}`)
            .set('Host', `127.0.0.1:${tokenOpts.port}`)
            .set('Authorization', 'Bearer secret');
          expect(poll.body.status).toBe('waiting_for_input');
        });

        expect(expireInteraction).toBeDefined();
        expireInteraction?.();

        await vi.waitFor(async () => {
          const poll = await request(app)
            .get(`/workspace/extensions/operations/${install.body.operationId}`)
            .set('Host', `127.0.0.1:${tokenOpts.port}`)
            .set('Authorization', 'Bearer secret');
          expect(poll.body.status).toBe('failed');
          expect(poll.body.error).toContain('timed out');
        });
      } finally {
        timeoutSpy.mockRestore();
        restore();
      }
    });

    it('cancels a pending install interaction before queuing a new install', async () => {
      let installCount = 0;
      const restore = mockExtensionManagerMethods({
        async prepareExtensionInstall() {
          installCount += 1;
          if (installCount === 1) {
            const manager = this as unknown as {
              requestChoicePlugin?: (marketplace: {
                name: string;
                owner: { name: string; email: string };
                plugins: Array<{ name: string; source: string }>;
              }) => Promise<string>;
            };
            await manager.requestChoicePlugin?.({
              name: 'example-marketplace',
              owner: { name: 'Example', email: 'example@example.com' },
              plugins: [
                {
                  name: 'example-plugin',
                  source: 'https://example.com/plugin',
                },
              ],
            });
          }
          return testExtension(`installed-${installCount}`);
        },
      });
      try {
        const tokenOpts: ServeOptions = { ...baseOpts, token: 'secret' };
        const app = createServeApp(
          { ...tokenOpts, workspace: WS_BOUND },
          undefined,
          { bridge: fakeBridge({ knownClientIds: ['client-1'] }) },
        );
        const install = (source: string) =>
          request(app)
            .post('/workspace/extensions/install')
            .set('Host', `127.0.0.1:${tokenOpts.port}`)
            .set('Authorization', 'Bearer secret')
            .send({ source, consent: true });

        const first = await install('https://example.com/first');
        await vi.waitFor(async () => {
          const poll = await request(app)
            .get(`/workspace/extensions/operations/${first.body.operationId}`)
            .set('Host', `127.0.0.1:${tokenOpts.port}`)
            .set('Authorization', 'Bearer secret');
          expect(poll.body.status).toBe('waiting_for_input');
        });

        const invalid = await install(
          'C:\\Users\\test\\missing-qwen-extension',
        );
        expect(invalid.status).toBe(400);

        const stillWaiting = await request(app)
          .get(`/workspace/extensions/operations/${first.body.operationId}`)
          .set('Host', `127.0.0.1:${tokenOpts.port}`)
          .set('Authorization', 'Bearer secret');
        expect(stillWaiting.body.status).toBe('waiting_for_input');

        const second = await install('https://example.com/second');
        await vi.waitFor(async () => {
          const firstPoll = await request(app)
            .get(`/workspace/extensions/operations/${first.body.operationId}`)
            .set('Host', `127.0.0.1:${tokenOpts.port}`)
            .set('Authorization', 'Bearer secret');
          const secondPoll = await request(app)
            .get(`/workspace/extensions/operations/${second.body.operationId}`)
            .set('Host', `127.0.0.1:${tokenOpts.port}`)
            .set('Authorization', 'Bearer secret');
          expect(firstPoll.body.status).toBe('failed');
          expect(secondPoll.body.status).toBe('succeeded');
        });
      } finally {
        restore();
      }
    });

    it('rejects a superseded install that requests input after replacement', async () => {
      let releaseFirst: (() => void) | undefined;
      const firstBlocked = new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
      let installCount = 0;
      const restore = mockExtensionManagerMethods({
        async prepareExtensionInstall() {
          installCount += 1;
          if (installCount === 1) {
            await firstBlocked;
            const manager = this as unknown as {
              requestSetting?: (setting: {
                name: string;
                description: string;
                envVar: string;
              }) => Promise<string>;
            };
            await manager.requestSetting?.({
              name: 'API key',
              description: 'API key used by this extension',
              envVar: 'API_KEY',
            });
          }
          return testExtension(`installed-${installCount}`);
        },
      });
      try {
        const tokenOpts: ServeOptions = { ...baseOpts, token: 'secret' };
        const app = createServeApp(
          { ...tokenOpts, workspace: WS_BOUND },
          undefined,
          { bridge: fakeBridge() },
        );
        const install = (source: string) =>
          request(app)
            .post('/workspace/extensions/install')
            .set('Host', `127.0.0.1:${tokenOpts.port}`)
            .set('Authorization', 'Bearer secret')
            .send({ source, consent: true });

        const first = await install('https://example.com/first');
        await vi.waitFor(async () => {
          const poll = await request(app)
            .get(`/workspace/extensions/operations/${first.body.operationId}`)
            .set('Host', `127.0.0.1:${tokenOpts.port}`)
            .set('Authorization', 'Bearer secret');
          expect(poll.body.status).toBe('running');
        });
        const second = await install('https://example.com/second');
        releaseFirst?.();

        await vi.waitFor(async () => {
          const firstPoll = await request(app)
            .get(`/workspace/extensions/operations/${first.body.operationId}`)
            .set('Host', `127.0.0.1:${tokenOpts.port}`)
            .set('Authorization', 'Bearer secret');
          const secondPoll = await request(app)
            .get(`/workspace/extensions/operations/${second.body.operationId}`)
            .set('Host', `127.0.0.1:${tokenOpts.port}`)
            .set('Authorization', 'Bearer secret');
          expect(firstPoll.body.status).toBe('failed');
          expect(secondPoll.body.status).toBe('succeeded');
        });
      } finally {
        restore();
      }
    });

    it('does not cancel a pending interaction when the queue is full', async () => {
      let installCount = 0;
      let releaseEnable: (() => void) | undefined;
      const enableBlocked = new Promise<void>((resolve) => {
        releaseEnable = resolve;
      });
      const restore = mockExtensionManagerMethods({
        async prepareExtensionInstall() {
          installCount += 1;
          if (installCount === 1) {
            const manager = this as unknown as {
              requestChoicePlugin?: (marketplace: {
                name: string;
                owner: { name: string; email: string };
                plugins: Array<{ name: string; source: string }>;
              }) => Promise<string>;
            };
            await manager.requestChoicePlugin?.({
              name: 'example-marketplace',
              owner: { name: 'Example', email: 'example@example.com' },
              plugins: [{ name: 'plugin', source: '.' }],
            });
          }
          return testExtension(`installed-${installCount}`);
        },
        async enableExtension() {
          await enableBlocked;
          return { generation: 1 };
        },
      });
      try {
        const tokenOpts: ServeOptions = { ...baseOpts, token: 'secret' };
        const bridge = fakeBridge();
        const app = createServeApp(
          { ...tokenOpts, workspace: WS_BOUND },
          undefined,
          { bridge },
        );
        const install = (index: number) =>
          request(app)
            .post('/workspace/extensions/install')
            .set('Host', `127.0.0.1:${tokenOpts.port}`)
            .set('Authorization', 'Bearer secret')
            .send({
              source: `https://example.com/extension-${index}`,
              consent: true,
            });

        const first = await install(0);
        let interactionId = '';
        await vi.waitFor(async () => {
          const poll = await request(app)
            .get(`/workspace/extensions/operations/${first.body.operationId}`)
            .set('Host', `127.0.0.1:${tokenOpts.port}`)
            .set('Authorization', 'Bearer secret');
          expect(poll.body.status).toBe('waiting_for_input');
          interactionId = poll.body.interaction.id as string;
        });

        const queued = await Promise.all(
          Array.from({ length: 9 }, () =>
            request(app)
              .post('/workspace/extensions/TEST-EXT/enable')
              .set('Host', `127.0.0.1:${tokenOpts.port}`)
              .set('Authorization', 'Bearer secret')
              .send({ scope: 'user' }),
          ),
        );
        expect(queued.every((response) => response.status === 202)).toBe(true);
        const rejected = await install(10);
        expect(rejected.status).toBe(429);

        const stillWaiting = await request(app)
          .get(`/workspace/extensions/operations/${first.body.operationId}`)
          .set('Host', `127.0.0.1:${tokenOpts.port}`)
          .set('Authorization', 'Bearer secret');
        expect(stillWaiting.body.status).toBe('waiting_for_input');

        await request(app)
          .post(
            `/workspace/extensions/operations/${first.body.operationId}/interactions/${interactionId}`,
          )
          .set('Host', `127.0.0.1:${tokenOpts.port}`)
          .set('Authorization', 'Bearer secret')
          .send({ cancelled: true });
        releaseEnable?.();
        await vi.waitFor(async () => {
          const operations = await Promise.all(
            queued.map((response) =>
              request(app)
                .get(
                  `/workspace/extensions/operations/${response.body.operationId}`,
                )
                .set('Host', `127.0.0.1:${tokenOpts.port}`)
                .set('Authorization', 'Bearer secret'),
            ),
          );
          expect(
            operations.every(
              (operation) => operation.body.status === 'succeeded',
            ),
          ).toBe(true);
        });
      } finally {
        releaseEnable?.();
        restore();
      }
    });
  });
});
