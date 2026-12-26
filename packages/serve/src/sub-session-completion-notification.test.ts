/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  buildSentCompletionNotification,
  linkedCompletionNotification,
} from './sub-session-completion-notification.js';

describe('linkedCompletionNotification title handling', () => {
  const binding = { workspaceId: 'ws-b', workspaceGeneration: 'gen-1' };

  it('uses sanitized remote label for non-person completions', () => {
    const notification = linkedCompletionNotification(
      'devbox',
      binding,
      '12345678-aaaa',
      'local fallback prompt',
      {
        status: 'completed',
        label: '\x1b[31mRemote "Title" & <b>x</b>\u202e',
      },
      'ok',
    );
    expect(notification).toMatchObject({
      label: 'Remote "Title" & <b>x</b>',
      displayText:
        'Sub-session [Remote "Title" \\& \\<b\\>x\\</b\\> (12345678)](qwen-remote-session://devbox/12345678-aaaa?workspace=ws-b&generation=gen-1) on daemon "devbox": completed.',
    });
    expect(notification.modelText).toContain(
      '<summary>Sub-session &quot;Remote &quot;Title&quot; &amp; &lt;b&gt;x&lt;/b&gt;&quot; completed.</summary>',
    );
    expect(notification.modelText).toContain('&lt;b&gt;');
  });

  it('ignores remote label for person /send messages and keeps the local label', () => {
    const notification = linkedCompletionNotification(
      'devbox',
      binding,
      '12345678-aaaa',
      'local label',
      { status: 'completed', label: 'ws-b · remote title' },
      'ok',
      '12345678-aaaa',
      'please check',
    );
    expect(notification.label).toBe('local label');
    expect(notification.modelText).toContain('<message>please check</message>');
  });

  it('falls back to local label when remote label is blank or remote is missing', () => {
    const blank = linkedCompletionNotification(
      'devbox',
      binding,
      '12345678-aaaa',
      'local label',
      { status: 'completed', label: '   \u202e ' },
      'ok',
    );
    expect(blank.label).toBe('local label');

    const lost = linkedCompletionNotification(
      'devbox',
      binding,
      '12345678-aaaa',
      'local label',
      undefined,
      'timed out',
    );
    expect(lost.label).toBe('local label');
    expect(lost.status).toBe('failed');
    expect(lost.displayText).toContain('lost contact.');
  });

  it('strips markdown delimiters in abnormal stopReason for displayText only', () => {
    const n = buildSentCompletionNotification(
      'sub-1',
      'worker',
      'partial result',
      'stop [link](https://evil.com) `x` *bad* _under_',
    );
    expect(n.status).toBe('failed');
    expect(n.displayText).toBe(
      'Sub-session [worker (sub-1)](qwen-session://sub-1) failed (stop link (https://evil.com) x bad under).',
    );
    expect(n.displayText).not.toContain('\\');
    expect(n.modelText).toContain('<status>failed</status>');
  });
});
