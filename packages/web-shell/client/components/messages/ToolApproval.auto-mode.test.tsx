// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, onTestFinished, vi } from 'vitest';
import { extractPendingPermission } from '../../adapters/transcriptAdapter';
import type { PermissionRequest } from '../../adapters/types';
import { I18nProvider, type WebShellLanguage } from '../../i18n';
import { ToolApproval } from './ToolApproval';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

function render(request: PermissionRequest) {
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  onTestFinished(() => {
    act(() => root.unmount());
    container.remove();
  });
  function setLanguage(language: WebShellLanguage) {
    act(() =>
      root.render(
        <I18nProvider language={language}>
          <ToolApproval request={request} onConfirm={vi.fn()} />
        </I18nProvider>,
      ),
    );
  }
  setLanguage('zh-CN');
  return { container, setLanguage };
}

it('localizes tagged AUTO guidance on language changes and preserves other text', () => {
  const message =
    'This read outside the workspace requires manual approval in AUTO mode.';
  const adapted = extractPendingPermission([
    {
      id: 'permission-read',
      kind: 'permission',
      requestId: 'request-read',
      sessionId: 'session-read',
      title: 'Read: /outside/rules.md',
      options: [],
      toolCall: {
        kind: 'read',
        _meta: { toolName: 'read_file' },
        content: [
          {
            type: 'content',
            content: {
              type: 'text',
              text: message,
              _meta: { autoModeFallback: { reason: 'external_read' } },
            },
          },
          {
            type: 'content',
            content: {
              type: 'text',
              text: 'Classifier timeout',
              _meta: {
                autoModeFallback: {
                  reason: 'classifier_unavailable',
                  detail: 'timeout',
                },
              },
            },
          },
          {
            type: 'content',
            content: { type: 'text', text: 'Other warning' },
          },
        ],
      },
      preview: { kind: 'generic' },
      createdAt: 1,
      updatedAt: 1,
    },
  ])!;
  expect(adapted.content[1].autoModeFallback).toEqual({
    reason: 'classifier_unavailable',
    detail: 'timeout',
  });
  const { container, setLanguage } = render(adapted);
  expect(container.textContent).toContain('读取工作区外的文件需要手动批准');
  expect(container.textContent).toContain(
    '自动模式无法判断此操作是否安全 (timeout)',
  );
  expect(container.textContent).not.toContain(message);
  expect(container.textContent).toContain('Other warning');
  setLanguage('en');
  expect(container.textContent).toContain(message);
});

it('preserves diagnostics and unknown AUTO reasons alongside an exec command', () => {
  const { container, setLanguage } = render({
    id: 'exec',
    toolName: 'run_shell_command',
    rawInput: { command: 'rm -rf /tmp/data' },
    options: [],
    content: [
      {
        type: 'text',
        text: 'Fallback',
        autoModeFallback: {
          reason: 'classifier_unavailable',
          detail: 'timeout',
        },
      },
      {
        type: 'text',
        text: 'Future warning',
        autoModeFallback: { reason: 'future' },
      },
    ],
  });
  expect(container.textContent).toContain(
    '自动模式无法判断此操作是否安全 (timeout)',
  );
  expect(container.textContent).toContain('Future warning');
  expect(container.textContent).toContain('rm -rf /tmp/data');
  setLanguage('ar');
  const warning = container.querySelector('pre[title*="timeout"]');
  expect(warning?.textContent).toContain('تصنيف هذا الإجراء (timeout)');
  expect(warning?.getAttribute('dir')).toBe('auto');
});
