/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runBackup, setupBackup } from '../test-utils/backup-fixture.js';

const hooks = vi.hoisted(() => ({
  beforeOpen: null as null | ((file: string) => Promise<void>),
}));

vi.mock('@qwen-code/serve/no-follow-open.js', async (original) => {
  const actual =
    await original<typeof import('@qwen-code/serve/no-follow-open.js')>();
  return {
    ...actual,
    openNoFollowRegularFileForRead: async (file: string) => {
      if (hooks.beforeOpen) await hooks.beforeOpen(file);
      return actual.openNoFollowRegularFileForRead(file);
    },
  };
});

let root: string;
let key: string;

beforeEach(async () => {
  ({ root, key } = await setupBackup());
  hooks.beforeOpen = null;
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe.skipIf(!process.geteuid)(
  'OSS private file ancestor and identity checks',
  () => {
    const uri = 'oss://demo-bucket/test/daily';

    async function ossFiles() {
      const dir = path.join(root, 'private');
      await fs.mkdir(dir, { mode: 0o700 });
      const subKey = path.join(dir, 'key');
      const credentialsFile = path.join(dir, 'sts');
      await fs.copyFile(key, subKey);
      await fs.chmod(subKey, 0o600);
      await fs.writeFile(
        credentialsFile,
        JSON.stringify({
          accessKeyId: 'synthetic-id',
          accessKeySecret: 'synthetic-secret',
          securityToken: 'synthetic-token',
        }),
        { mode: 0o600 },
      );
      return { dir, subKey, credentialsFile };
    }

    const list = (subKey: string, credentialsFile: string) =>
      runBackup(
        subKey,
        'list',
        '--from',
        uri,
        '--oss-region',
        'cn-hangzhou',
        '--oss-credentials-file',
        credentialsFile,
      );

    it('rejects 0770 key or STS parents before transport and allows sticky 1777', async () => {
      const transport = vi
        .fn()
        .mockRejectedValue(new Error('reached transport'));
      vi.stubGlobal('fetch', transport);
      const { dir, subKey, credentialsFile } = await ossFiles();

      await expect(list(subKey, credentialsFile)).rejects.toThrow(
        /^Backup failed to open repository with recovery key\.$/,
      );
      expect(transport).toHaveBeenCalled();

      transport.mockClear();
      await fs.chmod(dir, 0o770);
      await expect(list(subKey, credentialsFile)).rejects.toThrow(
        /^Backup failed to validate OSS location, --oss-region and private --oss-credentials-file\.$/,
      );
      expect(transport).not.toHaveBeenCalled();

      await fs.chmod(dir, 0o700);
      const outer = path.join(dir, 'group');
      const inner = path.join(outer, 'inner');
      await fs.mkdir(inner, { recursive: true, mode: 0o700 });
      const nestedKey = path.join(inner, 'key');
      await fs.copyFile(key, nestedKey);
      await fs.chmod(nestedKey, 0o600);
      await fs.chmod(outer, 0o775);
      await expect(list(nestedKey, credentialsFile)).rejects.toThrow(
        /^Backup failed to read private 32-byte key file/,
      );
      expect(transport).not.toHaveBeenCalled();

      await fs.chmod(outer, 0o1777);
      await expect(list(nestedKey, credentialsFile)).rejects.toThrow(
        /^Backup failed to open repository with recovery key\.$/,
      );
      expect(transport).toHaveBeenCalledTimes(1);
      await fs.chmod(outer, 0o700);
    });

    it('rejects an OSS key replaced between pre-open stat and open', async () => {
      const transport = vi.fn();
      vi.stubGlobal('fetch', transport);
      const { credentialsFile } = await ossFiles();
      const moved = path.join(root, 'original-key');
      hooks.beforeOpen = async (file) => {
        if (file !== key) return;
        hooks.beforeOpen = null;
        await fs.rename(key, moved);
        await fs.writeFile(key, Buffer.alloc(32, 9), { mode: 0o600 });
      };
      await expect(list(key, credentialsFile)).rejects.toThrow(
        /^Backup failed to read private 32-byte key file/,
      );
      expect(transport).not.toHaveBeenCalled();
      expect(await fs.readFile(moved)).toHaveLength(32);
    });
  },
);
