/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { remoteSessionMarkdownLink } from './remote-session-link.js';

describe('remoteSessionMarkdownLink', () => {
  it('encodes the link name, session and binding', () => {
    expect(
      remoteSessionMarkdownLink({
        daemon: 'dev.box',
        sessionId: '0123456789abcdef',
        workspaceId: 'id with space',
        workspaceGeneration: 'g&1',
      }),
    ).toBe(
      '[01234567](qwen-remote-session://dev.box/0123456789abcdef?workspace=id+with+space&generation=g%261)',
    );
  });
});
