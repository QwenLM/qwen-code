/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  readDaemonDiscoveries,
  readDaemonDiscovery,
  writeDaemonDiscovery,
  type DaemonDiscoveryEntry,
} from './daemon-discovery.js';
import {
  pruneExitedDaemonOccupancy,
  readDaemonOccupancy,
  startDaemonOccupancyPublisher,
} from './daemon-occupancy.js';
import {
  getSseOccupancy,
  type StreamOccupancySnapshot,
} from './sse-occupancy.js';

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, rename: vi.fn(actual.rename) };
});

function occupancy(restEvents: number): StreamOccupancySnapshot {
  const { bySurface, byListener } = getSseOccupancy();
  return {
    total: restEvents,
    bySurface: { ...bySurface, restEvents },
    byListener: { ...byListener, primary: restEvents },
  };
}

describe('daemon occupancy snapshots', () => {
  let dir: string;
  let entry: DaemonDiscoveryEntry;
  let stop: (() => Promise<void>) | undefined;

  beforeEach(async () => {
    dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'qwen-occupancy-'));
    const record = {
      v: 1 as const,
      port: 4170,
      pid: process.pid,
      hostname: '127.0.0.1',
      url: 'http://127.0.0.1:4170',
      primaryWorkspace: dir,
      workspaces: [dir],
      auth: 'none' as const,
      startedAt: new Date().toISOString(),
    };
    entry = { record, path: writeDaemonDiscovery(record, dir) };
  });

  afterEach(async () => {
    await stop?.();
    stop = undefined;
    vi.useRealTimers();
    vi.mocked(fsp.rename).mockClear();
    await fsp.rm(dir, { recursive: true, force: true });
  });

  it('reads only complete, versioned samples from the matching daemon', async () => {
    expect(readDaemonOccupancy(entry)).toBeUndefined();
    stop = startDaemonOccupancyPublisher(entry, () => occupancy(2), vi.fn());
    await vi.waitFor(() => {
      expect(readDaemonOccupancy(entry)).toEqual({
        ...occupancy(2),
        asOf: expect.any(String),
        stale: false,
      });
    });
    expect(readDaemonDiscoveries(dir)).toEqual({
      entries: [entry],
      invalid: [],
    });
    expect(
      readDaemonOccupancy({
        ...entry,
        record: {
          ...entry.record,
          startedAt: new Date(
            Date.parse(entry.record.startedAt) + 1,
          ).toISOString(),
        },
      }),
    ).toBeUndefined();

    const name = (await fsp.readdir(dir)).find((file) =>
      file.startsWith('occupancy-'),
    );
    expect(name).toBeDefined();
    const file = path.join(dir, name!);
    if (process.platform !== 'win32') {
      expect((await fsp.stat(file)).mode & 0o777).toBe(0o600);
    }
    const sample = JSON.parse(await fsp.readFile(file, 'utf8'));
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    try {
      for (const [age, stale] of [
        [-60_000, true],
        [14_999, false],
        [15_000, true],
      ] as const) {
        await fsp.writeFile(
          file,
          JSON.stringify({
            ...sample,
            asOf: new Date(now - age).toISOString(),
          }),
        );
        expect(readDaemonOccupancy(entry)?.stale, `sample age ${age}`).toBe(
          stale,
        );
      }
    } finally {
      clock.mockRestore();
    }
    await fsp.writeFile(file, JSON.stringify({ ...sample, v: 2 }));
    expect(readDaemonOccupancy(entry)).toBeUndefined();
    await fsp.writeFile(file, JSON.stringify({ ...sample, total: 3 }));
    expect(readDaemonOccupancy(entry)).toBeUndefined();
    for (const invalid of [
      { bySurface: { restEvents: -1, other: 3 } },
      { bySurface: { restEvents: 0.5, other: 1.5 } },
      { total: 0, bySurface: {}, byListener: { primary: 0 } },
      { asOf: 'invalid date' },
    ]) {
      await fsp.writeFile(file, JSON.stringify({ ...sample, ...invalid }));
      expect(
        readDaemonOccupancy(entry),
        JSON.stringify(invalid),
      ).toBeUndefined();
    }
    await fsp.writeFile(file, '{"v":1,');
    expect(readDaemonOccupancy(entry)).toBeUndefined();
    await stop();
    expect(await fsp.readdir(dir)).toEqual([path.basename(entry.path)]);
  });

  it('ignores directories and symlinks at the sample path', async () => {
    stop = startDaemonOccupancyPublisher(entry, () => occupancy(2), vi.fn());
    await vi.waitFor(() => expect(readDaemonOccupancy(entry)?.total).toBe(2));
    const name = (await fsp.readdir(dir)).find(
      (file) => file.startsWith('occupancy-') && file.endsWith('.json'),
    )!;
    const file = path.join(dir, name);
    const copy = path.join(dir, 'sample-copy.json');
    // Stop the publisher before substituting a non-regular file.
    await fsp.copyFile(file, copy);
    await stop();
    stop = undefined;
    if (process.platform !== 'win32') {
      await fsp.symlink(copy, file);
      expect(readDaemonOccupancy(entry)).toBeUndefined();
      await fsp.unlink(file);
    }
    await fsp.mkdir(file);
    expect(readDaemonOccupancy(entry)).toBeUndefined();
  });

  it('binds samples to the service start across an in-place update', async () => {
    const processStartedAt = Date.parse(entry.record.startedAt);
    const previous = {
      ...entry,
      record: {
        ...entry.record,
        serviceStartedAt: new Date(processStartedAt + 1_000).toISOString(),
      },
    };
    stop = startDaemonOccupancyPublisher(previous, () => occupancy(1), vi.fn());
    await vi.waitFor(() =>
      expect(readDaemonOccupancy(previous)?.total).toBe(1),
    );

    const updated = {
      ...previous,
      record: {
        ...previous.record,
        serviceStartedAt: new Date(processStartedAt + 2_000).toISOString(),
      },
    };
    expect(readDaemonOccupancy(updated)).toBeUndefined();
    expect(readDaemonOccupancy(entry)).toBeUndefined();
  });

  it("never reads another namespace's sample for the same port, PID and start time", async () => {
    const local = {
      ...entry,
      record: { ...entry.record, pidNamespace: 'pid:[1]' },
    };
    stop = startDaemonOccupancyPublisher(local, () => occupancy(1), vi.fn());
    await vi.waitFor(() => expect(readDaemonOccupancy(local)?.total).toBe(1));

    const foreign = {
      ...local,
      record: { ...local.record, pidNamespace: 'pid:[2]' },
    };
    expect(readDaemonOccupancy(foreign)).toBeUndefined();
  });

  it('reclaims only the previous local and exited daemon sample on port reuse', async () => {
    const previousRecord = { ...entry.record, pidNamespace: 'pid:[1]' };
    const previous = {
      record: previousRecord,
      path: writeDaemonDiscovery(previousRecord, dir),
    };
    stop = startDaemonOccupancyPublisher(previous, () => occupancy(1), vi.fn());
    await vi.waitFor(() =>
      expect(readDaemonOccupancy(previous)?.total).toBe(1),
    );

    const oldSnapshot = (await fsp.readdir(dir)).find((name) =>
      name.startsWith('occupancy-'),
    )!;
    const oldTemporary = `${oldSnapshot}.12345678-1234-4234-8234-123456789abc.tmp`;
    const otherSnapshot =
      'occupancy-4170-00000000000000000000000000000001.json';
    const otherTemporary = `${otherSnapshot}.12345678-1234-4234-8234-123456789abc.tmp`;
    await Promise.all(
      [oldTemporary, otherSnapshot, otherTemporary].map((name) =>
        fsp.writeFile(path.join(dir, name), 'fixture'),
      ),
    );
    const replaced = readDaemonDiscovery(previousRecord.port, dir);
    expect(replaced).toEqual(previous);
    const replacement = {
      ...previousRecord,
      startedAt: new Date(
        Date.parse(previousRecord.startedAt) + 1,
      ).toISOString(),
    };
    writeDaemonDiscovery(replacement, dir);

    const kill = vi.spyOn(process, 'kill').mockReturnValue(true);
    try {
      pruneExitedDaemonOccupancy(replaced!, 'pid:[2]');
      expect(kill).not.toHaveBeenCalled();
      pruneExitedDaemonOccupancy(replaced!, 'pid:[1]');
      expect(kill).toHaveBeenCalledWith(previousRecord.pid, 0);
      expect(readDaemonOccupancy(previous)?.total).toBe(1);

      kill.mockImplementationOnce(() => {
        throw Object.assign(new Error('permission denied'), { code: 'EPERM' });
      });
      pruneExitedDaemonOccupancy(replaced!, 'pid:[1]');
      expect(readDaemonOccupancy(previous)?.total).toBe(1);
      await expect(
        fsp.stat(path.join(dir, oldTemporary)),
      ).resolves.toBeDefined();

      kill.mockImplementationOnce(() => {
        throw Object.assign(new Error('process no longer exists'), {
          code: 'ESRCH',
        });
      });
      pruneExitedDaemonOccupancy(replaced!, 'pid:[1]');
      expect(readDaemonOccupancy(previous)).toBeUndefined();
      expect((await fsp.readdir(dir)).sort()).toEqual(
        [path.basename(previous.path), otherSnapshot, otherTemporary].sort(),
      );
      expect(readDaemonDiscovery(replacement.port, dir)?.record).toEqual(
        replacement,
      );
    } finally {
      kill.mockRestore();
    }
  });

  it('keeps the sample when Linux PID namespaces cannot be identified', async () => {
    stop = startDaemonOccupancyPublisher(entry, () => occupancy(1), vi.fn());
    await vi.waitFor(() => expect(readDaemonOccupancy(entry)?.total).toBe(1));
    const platform = process.platform;
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => {
      throw Object.assign(new Error('process not found'), { code: 'ESRCH' });
    });
    try {
      Object.defineProperty(process, 'platform', { value: 'linux' });
      pruneExitedDaemonOccupancy(entry, undefined);
      expect(kill).not.toHaveBeenCalled();
      expect(readDaemonOccupancy(entry)?.total).toBe(1);
    } finally {
      Object.defineProperty(process, 'platform', { value: platform });
      kill.mockRestore();
    }
  });

  it.each(['EPERM', 'EACCES'])(
    'retries %s and publishes a fresh sample in the same tick',
    async (code) => {
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
      const getOccupancy = vi.fn(() => occupancy(1));
      const onWriteError = vi.fn();
      stop = startDaemonOccupancyPublisher(entry, getOccupancy, onWriteError);
      await vi.waitFor(() => expect(readDaemonOccupancy(entry)?.total).toBe(1));
      getOccupancy.mockReturnValue(occupancy(3));
      vi.mocked(fsp.rename)
        .mockClear()
        .mockRejectedValueOnce(
          Object.assign(new Error('temporary rename failure'), { code }),
        );

      await vi.advanceTimersByTimeAsync(5_000);
      await vi.waitFor(() => expect(readDaemonOccupancy(entry)?.total).toBe(3));
      expect(fsp.rename).toHaveBeenCalledTimes(2);
      expect(getOccupancy).toHaveBeenCalledTimes(2);
      expect(onWriteError).not.toHaveBeenCalled();
    },
  );

  it('reports consecutive refresh failures once and reports again after recovery', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const getOccupancy = vi.fn(() => occupancy(1));
    const onWriteError = vi.fn(() => {
      throw new Error('diagnostic sink unavailable');
    });
    stop = startDaemonOccupancyPublisher(entry, getOccupancy, onWriteError);
    await vi.waitFor(() => {
      expect(readDaemonOccupancy(entry)?.total).toBe(1);
    });
    getOccupancy.mockReturnValue(occupancy(3));
    const rename = vi.mocked(fsp.rename);
    const error = new Error('rename failed');
    rename
      .mockClear()
      .mockRejectedValueOnce(error)
      .mockRejectedValueOnce(error);

    await vi.advanceTimersByTimeAsync(5_000);
    await vi.waitFor(() => {
      expect(onWriteError).toHaveBeenCalledOnce();
    });
    expect(readDaemonOccupancy(entry)?.total).toBe(1);
    expect((await fsp.readdir(dir)).some((file) => file.endsWith('.tmp'))).toBe(
      false,
    );

    await vi.advanceTimersByTimeAsync(5_000);
    await vi.waitFor(async () => {
      expect(rename).toHaveBeenCalledTimes(2);
      expect(
        (await fsp.readdir(dir)).some((file) => file.endsWith('.tmp')),
      ).toBe(false);
    });
    expect(onWriteError).toHaveBeenCalledOnce();
    expect(readDaemonOccupancy(entry)?.total).toBe(1);

    await vi.advanceTimersByTimeAsync(5_000);
    await vi.waitFor(() => {
      expect(readDaemonOccupancy(entry)?.total).toBe(3);
    });
    expect(onWriteError).toHaveBeenCalledOnce();

    rename.mockRejectedValueOnce(error);
    await vi.advanceTimersByTimeAsync(5_000);
    await vi.waitFor(() => expect(onWriteError).toHaveBeenCalledTimes(2));
    expect(readDaemonOccupancy(entry)?.total).toBe(3);
  });

  it('joins a pending write during shutdown without queuing more samples', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const actual =
      await vi.importActual<typeof import('node:fs/promises')>(
        'node:fs/promises',
      );
    let allowRename!: () => void;
    const readyToRename = new Promise<void>((resolve) => {
      allowRename = resolve;
    });
    vi.mocked(fsp.rename).mockImplementationOnce(async (from, to) => {
      await readyToRename;
      await actual.rename(from, to);
    });
    const getOccupancy = vi.fn(() => occupancy(1));
    stop = startDaemonOccupancyPublisher(entry, getOccupancy, vi.fn());
    try {
      await vi.waitFor(() => {
        expect(fsp.rename).toHaveBeenCalledOnce();
      });
      await vi.advanceTimersByTimeAsync(10_000);
      expect(getOccupancy).toHaveBeenCalledOnce();
      let stopped = false;
      const closing = stop().then(() => {
        stopped = true;
      });
      await new Promise(setImmediate);
      expect(stopped).toBe(false);
      allowRename();
      await closing;
      expect(await fsp.readdir(dir)).toEqual([path.basename(entry.path)]);
    } finally {
      allowRename();
    }
  });
});
