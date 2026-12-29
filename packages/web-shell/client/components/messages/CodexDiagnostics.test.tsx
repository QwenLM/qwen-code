// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { CodexDiagnostics } from './CodexDiagnostics';
import { getTranslator, WEB_SHELL_LANGUAGES } from '../../i18n';
const test = vi.hoisted(() => vi.fn());
vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useWorkspaceActions: () => ({ testCodexConnection: test }),
}));
vi.mock('../../i18n', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../i18n')>();
  return {
    ...actual,
    useI18n: () => ({
      language: 'zh-CN',
      isRtl: false,
      t: actual.getTranslator('zh-CN'),
    }),
  };
});
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
it('checks on demand, permits retry and keeps errors and stale results out of the new workspace', async () => {
  const container = document.createElement('div');
  const root = createRoot(container);
  const render = (id: string) =>
    act(() => root.render(<CodexDiagnostics key={id} workspaceId={id} />));
  render('one');
  expect(test).not.toHaveBeenCalled();
  const button = container.querySelector('button')!;
  expect(button.textContent).toBe('测试连接');
  let resolve!: (result: unknown) => void;
  test.mockReturnValueOnce(
    new Promise((r) => {
      resolve = r;
    }),
  );
  act(() => button.click());
  expect(button.disabled).toBe(true);
  expect(test).toHaveBeenCalledWith('one');
  await act(async () => resolve({ status: 'unknown', version: '0.121.0' }));
  expect(container.textContent).toContain('0.121.0 已连接 · 登录状态未知');
  test.mockRejectedValueOnce(new Error('private'));
  await act(async () => button.click());
  expect(container.textContent).toContain('无法测试');
  expect(container.textContent).not.toContain('private');
  test.mockReturnValueOnce(
    new Promise((r) => {
      resolve = r;
    }),
  );
  act(() => button.click());
  render('two');
  await act(async () => resolve({ status: 'signed_in' }));
  expect(container.textContent).not.toContain('已登录');
  test.mockResolvedValueOnce({ status: 'signed_out', version: 'private' });
  await act(async () => container.querySelector('button')!.click());
  expect(test).toHaveBeenLastCalledWith('two');
  expect(container.textContent).toContain('未登录');
  expect(container.textContent).not.toContain('private');
  test.mockResolvedValueOnce({
    status: 'outdated',
    version: '0.99.0',
    minimum: '0.100.0',
  });
  await act(async () => container.querySelector('button')!.click());
  expect(container.textContent).toContain(
    '0.99.0 请升级 Codex CLI，最低版本：0.100.0',
  );
  act(() => root.unmount());
});

it('translates every Codex diagnostics message in every shipped language', () => {
  const keys = [
    'title',
    'description',
    'checking',
    'test',
    'missing',
    'outdated',
    'versionFailed',
    'failed',
    'signedIn',
    'signedOut',
    'unknown',
    'unavailable',
  ];
  const en = getTranslator('en');
  for (const language of WEB_SHELL_LANGUAGES) {
    const t = getTranslator(language);
    for (const key of keys) {
      const id = `codexDiagnostics.${key}`;
      const vars = { minimum: '0.100.0' };
      expect(t(id, vars)).not.toBe(id);
      if (language !== 'en' && key !== 'title') {
        expect(t(id, vars)).not.toBe(en(id, vars));
      }
    }
  }
});
