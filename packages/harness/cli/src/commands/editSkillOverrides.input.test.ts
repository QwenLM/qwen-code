/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import {
  createEditSkillOverridesCommand,
  readSkillOverrideEdit,
} from './editSkillOverrides.js';
describe('edit-skill-overrides stdin contract', () => {
  it('reads one object and preserves optional handles', async () => {
    const edit = {
      name: 'review',
      state: 'off',
      handles: {
        unqualified_name: 'review',
        aliases: [],
        bare_name_reserved: false,
      },
    };
    expect(
      await readSkillOverrideEdit(Readable.from([JSON.stringify(edit)])),
    ).toEqual(edit);
  });
  it('rejects a TTY before consuming any input', async () => {
    await expect(
      readSkillOverrideEdit(
        Object.assign(Readable.from(['{}']), { isTTY: true }),
      ),
    ).rejects.toThrow('non-TTY');
  });
  it('limits UTF-8 bytes, not characters, across chunks', async () => {
    await expect(
      readSkillOverrideEdit(
        Readable.from(['{"name":"', '审'.repeat(1400), '","state":"off"}']),
      ),
    ).rejects.toThrow('4096');
  });
  it.each(['{} {}', '[]', '{"name":"review","state":"off","scope":"user"}'])(
    'rejects malformed edits %s',
    async (raw) => {
      await expect(
        readSkillOverrideEdit(Readable.from([raw])),
      ).rejects.toThrow();
    },
  );
  it('requires --json and rejects extra positional arguments', async () => {
    const command = () =>
      createEditSkillOverridesCommand()
        .exitOverride()
        .configureOutput({ writeErr: () => undefined });
    await expect(command().parseAsync([], { from: 'user' })).rejects.toThrow(
      '--json',
    );
    await expect(
      command().parseAsync(['--json', 'extra'], { from: 'user' }),
    ).rejects.toThrow('too many arguments');
  });
});
