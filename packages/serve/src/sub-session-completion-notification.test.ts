/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  buildSentCompletionNotification,
  buildSentCompletionPair,
  linkedCompletionNotification,
  subSessionName,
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

  it('ignores remote label for person /send messages and uses short id for label and link', () => {
    const notification = linkedCompletionNotification(
      'devbox',
      binding,
      '12345678-aaaa',
      'please review SECRET_TOKEN_xyz',
      { status: 'completed', label: 'ws-b · remote title' },
      'ok',
      '12345678-aaaa',
      'please review SECRET_TOKEN_xyz in the diff',
    );
    expect(notification.label).toBe('12345678');
    expect(notification).toHaveProperty('label');
    expect(notification.displayText).toBe(
      'Sub-session [12345678](qwen-remote-session://devbox/12345678-aaaa?workspace=ws-b&generation=gen-1) on daemon "devbox": completed.',
    );
    expect(notification.displayText).not.toContain('SECRET_TOKEN');
    expect(notification.modelText).toContain(
      '<message>please review SECRET_TOKEN_xyz in the diff</message>',
    );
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

  it('strips links, URLs, math and markdown delimiters from abnormal stopReason for displayText only', () => {
    const n = buildSentCompletionNotification(
      'sub-1',
      'worker',
      'partial result',
      'stop [link](https://evil.com) `x` *bad* _under_ $x^2$ https://evil.com',
    );
    expect(n.status).toBe('failed');
    expect(n.displayText).toBe(
      'Sub-session [worker (sub-1)](qwen-session://sub-1) failed (stop link https evil.com x bad under x 2 https evil.com).',
    );
    expect(n.displayText).not.toContain('\\');
    expect(n.modelText).toContain('<status>failed</status>');
  });

  it('keeps www addresses out of Markdown autolinks without changing the model reason', () => {
    const reason = 'stop WWW.example.org or www.example.com';
    const n = buildSentCompletionNotification('sub-1', 'worker', '', reason);
    expect(n.displayText).toContain(
      'failed (stop WWW example.org or www example.com)',
    );
    expect(n.modelText).toContain(`failed (${reason})`);
  });

  it('keeps ordinary stopReason tokens unchanged in displayText', () => {
    const n = buildSentCompletionNotification(
      'sub-1',
      'worker',
      'partial result',
      'max_tokens',
    );
    expect(n.displayText).toBe(
      'Sub-session [worker (sub-1)](qwen-session://sub-1) failed (max tokens).',
    );
    expect(n.modelText).toContain('max_tokens');
  });

  it('collapses Unicode whitespace runs in subSessionName and its notification label', () => {
    const cleaned = subSessionName('A\u00a0\u00a0B\u3000\tC');
    expect(cleaned).toBe('A B C');
    const n = buildSentCompletionNotification(
      'sub-1',
      cleaned,
      'ok',
      'end_turn',
      undefined,
      'sub-1',
      undefined,
      undefined,
      undefined,
      subSessionName('A\u00a0\u00a0B'),
    );
    expect(n.displayText).toBe(
      'Sub-session [A B (sub-1)](qwen-session://sub-1) completed.',
    );
  });

  it('does not split a surrogate pair at the 59-unit truncation cut', () => {
    const title = 'a'.repeat(58) + '😀' + 'zzzz';
    const cleaned = subSessionName(title);
    expect(cleaned).toBe('a'.repeat(58) + '…');
    expect(cleaned).toHaveLength(59);
    const n = buildSentCompletionNotification(
      'sub-1',
      cleaned,
      'ok',
      'end_turn',
    );
    expect(n.displayText).toBe(
      `Sub-session [${'a'.repeat(58)}… (sub-1)](qwen-session://sub-1) completed.`,
    );
  });

  it('buildSentCompletionPair shares <result> budget so live and persisted results match and fit cap', () => {
    const result = '&'.repeat(1000) + 'a'.repeat(27448) + ' THE END';
    const { live, persisted } = buildSentCompletionPair({
      sessionId: '12345678-0000-1111-2222-333333333333',
      label: 'X',
      result,
      stopReason: 'end_turn',
      taskId: '12345678-0000-1111-2222-333333333333:task-1',
      redactTitle: true,
    });
    const resultXml = (m: string) => m.slice(m.lastIndexOf('<result>'));
    expect(live.label).toBe('X');
    expect(persisted.label).toBe('12345678');
    expect(live.modelText).not.toBe(persisted.modelText);
    expect(resultXml(live.modelText)).toBe(resultXml(persisted.modelText));
    expect(
      live.modelText.endsWith(' THE END</result></task-notification>'),
    ).toBe(true);
    expect(
      persisted.modelText.endsWith(' THE END</result></task-notification>'),
    ).toBe(true);
    expect(live.modelText.length).toBeLessThanOrEqual(32_768);
    expect(persisted.modelText.length).toBeLessThanOrEqual(32_768);
  });

  it('summaryTitleXml fallback escapes special chars in compact summaries and pair stays under cap', () => {
    const result = '&'.repeat(6500) + 'a'.repeat(27000) + ' THE END';
    const { live, persisted } = buildSentCompletionPair({
      sessionId: '&1234567-0000-1111-2222-333333333333',
      label: 'X',
      result,
      stopReason: 'end_turn',
      taskId: 'task-1',
      redactTitle: true,
    });
    const resultXml = (m: string) => m.slice(m.lastIndexOf('<result>'));
    expect(persisted.modelText).toContain(
      '<summary>Sub-session &quot;&amp;1234567&quot; completed.</summary>',
    );
    expect(resultXml(live.modelText)).toBe(resultXml(persisted.modelText));
    expect(live.modelText.length).toBeLessThanOrEqual(32_768);
    expect(persisted.modelText.length).toBeLessThanOrEqual(32_768);

    const quoted = buildSentCompletionNotification(
      '12345678-0000-1111-2222-333333333333',
      'A"B',
      'ok',
      'end_turn',
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { compactSummary: true },
    );
    expect(quoted.modelText).toContain(
      '<summary>Sub-session &quot;A&quot;B&quot; completed.</summary>',
    );
  });
});
