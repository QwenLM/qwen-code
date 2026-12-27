// @vitest-environment node
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import {
  mkdtempSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  buildDaemonEnv,
  capabilitiesBelongToWorkspace,
  probeDaemonWorkspace,
  startRealDaemon,
} from '../e2e/utils/real-daemon-server';

function listen(server: Server): Promise<number> {
  return new Promise((resolveListen) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      resolveListen(typeof address === 'object' && address ? address.port : 0);
    });
  });
}

function closeServer(server: Server) {
  (
    server as Server & { closeAllConnections?: () => void }
  ).closeAllConnections?.();
  server.close();
}

describe('buildDaemonEnv', () => {
  it('scrubs inherited session/config/proxy knobs and pins both config homes', () => {
    const home = join('/tmp', 'rig', 'home');
    const env = buildDaemonEnv(
      {
        HOME: join('/real', 'home'),
        QWEN_HOME: join('/real', 'home', '.qwen'),
        QWEN_CONFIG_DIR: join('/real', 'config'),
        QWEN_CLI_HOME: join('/real', 'cli'),
        QWEN_CONFIG_DIR_NAME: '.real',
        QWEN_CONVERSATIONS_DIR: join('/real', 'conversations'),
        QWEN_CODE_SESSION_ID: 'leaked-session',
        QWEN_CODE_API_KEY: 'leaked-key',
        QWEN_SERVER_TOKEN: 'leaked-token',
        QWEN_MODEL: 'leaked-model',
        OPENAI_API_KEY: 'leaked-openai-key',
        OPENAI_BASE_URL: 'https://real.provider/v1',
        OPENAI_MODEL: 'leaked-openai-model',
        HTTPS_PROXY: 'http://corp.proxy:8080',
        HTTP_PROXY: 'http://corp.proxy:8080',
        ALL_PROXY: 'socks5://corp.proxy:1080',
        https_proxy: 'http://corp.proxy:8080',
        http_proxy: 'http://corp.proxy:8080',
        all_proxy: 'socks5://corp.proxy:1080',
        NO_PROXY: 'example.com',
        no_proxy: 'example.com',
        PATH: '/usr/bin',
      },
      home,
    );
    expect(env.QWEN_HOME).toBe(join(home, '.qwen'));
    expect(env.QWEN_RUNTIME_DIR).toBe(join(home, '.qwen'));
    expect(env.HOME).toBe(home);
    expect(env.PATH).toBe('/usr/bin');
    expect(env.NO_PROXY).toBe('127.0.0.1,localhost');
    expect(env.no_proxy).toBe('127.0.0.1,localhost');
    for (const key of [
      'QWEN_CONFIG_DIR',
      'QWEN_CLI_HOME',
      'QWEN_CONFIG_DIR_NAME',
      'QWEN_CONVERSATIONS_DIR',
      'QWEN_CODE_SESSION_ID',
      'QWEN_CODE_API_KEY',
      'QWEN_SERVER_TOKEN',
      'QWEN_MODEL',
      'OPENAI_API_KEY',
      'OPENAI_BASE_URL',
      'OPENAI_MODEL',
      'HTTP_PROXY',
      'HTTPS_PROXY',
      'ALL_PROXY',
      'http_proxy',
      'https_proxy',
      'all_proxy',
    ]) {
      expect(env[key]).toBeUndefined();
    }
  });
});

describe('real daemon readiness identity and cleanup', () => {
  it('accepts only capabilities advertising this run workspace', () => {
    const workspace = join('/tmp', 'rig', 'ws');
    expect(
      capabilitiesBelongToWorkspace({ workspaceCwd: workspace }, workspace),
    ).toBe(true);
    expect(
      capabilitiesBelongToWorkspace(
        { workspaceCwd: resolve(workspace) },
        workspace,
      ),
    ).toBe(true);
    expect(
      capabilitiesBelongToWorkspace(
        { workspaceCwd: join('/tmp', 'other', 'ws') },
        workspace,
      ),
    ).toBe(false);
    expect(capabilitiesBelongToWorkspace({}, workspace)).toBe(false);
    expect(capabilitiesBelongToWorkspace(null, workspace)).toBe(false);
  });

  it('canonicalizes symlinked workspace paths on both sides', () => {
    const root = mkdtempSync(join(tmpdir(), 'qwen-table-symlink-'));
    try {
      const real = join(root, 'real');
      const link = join(root, 'link');
      mkdirSync(real);
      symlinkSync(real, link);
      const canonical = realpathSync(real);
      expect(
        capabilitiesBelongToWorkspace({ workspaceCwd: canonical }, link),
      ).toBe(true);
      expect(
        capabilitiesBelongToWorkspace({ workspaceCwd: link }, canonical),
      ).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('refuses a foreign daemon response and times out a silent listener', async () => {
    const foreign = createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ workspaceCwd: '/tmp/foreign-workspace' }));
    });
    const foreignPort = await listen(foreign);
    try {
      expect(
        await probeDaemonWorkspace(
          `http://127.0.0.1:${foreignPort}`,
          '/tmp/this-workspace',
          1000,
        ),
      ).toBe(false);
    } finally {
      closeServer(foreign);
    }

    const silent = createServer(() => {});
    const silentPort = await listen(silent);
    const started = Date.now();
    try {
      await expect(
        probeDaemonWorkspace(
          `http://127.0.0.1:${silentPort}`,
          '/tmp/this-workspace',
          100,
        ),
      ).rejects.toThrow();
      expect(Date.now() - started).toBeLessThan(4000);
    } finally {
      closeServer(silent);
    }
  });

  it('leaves no temp root behind when the wire stub cannot bind', async () => {
    const blocker = createServer();
    const stubPort = await listen(blocker);
    const before = readdirSync(tmpdir()).filter((name) =>
      name.startsWith('qwen-table-real-'),
    );
    try {
      await expect(
        startRealDaemon({ markdown: '# table', port: stubPort - 1000 }),
      ).rejects.toThrow(new RegExp(String(stubPort)));
    } finally {
      closeServer(blocker);
    }
    const after = readdirSync(tmpdir()).filter((name) =>
      name.startsWith('qwen-table-real-'),
    );
    expect(after.length).toBe(before.length);
  });
});
