/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { OverlayDirectoryPin } from './overlay-directory-pin.js';

const fs = vi.hoisted(() => ({
  open: vi.fn(),
  readlink: vi.fn(),
  readFile: vi.fn(),
  statfs: vi.fn(),
}));

vi.mock('node:fs/promises', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:fs/promises')>()),
  ...fs,
}));

const directory = '/conversations';
const original = { device: 7, inode: 42 };
const identity = 'mnt_id:\t17\nino:\t9007199254740993\n';

function handle(fd: number, ino: bigint) {
  const stats = {
    isDirectory: () => true,
    uid: BigInt(process.getuid!()),
    mode: 0o700n,
    dev: 7n,
    ino,
  };
  return {
    fd,
    stats,
    stat: async () => stats,
    close: vi.fn(async () => undefined),
  };
}

describe.runIf(process.platform === 'linux')('OverlayDirectoryPin', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    fs.statfs.mockResolvedValue({ type: 0x794c7630 });
    fs.readlink.mockResolvedValue(directory);
    fs.readFile.mockResolvedValue(identity);
  });

  async function fixture() {
    const held = handle(10, 42n);
    const fresh = handle(11, 43n);
    fs.open.mockResolvedValueOnce(held).mockResolvedValueOnce(fresh);
    const pin = await OverlayDirectoryPin.capture(directory, original);
    if (!pin) throw Error('Expected a trusted pin');
    return { held, fresh, pin };
  }

  it('requires agreement on both handles and keeps the original binding until close', async () => {
    const { held, fresh, pin } = await fixture();
    expect(await pin.changedInode()).toBeUndefined();
    expect(fs.open).toHaveBeenCalledTimes(1);
    held.stats.ino = 43n;
    expect(await pin.changedInode()).toBe(43);
    expect(fresh.close).toHaveBeenCalledOnce();
    expect(held.close).not.toHaveBeenCalled();
    pin.close();
    expect(held.close).toHaveBeenCalledOnce();
  });

  it.each([
    ['different mount', identity.replace('17', '18')],
    ['different kernel inode', identity.replace('993', '992')],
    ['no inode', 'mnt_id:\t17\n'],
  ])(
    'rejects %s even if both handles report the same changed inode',
    async (_, info) => {
      const { held, fresh, pin } = await fixture();
      held.stats.ino = 43n;
      fs.readFile.mockResolvedValueOnce(identity).mockResolvedValueOnce(info);
      expect(await pin.changedInode()).toBeUndefined();
      expect(fresh.close).toHaveBeenCalledOnce();
      pin.close();
    },
  );

  it.each([
    'moved',
    'wrong mode',
    'different inode',
    'wrong device',
    'lost proc',
  ])('rejects %s', async (reason) => {
    const { held, fresh, pin } = await fixture();
    held.stats.ino = 43n;
    if (reason === 'moved') fs.readlink.mockResolvedValue('/old');
    if (reason === 'wrong mode') fresh.stats.mode = 0o755n;
    if (reason === 'different inode') fresh.stats.ino = 44n;
    if (reason === 'wrong device') fresh.stats.dev = 8n;
    if (reason === 'lost proc')
      fs.readFile.mockRejectedValue(new Error('unavailable'));
    expect(await pin.changedInode()).toBeUndefined();
    expect(fresh.close).toHaveBeenCalledOnce();
    pin.close();
  });

  it('never captures unverified or non-overlay directories', async () => {
    expect(
      await OverlayDirectoryPin.capture(directory, { ...original, inode: 0 }),
    ).toBeUndefined();
    fs.statfs.mockResolvedValue({ type: 0xef53 });
    expect(
      await OverlayDirectoryPin.capture(directory, original),
    ).toBeUndefined();
    expect(fs.open).not.toHaveBeenCalled();
  });

  it('closes a descriptor that did not match the original trusted directory', async () => {
    const raced = handle(10, 43n);
    fs.open.mockResolvedValueOnce(raced);
    expect(
      await OverlayDirectoryPin.capture(directory, original),
    ).toBeUndefined();
    expect(raced.close).toHaveBeenCalledOnce();
  });
});
