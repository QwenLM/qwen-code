/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  addDaemonLink,
  daemonLinkUrl,
  readDaemonLinks,
  removeDaemonLink,
} from './daemon-links.js';

const SECRET = 'a'.repeat(43);

describe('daemon links', () => {
  let dir: string;
  let file: string;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'daemon-links-'));
    file = path.join(dir, 'daemon-links.json');
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('adds, lists and removes a link in a file only its owner can read', async () => {
    await addDaemonLink(file, {
      name: 'devbox',
      url: 'https://devbox.example:4170/',
      secret: `${SECRET}\n`,
    });
    expect(readDaemonLinks(file)).toEqual([
      expect.objectContaining({
        name: 'devbox',
        url: 'https://devbox.example:4170',
        secret: SECRET,
      }),
    ]);
    if (process.platform !== 'win32') {
      expect((await stat(file)).mode & 0o777).toBe(0o600);
    }
    await expect(removeDaemonLink(file, 'devbox')).resolves.toBe(true);
    await expect(removeDaemonLink(file, 'devbox')).resolves.toBe(false);
    expect(readDaemonLinks(file)).toEqual([]);
  });

  it('refuses a second link with the same name', async () => {
    const input = { name: 'devbox', url: 'https://a.example', secret: SECRET };
    await addDaemonLink(file, input);
    await expect(addDaemonLink(file, input)).rejects.toThrow('already exists');
  });

  it.each([
    ['a name rules cannot hold', { name: 'dev box' }, 'A link name'],
    ['a secret no grant printed', { secret: 'short' }, 'The secret'],
    ['credentials in the URL', { url: 'https://u:p@a.example' }, 'without'],
    ['a non-HTTP URL', { url: 'ftp://a.example' }, 'http(s)'],
    ['plain HTTP off loopback', { url: 'http://10.0.0.5:4170' }, 'HTTPS'],
  ])('refuses %s', async (_case, override, message) => {
    await expect(
      addDaemonLink(file, {
        name: 'devbox',
        url: 'https://a.example',
        secret: SECRET,
        ...override,
      }),
    ).rejects.toThrow(message);
    expect(readDaemonLinks(file)).toEqual([]);
  });

  it('allows plain HTTP to loopback, and elsewhere only when asked', async () => {
    await addDaemonLink(file, {
      name: 'tunnel',
      url: 'http://127.0.0.1:4170',
      secret: SECRET,
    });
    await addDaemonLink(file, {
      name: 'lan',
      url: 'http://10.0.0.5:4170',
      secret: SECRET,
      allowHttp: true,
    });
    const [tunnel, lan] = readDaemonLinks(file);
    expect(tunnel).not.toHaveProperty('allowHttp');
    expect(lan).toMatchObject({ allowHttp: true });
  });

  it('rechecks the URL policy on a link edited by hand', () => {
    expect(() => daemonLinkUrl({ url: 'http://10.0.0.5:4170' })).toThrow(
      'HTTPS',
    );
    expect(
      daemonLinkUrl({ url: 'http://10.0.0.5:4170', allowHttp: true }).host,
    ).toBe('10.0.0.5:4170');
  });

  it('refuses a malformed file', async () => {
    await writeFile(file, JSON.stringify({ schemaVersion: 1, links: [{}] }));
    expect(() => readDaemonLinks(file)).toThrow('not a valid');
  });
});
