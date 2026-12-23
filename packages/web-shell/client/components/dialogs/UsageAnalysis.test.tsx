/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { UsageAnalysis } from './UsageAnalysis';

function setup(generatedAt = new Date().toISOString()) {
  const workspace = {
    id: 'local',
    workspaceGeneration: 'first',
    trusted: true,
  };
  const runtime = {
    workspaceId: 'local',
    workspaceGeneration: 'first',
    appHtml: 'App',
    version: 1,
  };
  const request = vi.fn(async (_path: string, init?: RequestInit) => {
    if (init?.method === 'GET') return Response.json(runtime);
    if (init?.method === 'HEAD') return new Response(null, { status: 204 });
    return new Response(null, { status: 403 });
  });
  const usage = {
    range: 'today' as const,
    dashboard: {
      generatedAt,
      range: 'today' as const,
      summary: {
        totalTokens: 42,
        inputTokens: 40,
        outputTokens: 2,
        cachedTokens: 0,
        cacheReadRate: 0,
        thoughtsTokens: 0,
        requests: 2,
        sessions: 1,
        toolCalls: 0,
        linesAdded: 1,
        linesRemoved: 0,
      },
    },
  };
  render(
    <I18nProvider language="zh-CN">
      <UsageAnalysis
        id="usage"
        page={{ workspace, baseUrl: 'http://localhost', request, usage }}
      />
    </I18nProvider>,
  );
  return request;
}

afterEach(cleanup);

it('only submits edited text explicitly and shows an error for non-transient failures', async () => {
  const request = setup();
  const field = screen.getByRole('textbox') as HTMLTextAreaElement;
  expect(screen.getByText(/所有项目/)).toBeDefined();
  expect((screen.getByText('生成分析') as HTMLButtonElement).disabled).toBe(
    true,
  );
  fireEvent.click(screen.getByText('缓存收益'));
  expect(field.value).toContain('目标缓存率');
  fireEvent.click(screen.getByText('成本估算'));
  expect(field.value).toContain('单价');
  expect(request).not.toHaveBeenCalled();
  fireEvent.change(field, { target: { value: '  按成本对比  ' } });
  fireEvent.click(screen.getByText('生成分析'));
  expect((await screen.findByRole('alert')).textContent).toContain(
    '无法生成分析',
  );
  expect(request).toHaveBeenCalledTimes(2);
  expect(JSON.parse(String(request.mock.calls[1][1]?.body))).toMatchObject({
    language: 'zh-CN',
    question: '按成本对比',
    data: { totalTokens: 42 },
  });
  expect(field.value).toBe('  按成本对比  ');
});

it('can cancel generation without losing the question or rendering a late result', async () => {
  const request = setup();
  const pending = Promise.withResolvers<Response>();
  request
    .mockImplementationOnce(async () =>
      Response.json({
        version: 1,
        appHtml: 'App',
        workspaceId: 'local',
        workspaceGeneration: 'first',
      }),
    )
    .mockReturnValueOnce(pending.promise);
  fireEvent.click(screen.getByText('用量预测'));
  fireEvent.click(screen.getByText('生成分析'));
  await waitFor(() => expect(request).toHaveBeenCalledTimes(2));
  const signal = request.mock.calls[1][1]?.signal;
  expect(signal?.aborted).toBe(false);
  fireEvent.click(screen.getByText('取消'));
  expect(signal?.aborted).toBe(true);
  pending.resolve(new Response(null, { status: 503 }));
  expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toContain(
    '30',
  );
  expect(screen.queryByRole('status')).toBeNull();
});

it('marks an untouched open form stale at expiry without a parent rerender', () => {
  vi.useFakeTimers();
  try {
    const request = setup();
    expect(screen.getByRole('textbox')).toBeDefined();
    act(() => {
      vi.advanceTimersByTime(300000);
    });
    expect(screen.getByRole('status').textContent).toContain('刷新用量');
    expect(request).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

it('does not send an expired dashboard to a model', () => {
  const request = setup(new Date(Date.now() - 301000).toISOString());
  expect(screen.getByRole('status').textContent).toContain('刷新用量');
  expect(screen.queryByRole('textbox')).toBeNull();
  expect(request).not.toHaveBeenCalled();
});
