/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { hasSessionAccess, resolveAccessScope } from './session-access.js';

it('does not reuse grants across sessions, workspace generations or directory boundaries', () => {
  const scope = { target: '/b/a', root: '/b', generation: 'first' };
  const grants = new Map([
    ['/b', 'first'],
    ['/docs', undefined],
  ]);
  expect(hasSessionAccess(grants, scope)).toBe(true);
  expect(hasSessionAccess(new Map(), scope)).toBe(false);
  expect(hasSessionAccess(grants, { ...scope, generation: 'next' })).toBe(
    false,
  );
  expect(hasSessionAccess(grants, { target: '/docs/a', root: '/docs/a' })).toBe(
    true,
  );
  expect(hasSessionAccess(grants, { target: '/docs2', root: '/docs2' })).toBe(
    false,
  );
  expect(
    hasSessionAccess(grants, {
      target: '/docs/b',
      root: '/docs/b',
      generation: 'new',
    }),
  ).toBe(false);
});

it('uses the directory itself and allows writes into new descendants', async () => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'session-grant-')));
  try {
    const client = { extMethod: vi.fn().mockResolvedValue({ root }) };
    expect(await resolveAccessScope(client, 's', root, false)).toMatchObject({
      root,
    });
    expect(client.extMethod).toHaveBeenCalledWith(expect.any(String), {
      callerSessionId: 's',
      directory: root,
    });
    const directory = path.join(root, 'new', 'sub');
    const target = path.join(directory, 'file.md');
    client.extMethod.mockResolvedValue({ root: directory });
    const scope = await resolveAccessScope(client, 's', target, true);
    expect(scope).toEqual({ target, root: directory });
    expect(hasSessionAccess(new Map([[root, undefined]]), scope!)).toBe(true);
    client.extMethod.mockResolvedValue({ root: directory, generation: 'gone' });
    expect(await resolveAccessScope(client, 's', target, true)).toBeUndefined();
    client.extMethod.mockResolvedValue({ root: directory });
    mkdirSync(path.dirname(directory));
    writeFileSync(directory, '');
    expect(await resolveAccessScope(client, 's', target, true)).toBeUndefined();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it('resolves new files through symlinks and rejects a mismatched or unavailable scope', async () => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'session-grant-')));
  try {
    const outside = path.join(root, 'outside');
    const alias = path.join(root, 'alias');
    mkdirSync(outside);
    symlinkSync(outside, alias, 'junction');
    const target = path.join(alias, 'new.md');
    const client = { extMethod: vi.fn().mockResolvedValue({ root: outside }) };
    expect(await resolveAccessScope(client, 's', target, true)).toMatchObject({
      root: outside,
    });
    expect(client.extMethod).toHaveBeenCalledWith(expect.any(String), {
      callerSessionId: 's',
      directory: outside,
    });
    expect(
      await resolveAccessScope(client, 's', target, false),
    ).toBeUndefined();
    const sibling = path.join(root, 'sibling');
    mkdirSync(sibling);
    for (const scope of [
      { root: alias, generation: 'stale' },
      { root: path.parse(root).root, generation: 'v1' },
      { root },
      { root: outside, generation: '' },
      { root: sibling, generation: 'v1' },
    ]) {
      client.extMethod.mockResolvedValue(scope);
      expect(
        await resolveAccessScope(client, 's', target, true),
      ).toBeUndefined();
    }
    client.extMethod.mockRejectedValue(new Error('unsupported'));
    expect(
      await resolveAccessScope(client, 's', outside, false),
    ).toBeUndefined();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
