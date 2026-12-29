/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import lockfile from 'proper-lockfile';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AuthType } from '../core/contentGenerator.js';
import { makeFakeConfig } from '../test-utils/config.js';
import { preloadRuntimeFetchModule } from '../utils/runtimeFetchOptions.js';
import { QwenContentGenerator } from './qwenContentGenerator.js';
import { SharedTokenManager } from './sharedTokenManager.js';
import {
  cacheQwenCredentials,
  clearQwenCredentials,
  QwenOAuth2Client,
  type IQwenOAuth2Client,
  type QwenCredentials,
  type TokenRefreshData,
} from './qwenOAuth2.js';

const singleton = SharedTokenManager as unknown as {
  instance: SharedTokenManager | null;
};

describe('SharedTokenManager lock ownership (real filesystem)', () => {
  let home: string;
  let manager: SharedTokenManager;

  beforeEach(async () => {
    home = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-lock-'));
    vi.stubEnv('QWEN_HOME', home);
    singleton.instance = null;
    manager = SharedTokenManager.getInstance();
  });

  afterEach(async () => {
    manager.cleanup();
    singleton.instance = null;
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    await fs.rm(home, { recursive: true, force: true });
  });

  const account = (id: string): QwenCredentials => ({
    access_token: id,
    refresh_token: `${id}-refresh`,
    token_type: 'Bearer',
    expiry_date: Date.now() + 3_600_000,
  });

  it('preserves the previous login when saving new credentials times out on the write lock', async () => {
    const file = path.join(home, 'oauth_creds.json');
    const previous = account('A');
    const next = account('B');
    await cacheQwenCredentials(previous);
    const release = await lockfile.lock(file, { realpath: false });
    try {
      await expect(cacheQwenCredentials(next)).rejects.toThrow(
        'Failed to cache credentials',
      );
      expect(JSON.parse(await fs.readFile(file, 'utf8'))).toEqual(previous);
    } finally {
      await release();
    }

    await cacheQwenCredentials(next);
    expect(JSON.parse(await fs.readFile(file, 'utf8'))).toEqual(next);
  });

  it.each([200, 400, 401])(
    'keeps a newer login when the previous refresh returns %i',
    async (status) => {
      const next = account('B');
      await cacheQwenCredentials(account('A'));
      const client = new QwenOAuth2Client();
      vi.stubGlobal('fetch', async () => {
        await cacheQwenCredentials(next);
        return Response.json(
          status === 200
            ? { ...account('A-renewed'), expires_in: 3600 }
            : { error: 'invalid_grant' },
          { status },
        );
      });

      const result = await manager.getValidCredentials(client, true);
      expect(result).toEqual(next);
      expect(client.getCredentials()).toEqual(next);
      expect(manager.getCurrentCredentials()).toEqual(next);
      const saved = await fs.readFile(
        path.join(home, 'oauth_creds.json'),
        'utf8',
      );
      expect(JSON.parse(saved)).toEqual(next);
    },
  );

  it.each([400, 401])(
    'clears the same login on refresh rejection %i',
    async (status) => {
      await cacheQwenCredentials(account('A'));
      vi.stubGlobal('fetch', async () =>
        Response.json({ error: 'invalid_grant' }, { status }),
      );
      const client = new QwenOAuth2Client();
      await expect(manager.getValidCredentials(client, true)).rejects.toThrow(
        'Refresh token expired or invalid',
      );
      expect(manager.getCurrentCredentials()).toBeNull();
      await expect(
        fs.stat(path.join(home, 'oauth_creds.json')),
      ).rejects.toMatchObject({
        code: 'ENOENT',
      });
    },
  );

  it.each([400, 401])(
    'keeps the /auth hint without retrying a rejected refresh (HTTP %i)',
    async (status) => {
      await preloadRuntimeFetchModule();
      await cacheQwenCredentials({
        ...account('A'),
        expiry_date: Date.now() - 1,
      });
      vi.stubGlobal('fetch', async () =>
        Response.json({ error: 'invalid_grant' }, { status }),
      );
      const generator = new QwenContentGenerator(
        new QwenOAuth2Client(),
        { authType: AuthType.QWEN_OAUTH, model: 'qwen-turbo', apiKey: 'test' },
        makeFakeConfig(),
      );
      const lookup = vi.spyOn(manager, 'getValidCredentials');

      await expect(
        generator.generateContent(
          { model: 'qwen-turbo', contents: 'Hi' },
          'id',
        ),
      ).rejects.toThrow('/auth');
      expect(lookup).toHaveBeenCalledTimes(1);
    },
  );

  it.each([200, 400, 401])(
    'does not undo logout when the pending refresh returns %i',
    async (status) => {
      await cacheQwenCredentials(account('A'));
      vi.stubGlobal('fetch', async () => {
        await clearQwenCredentials();
        return Response.json(
          status === 200
            ? { ...account('A-renewed'), expires_in: 3600 }
            : { error: 'invalid_grant' },
          { status },
        );
      });
      const client = new QwenOAuth2Client();
      await expect(manager.getValidCredentials(client, true)).rejects.toThrow(
        'Credentials removed during refresh',
      );
      expect(manager.getCurrentCredentials()).toBeNull();
      expect(client.getCredentials().access_token).toBeUndefined();
      await expect(
        fs.stat(path.join(home, 'oauth_creds.json')),
      ).rejects.toMatchObject({
        code: 'ENOENT',
      });
    },
  );

  it('rejects a live client refreshing after logout', async () => {
    const client = new QwenOAuth2Client();
    await cacheQwenCredentials(account('A'));
    client.setCredentials(await manager.getValidCredentials(client));
    await clearQwenCredentials();
    const refresh = vi.fn(async () =>
      Response.json({ ...account('A-renewed'), expires_in: 3600 }),
    );
    vi.stubGlobal('fetch', refresh);

    await expect(manager.getValidCredentials(client, true)).rejects.toThrow(
      'No refresh token available',
    );
    expect(refresh).not.toHaveBeenCalled();
    expect(client.getCredentials()).toEqual({});
    expect(manager.getCurrentCredentials()).toBeNull();
    await expect(
      fs.stat(path.join(home, 'oauth_creds.json')),
    ).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('rejects a second live client after logout while the first refresh is pending', async () => {
    const first = new QwenOAuth2Client();
    const second = new QwenOAuth2Client();
    await cacheQwenCredentials(account('A'));
    second.setCredentials(await manager.getValidCredentials(first));
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const refresh = vi.fn(async () => {
      await pending;
      return Response.json({ ...account('A-renewed'), expires_in: 3600 });
    });
    vi.stubGlobal('fetch', refresh);

    const firstRefresh = manager.getValidCredentials(first, true);
    await vi.waitFor(() => expect(refresh).toHaveBeenCalledOnce());
    await clearQwenCredentials();
    const secondRefresh = manager.getValidCredentials(second, true);
    release();

    await Promise.all([
      expect(firstRefresh).rejects.toThrow(
        'Credentials removed during refresh',
      ),
      expect(secondRefresh).rejects.toThrow('No refresh token available'),
    ]);
    expect(refresh).toHaveBeenCalledOnce();
    expect(first.getCredentials()).toEqual({});
    expect(second.getCredentials()).toEqual({});
    expect(manager.getCurrentCredentials()).toBeNull();
    await expect(
      fs.stat(path.join(home, 'oauth_creds.json')),
    ).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('removes the lock file it acquired when the process exits', async () => {
    let resolveRefresh!: (value: TokenRefreshData) => void;
    const refresh = new Promise<TokenRefreshData>((resolve) => {
      resolveRefresh = resolve;
    });
    const credentials: QwenCredentials = {
      access_token: 'expired-token',
      refresh_token: 'refresh-token',
      token_type: 'Bearer',
      expiry_date: Date.now() - 1000,
      resource_url: 'https://example.com',
    };
    await cacheQwenCredentials(credentials);
    const client: IQwenOAuth2Client = {
      getCredentials: vi.fn(() => credentials),
      setCredentials: vi.fn(),
      getAccessToken: vi.fn(),
      requestDeviceAuthorization: vi.fn(),
      pollDeviceToken: vi.fn(),
      refreshAccessToken: vi.fn(() => refresh),
    };

    const pending = manager.getValidCredentials(client);
    const lockPath = path.join(home, 'oauth_creds.lock');

    await vi.waitFor(
      async () => {
        await expect(fs.readFile(lockPath, 'utf8')).resolves.toBeTruthy();
      },
      { timeout: 5000 },
    );

    // The exit handler can only match the on-disk token if acquisition stored
    // exactly the bytes it wrote.
    const lockToken = await fs.readFile(lockPath, 'utf8');
    expect(lockToken.length).toBeGreaterThan(0);

    manager.cleanup();
    await expect(fs.readFile(lockPath, 'utf8')).rejects.toMatchObject({
      code: 'ENOENT',
    });

    resolveRefresh({
      access_token: 'fresh-access-token',
      token_type: 'Bearer',
      expires_in: 3600,
      refresh_token: 'fresh-refresh-token',
      resource_url: 'https://example.com',
    });
    await pending;
  });
});
