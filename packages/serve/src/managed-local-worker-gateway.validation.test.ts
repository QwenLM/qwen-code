/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  chmod,
  mkdir,
  mkdtemp,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  buildManagedLocalWorkerGatewayJavaEnv,
  MANAGED_LOCAL_WORKER_GATEWAY_ENV_KEYS,
  resolveManagedLocalWorkerGatewayConfig,
  startManagedLocalWorkerGateway,
} from './managed-local-worker-gateway.js';

const VALID_PROVIDER_TOKEN = 'provider-token-valid-1234567890';

describe('managed-local worker-gateway config validation edge cases', () => {
  it('accepts HTTP default port 80 for spawn origins and normalizes wildcard hosts to loopback origins', () => {
    const config = resolveManagedLocalWorkerGatewayConfig({
      enabled: true,
      entryPath: process.execPath,
      publicHost: '0.0.0.0',
      publicPort: 80,
      providerHost: '::',
      providerPort: 81,
      proxyHost: '::',
      proxyPort: 82,
      providerToken: VALID_PROVIDER_TOKEN,
      managementToken: VALID_PROVIDER_TOKEN,
    });
    expect(config.mode).toBe('spawn');
    if (config.mode !== 'spawn') {
      throw new Error('Expected spawn config');
    }
    expect(config.publicHost).toBe('0.0.0.0');
    expect(config.providerHost).toBe('::');
    expect(config.proxyHost).toBe('::');
    expect(config.publicUrl).toBe('http://127.0.0.1');
    expect(config.providerUrl).toBe('http://127.0.0.1:81');
    expect(config.proxyOrigin).toBe('http://127.0.0.1:82');
    expect(
      buildManagedLocalWorkerGatewayJavaEnv({
        enabled: true,
        publicUrl: config.publicUrl,
        providerUrl: config.providerUrl,
        proxyOrigin: config.proxyOrigin,
        config,
      }),
    ).toMatchObject({
      QWEN_MANAGED_WORKER_GATEWAY_PUBLIC_URL: 'http://127.0.0.1',
      QWEN_MANAGED_AGENT_EXTERNAL_RUNTIME_PROVIDER_URL: 'http://127.0.0.1:81',
      QWEN_MANAGED_WORKER_GATEWAY_PROXY_ORIGIN: 'http://127.0.0.1:82',
    });
  });

  it('rejects custom healthPath in spawn mode because the child only serves /healthz', () => {
    expect(() =>
      resolveManagedLocalWorkerGatewayConfig({
        enabled: true,
        entryPath: process.execPath,
        healthPath: '/readyz',
      }),
    ).toThrow(/only supports healthPath "\/healthz"/);
    expect(
      resolveManagedLocalWorkerGatewayConfig({
        url: 'https://gateway.example.test',
        healthPath: '/readyz',
      }),
    ).toMatchObject({ mode: 'external', healthPath: '/readyz' });
  });

  it('honors explicit enabled flags without parsing the env boolean', () => {
    const env = {
      [MANAGED_LOCAL_WORKER_GATEWAY_ENV_KEYS.enabled]: 'maybe',
    };
    expect(
      resolveManagedLocalWorkerGatewayConfig({ enabled: false }, env),
    ).toEqual({ mode: 'disabled', enabled: false });
    expect(
      resolveManagedLocalWorkerGatewayConfig(
        { enabled: true, entryPath: process.execPath },
        env,
      ).mode,
    ).toBe('spawn');
  });

  it('rejects proxy origins with credentials, query, fragment, or path', () => {
    for (const proxyOrigin of [
      'https://user:pass@proxy.example.test',
      'https://proxy.example.test/?x=1',
      'https://proxy.example.test/#frag',
      'https://proxy.example.test/prefix',
    ]) {
      expect(() =>
        resolveManagedLocalWorkerGatewayConfig({
          enabled: true,
          entryPath: process.execPath,
          proxyOrigin,
        }),
      ).toThrow(/must not contain path, query, fragment, or credentials/);
    }
  });

  it('resolves the default dbPath from the provided child cwd', () => {
    const cwd = path.resolve('worker-gateway-custom-cwd');
    const config = resolveManagedLocalWorkerGatewayConfig(
      { enabled: true, entryPath: process.execPath },
      {},
      cwd,
    );
    expect(config.mode).toBe('spawn');
    if (config.mode !== 'spawn') {
      throw new Error('Expected spawn config');
    }
    expect(config.dbPath).toBe(path.join(cwd, 'worker-gateway.db'));
  });

  it('rejects spawn dbPath targets that are directories or whose parent is a file, and resolves relative paths against child cwd', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'wg-dbpath-'));
    try {
      const directoryTarget = path.join(root, 'db-as-directory');
      await mkdir(directoryTarget);
      const fileParent = path.join(root, 'not-a-directory');
      await writeFile(fileParent, 'x');
      expect(() =>
        resolveManagedLocalWorkerGatewayConfig({
          enabled: true,
          entryPath: process.execPath,
          dbPath: directoryTarget,
        }),
      ).toThrow(/dbPath target is not a regular file/);
      expect(() =>
        resolveManagedLocalWorkerGatewayConfig({
          enabled: true,
          entryPath: process.execPath,
          dbPath: path.join(fileParent, 'worker-gateway.db'),
        }),
      ).toThrow(/dbPath parent is not a directory/);
      const relativeConfig = resolveManagedLocalWorkerGatewayConfig(
        {
          enabled: true,
          entryPath: process.execPath,
          dbPath: path.join('nested', 'worker-gateway.db'),
        },
        {},
        root,
      );
      expect(relativeConfig.mode).toBe('spawn');
      if (relativeConfig.mode !== 'spawn') {
        throw new Error('Expected spawn config');
      }
      expect(relativeConfig.dbPath).toBe(
        path.join(root, 'nested', 'worker-gateway.db'),
      );
      for (const fileUri of [
        `file:${directoryTarget}?mode=rwc`,
        `file:${path.join(fileParent, 'worker-gateway.db')}?mode=rwc`,
      ]) {
        expect(() =>
          resolveManagedLocalWorkerGatewayConfig({
            enabled: true,
            entryPath: process.execPath,
            dbPath: fileUri,
          }),
        ).toThrow(
          /dbPath (target is not a regular file|parent is not a directory)/,
        );
      }
      const danglingLink = path.join(root, 'dangling.db');
      await symlink(path.join(root, 'missing-dir', 'x.db'), danglingLink);
      expect(() =>
        resolveManagedLocalWorkerGatewayConfig({
          enabled: true,
          entryPath: process.execPath,
          dbPath: danglingLink,
        }),
      ).toThrow(/dbPath target is not a regular file/);
      const danglingDirLink = path.join(root, 'dangling-dir');
      await symlink(path.join(root, 'missing-dir'), danglingDirLink);
      expect(() =>
        resolveManagedLocalWorkerGatewayConfig({
          enabled: true,
          entryPath: process.execPath,
          dbPath: path.join(danglingDirLink, 'worker-gateway.db'),
        }),
      ).toThrow(/dbPath parent is not a directory/);
      const validFileUri = `file:${path.join(root, 'ok.db')}?mode=rwc`;
      const fileUriConfig = resolveManagedLocalWorkerGatewayConfig({
        enabled: true,
        entryPath: process.execPath,
        dbPath: validFileUri,
      });
      expect(fileUriConfig.mode).toBe('spawn');
      if (fileUriConfig.mode !== 'spawn') {
        throw new Error('Expected spawn config');
      }
      expect(fileUriConfig.dbPath).toBe(validFileUri);
      for (const invalidFileUri of [
        'file://remote.example.test/tmp/worker.db',
        `file://LOCALHOST${path.join(root, 'upper.db')}?mode=rwc`,
        'file:%E0%A4%A',
        'file:worker.db?mode=memory&mode%00x=rw',
        'file:worker.db?mode=memory&note=x%00y',
        'file:worker.db?mode=ro&mode=rw',
        'file:worker.db?mode=rw&mode=rwc',
        'file:worker.db?mode=memory&mode=ro&mode=rw',
        'file:worker.db?mode=rwc&mode=rw&mode=rwc',
        'file:worker.db?mode=rw&cache=bogus',
        'file:worker.db?mode=rw&cache=Shared',
        'file:worker.db?mode=rw&vfs=bogus',
        'file:worker.db?mode=memory&vfs=unix&vfs=bogus',
        'file://localhost?mode=memory',
        'file://?mode=memory',
      ]) {
        expect(() =>
          resolveManagedLocalWorkerGatewayConfig({
            enabled: true,
            entryPath: process.execPath,
            dbPath: invalidFileUri,
          }),
        ).toThrow(/Invalid worker gateway dbPath file URI/);
      }
      await writeFile(path.join(root, 'immutable-existing.db'), '');
      for (const immutableUri of [
        `file:${path.join(root, 'immutable-existing.db')}?mode=rwc&immutable=1`,
        `file:${path.join(root, 'immutable.db')}?mode=rwc&immutable=true`,
        `file:${path.join(root, 'immutable.db')}?mode=rwc&immutable=ON`,
        `file:${path.join(root, 'immutable.db')}?mode=rwc&immutable=2`,
        `file:${path.join(root, 'immutable.db')}?mode=rwc&immutable=1&immutable=0`,
        `file:${path.join(root, 'immutable.db')}?mode=rwc&%69mmutable=1`,
        `file:${path.join(root, 'immutable.db')}?immutable=1&mode=memory&mode=rwc`,
      ]) {
        expect(() =>
          resolveManagedLocalWorkerGatewayConfig({
            enabled: true,
            entryPath: process.execPath,
            dbPath: immutableUri,
          }),
        ).toThrow(/cannot use immutable SQLite option/);
      }
      for (const memoryUri of [
        `file:${directoryTarget}?mode=memory`,
        `file:${directoryTarget}?mode=memory&immutable=1`,
        `file:${directoryTarget}?immutable=1&mode=rwc&mode=memory`,
        `file:${directoryTarget}?immutable=0&immutable=1&mode=memory`,
        'file::memory:?immutable=1',
        'file:?immutable=1&mode=memory',
        `file:${directoryTarget}?mo%64e=%6Demory#ignored`,
        `file:${directoryTarget}?mode=rwc&mode=memory`,
        `file:${directoryTarget}?mode=ro&mode=memory`,
        `file:${directoryTarget}?mode=rw&mode=memory`,
        `file:${directoryTarget}?mode=memory&cache=shared&vfs=memdb`,
        'file::memory:?mode=rw',
        'file:?mode=memory',
        'file:?mo%64e=memory&%63ache=shared',
        'file://localhost/?mode=memory',
      ]) {
        const memoryUriConfig = resolveManagedLocalWorkerGatewayConfig({
          enabled: true,
          entryPath: process.execPath,
          dbPath: memoryUri,
        });
        expect(memoryUriConfig.mode).toBe('spawn');
        if (memoryUriConfig.mode !== 'spawn') {
          throw new Error('Expected spawn config');
        }
        expect(memoryUriConfig.dbPath).toBe(memoryUri);
      }
      expect(() =>
        resolveManagedLocalWorkerGatewayConfig({
          enabled: true,
          entryPath: process.execPath,
          dbPath: `file:${path.join(root, 'missing-dir', 'new.db')}?mode=rwc`,
        }),
      ).toThrow(/dbPath parent is not a directory/);
      expect(() =>
        resolveManagedLocalWorkerGatewayConfig({
          enabled: true,
          entryPath: process.execPath,
          dbPath: `file:${path.join(root, 'not-created.db')}?mode=rw`,
        }),
      ).toThrow(/dbPath target is not a regular file/);
      const existingRwUri = `file:${path.join(root, 'existing-rw.db')}?mode=rw`;
      await writeFile(path.join(root, 'existing-rw.db'), '');
      const existingRwConfig = resolveManagedLocalWorkerGatewayConfig({
        enabled: true,
        entryPath: process.execPath,
        dbPath: existingRwUri,
      });
      expect(existingRwConfig.mode).toBe('spawn');
      if (existingRwConfig.mode !== 'spawn') {
        throw new Error('Expected spawn config');
      }
      expect(existingRwConfig.dbPath).toBe(existingRwUri);
      const writableImmutableFalse = resolveManagedLocalWorkerGatewayConfig({
        enabled: true,
        entryPath: process.execPath,
        dbPath: `file:${path.join(root, 'existing-rw.db')}?mode=rw&immutable=0`,
      });
      expect(writableImmutableFalse.mode).toBe('spawn');
      for (const immutableValue of ['0', 'false', 'no', 'off', 'bogus']) {
        expect(
          resolveManagedLocalWorkerGatewayConfig({
            enabled: true,
            entryPath: process.execPath,
            dbPath: `file:${path.join(root, 'existing-rw.db')}?mode=rw&immutable=${immutableValue}`,
          }).mode,
        ).toBe('spawn');
      }
      expect(
        resolveManagedLocalWorkerGatewayConfig({
          enabled: true,
          entryPath: process.execPath,
          dbPath: `file:${path.join(root, 'existing-rw.db')}?mode=rw&immutable=0&immutable=1`,
        }).mode,
      ).toBe('spawn');
      if (process.platform !== 'win32' && process.getuid?.() !== 0) {
        const readOnlyDb = path.join(root, 'readonly.db');
        await writeFile(readOnlyDb, '');
        await chmod(readOnlyDb, 0o444);
        expect(() =>
          resolveManagedLocalWorkerGatewayConfig({
            enabled: true,
            entryPath: process.execPath,
            dbPath: readOnlyDb,
          }),
        ).toThrow(/dbPath target must be readable and writable/);
        expect(() =>
          resolveManagedLocalWorkerGatewayConfig({
            enabled: true,
            entryPath: process.execPath,
            dbPath: `file:${readOnlyDb}?mode=rw`,
          }),
        ).toThrow(/dbPath target must be readable and writable/);
        const readOnlyDir = path.join(root, 'readonly-dir');
        await mkdir(readOnlyDir);
        const readOnlyDirDb = path.join(readOnlyDir, 'db.sqlite');
        await writeFile(readOnlyDirDb, '');
        await chmod(readOnlyDir, 0o555);
        try {
          expect(() =>
            resolveManagedLocalWorkerGatewayConfig({
              enabled: true,
              entryPath: process.execPath,
              dbPath: readOnlyDirDb,
            }),
          ).toThrow(/dbPath parent is not writable/);
          for (const dbPath of [
            `file:${path.join(readOnlyDir, 'new.sqlite')}?mode=rwc`,
            path.join(readOnlyDir, 'new.sqlite'),
          ]) {
            expect(() =>
              resolveManagedLocalWorkerGatewayConfig({
                enabled: true,
                entryPath: process.execPath,
                dbPath,
              }),
            ).toThrow(/dbPath parent is not writable/);
          }
        } finally {
          await chmod(readOnlyDir, 0o755);
        }
        const writeOnlyDb = path.join(root, 'writeonly.db');
        await writeFile(writeOnlyDb, '');
        await chmod(writeOnlyDb, 0o200);
        for (const dbPath of [writeOnlyDb, `file:${writeOnlyDb}?mode=rw`]) {
          expect(() =>
            resolveManagedLocalWorkerGatewayConfig({
              enabled: true,
              entryPath: process.execPath,
              dbPath,
            }),
          ).toThrow(/dbPath target must be readable and writable/);
        }
        const actualDir = path.join(root, 'alias-actual');
        await mkdir(actualDir);
        const actualDb = path.join(actualDir, 'gateway.db');
        await writeFile(actualDb, '');
        await chmod(actualDb, 0o600);
        const aliasDb = path.join(root, 'alias.db');
        await symlink(actualDb, aliasDb);
        await chmod(actualDir, 0o555);
        try {
          for (const dbPath of [aliasDb, `file:${aliasDb}?mode=rw`]) {
            expect(() =>
              resolveManagedLocalWorkerGatewayConfig({
                enabled: true,
                entryPath: process.execPath,
                dbPath,
              }),
            ).toThrow(/dbPath parent is not writable/);
          }
        } finally {
          await chmod(actualDir, 0o755);
        }
      }
      for (const invalidModeUri of [
        `file:${path.join(root, 'upper.db')}?mode=MEMORY`,
        `file:${path.join(root, 'duplicate.db')}?mode=invalid&mode=memory`,
        `file:${path.join(root, 'unknown-mode.db')}?mode=readwrite`,
      ]) {
        expect(() =>
          resolveManagedLocalWorkerGatewayConfig({
            enabled: true,
            entryPath: process.execPath,
            dbPath: invalidModeUri,
          }),
        ).toThrow(/Invalid worker gateway dbPath file URI/);
      }
      expect(() =>
        resolveManagedLocalWorkerGatewayConfig({
          enabled: true,
          entryPath: process.execPath,
          dbPath: `file:${path.join(root, 'missing-dir', 'db')}?MODE=memory`,
        }),
      ).toThrow(/dbPath parent is not a directory/);
      expect(() =>
        resolveManagedLocalWorkerGatewayConfig({
          enabled: true,
          entryPath: process.execPath,
          dbPath: `file:${directoryTarget}?mode=memory&mode=rw`,
        }),
      ).toThrow(/dbPath target is not a regular file/);
      for (const readOnlyUri of [
        `file:${path.join(root, 'existing-rw.db')}?mode=ro`,
        `file:${path.join(root, 'existing-rw.db')}?mode=ro#snapshot`,
        `file:${path.join(root, 'existing-rw.db')}?mode=ro&mode=ro`,
        'file::memory:?mode=ro',
      ]) {
        expect(() =>
          resolveManagedLocalWorkerGatewayConfig({
            enabled: true,
            entryPath: process.execPath,
            dbPath: readOnlyUri,
          }),
        ).toThrow(/cannot use read-only SQLite mode=ro/);
      }
      for (const acceptedUri of [
        `file:${path.join(root, 'fragment.db')}?mode=rwc#label`,
        `file:${directoryTarget}?m%6fde=memory`,
        `file:${directoryTarget}?mode=memory#label`,
      ]) {
        const acceptedConfig = resolveManagedLocalWorkerGatewayConfig({
          enabled: true,
          entryPath: process.execPath,
          dbPath: acceptedUri,
        });
        expect(acceptedConfig.mode).toBe('spawn');
        if (acceptedConfig.mode !== 'spawn') {
          throw new Error('Expected spawn config');
        }
        expect(acceptedConfig.dbPath).toBe(acceptedUri);
      }
      const memoryConfig = resolveManagedLocalWorkerGatewayConfig({
        enabled: true,
        entryPath: process.execPath,
        dbPath: ':memory:',
      });
      expect(memoryConfig.mode).toBe('spawn');
      if (memoryConfig.mode !== 'spawn') {
        throw new Error('Expected spawn config');
      }
      expect(memoryConfig.dbPath).toBe(':memory:');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('bounds external readiness probing by the total ready timeout budget', async () => {
    const started = Date.now();
    const fetchImpl: typeof fetch = (_input, init) =>
      new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal;
        const abort = () => reject(new Error('probe aborted'));
        if (signal?.aborted) abort();
        else signal?.addEventListener('abort', abort, { once: true });
      });
    const config = resolveManagedLocalWorkerGatewayConfig({
      url: 'http://127.0.0.1:9',
    });
    await expect(
      startManagedLocalWorkerGateway(config, {
        fetchImpl,
        readyTimeoutMs: 120,
        healthTimeoutMs: 2_000,
        pollIntervalMs: 10,
      }),
    ).rejects.toThrow(/did not become healthy within 120ms/);
    expect(Date.now() - started).toBeLessThan(1_200);
  });

  it('includes child stderr tail in startup timeout diagnostics', async () => {
    const config = resolveManagedLocalWorkerGatewayConfig({
      enabled: true,
      command: process.execPath,
      args: [
        '-e',
        "process.stderr.write('child startup blew up: detail-xyz\\n'); setInterval(() => {}, 1000);",
      ],
      publicPort: 18930,
      providerPort: 18931,
      proxyPort: 18932,
    });
    await expect(
      startManagedLocalWorkerGateway(config, {
        readyTimeoutMs: 1_500,
        pollIntervalMs: 20,
        stopGraceMs: 200,
      }),
    ).rejects.toThrow(/child startup blew up: detail-xyz/);
  });
});
