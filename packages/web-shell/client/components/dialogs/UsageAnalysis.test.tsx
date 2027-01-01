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

const encoder = new TextEncoder();

function makePage(
  generatedAt = new Date().toISOString(),
  options: { serverTime?: string; usageStatus?: number } = {},
) {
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
  let revokeStream: (() => void) | undefined;
  const request = vi.fn(async (path: string, init?: RequestInit) => {
    if (path.includes('/generated-ui/events')) {
      const body = new ReadableStream<Uint8Array>({
        start(ctrl) {
          ctrl.enqueue(encoder.encode('event: ready\ndata: {}\n\n'));
          revokeStream = () => {
            ctrl.enqueue(encoder.encode('event: revoked\ndata: {}\n\n'));
            ctrl.close();
          };
          init?.signal?.addEventListener(
            'abort',
            () => {
              try {
                ctrl.close();
              } catch {
                // Already closed.
              }
            },
            { once: true },
          );
        },
      });
      return new Response(body, {
        status: 200,
        headers: { 'content-type': 'text/event-stream; charset=utf-8' },
      });
    }
    if (init?.method === 'GET') return Response.json(runtime);
    if (init?.method === 'HEAD') return new Response(null, { status: 204 });
    if (options.usageStatus === 200) {
      return Response.json({
        content: [],
        structuredContent: { title: '估算', summary: '仅示例' },
      });
    }
    return new Response(null, { status: options.usageStatus ?? 403 });
  });
  const usage = {
    range: 'today' as const,
    dashboard: {
      generatedAt,
      ...(options.serverTime ? { serverTime: options.serverTime } : {}),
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
  return {
    page: { workspace, baseUrl: 'http://localhost', request, usage },
    request,
    revoke: () => revokeStream?.(),
  };
}

function setup(
  generatedAt = new Date().toISOString(),
  options: { serverTime?: string; usageStatus?: number } = {},
) {
  const state = makePage(generatedAt, options);
  const view = render(
    <I18nProvider language="zh-CN">
      <UsageAnalysis id="usage" page={state.page} />
    </I18nProvider>,
  );
  return { ...state, view };
}

afterEach(cleanup);

it('only submits edited text explicitly and shows an error for non-transient failures', async () => {
  const { request } = setup();
  const field = screen.getByRole('textbox') as HTMLTextAreaElement;
  expect(screen.getByText(/所有项目/)).toBeDefined();
  expect((screen.getByText('生成分析') as HTMLButtonElement).disabled).toBe(
    true,
  );
  fireEvent.click(screen.getByText('团队扩容'));
  expect(field.value).toContain('人均用量');
  fireEvent.click(screen.getByText('预算取舍'));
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

it.each([
  ['generated_ui_unavailable', ''],
  ['usage_analysis_failed', '草稿'],
])(
  'handles a first POST denied with %s before policy events open',
  async (code, expected) => {
    const { request } = setup();
    const respond = request.getMockImplementation()!;
    request.mockImplementation(async (path, init) =>
      init?.method === 'POST'
        ? Response.json({ code }, { status: 403 })
        : respond(path, init),
    );
    const field = screen.getByRole('textbox') as HTMLTextAreaElement;
    fireEvent.change(field, { target: { value: '草稿' } });
    fireEvent.click(screen.getByText('生成分析'));
    await screen.findByRole('alert');
    expect(request).toHaveBeenCalledTimes(2);
    expect(field.value).toBe(expected);
  },
);

it.each([
  [503, '草稿'],
  [429, '草稿'],
  [403, ''],
  [409, ''],
] as const)(
  'discards the view but only clears the draft on runtime denial (%i)',
  async (status, draft) => {
    const { request } = setup();
    request.mockResolvedValueOnce(new Response(null, { status }));
    const field = screen.getByRole('textbox') as HTMLTextAreaElement;
    fireEvent.change(field, { target: { value: '草稿' } });
    fireEvent.click(screen.getByText('生成分析'));
    await screen.findByRole('alert');
    expect(request).toHaveBeenCalledOnce();
    expect(field.value).toBe(draft);
  },
);

it('can cancel generation without losing the question or rendering a late result', async () => {
  const { request } = setup();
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
  fireEvent.click(screen.getByText('团队扩容'));
  fireEvent.click(screen.getByText('生成分析'));
  await waitFor(() => expect(request).toHaveBeenCalledTimes(2));
  const signal = request.mock.calls[1][1]?.signal;
  expect(signal?.aborted).toBe(false);
  fireEvent.click(screen.getByText('取消'));
  expect(signal?.aborted).toBe(true);
  await act(async () => {
    pending.resolve(
      Response.json({
        content: [],
        structuredContent: { title: '估算', summary: '仅示例' },
      }),
    );
    await pending.promise;
  });
  expect(request).toHaveBeenCalledTimes(2);
  expect(screen.queryByText('编辑问题')).toBeNull();
  expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toContain(
    '人均用量',
  );
  expect(screen.queryByRole('status')).toBeNull();
});

it('preserves an unsubmitted draft across dashboard refreshes and after expiry refresh', async () => {
  vi.useFakeTimers();
  try {
    const start = Date.parse('2026-12-23T10:00:00.000Z');
    vi.setSystemTime(start);
    const { page, request, view } = setup(new Date(start).toISOString(), {
      usageStatus: 200,
    });
    const field = screen.getByRole('textbox') as HTMLTextAreaElement;
    fireEvent.change(field, { target: { value: '保留未提交问题草稿' } });
    view.rerender(
      <I18nProvider language="zh-CN">
        <UsageAnalysis id="usage" page={null} refreshing />
      </I18nProvider>,
    );
    expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe(
      '保留未提交问题草稿',
    );
    expect((screen.getByText('生成分析') as HTMLButtonElement).disabled).toBe(
      true,
    );
    const refreshed = {
      ...page,
      usage: {
        ...page.usage,
        dashboard: {
          ...page.usage.dashboard,
          generatedAt: new Date(start + 10_000).toISOString(),
          serverTime: new Date(start + 10_000).toISOString(),
        },
      },
    };
    view.rerender(
      <I18nProvider language="zh-CN">
        <UsageAnalysis id="usage" page={refreshed} refreshing={false} />
      </I18nProvider>,
    );
    expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe(
      '保留未提交问题草稿',
    );
    expect(request).not.toHaveBeenCalled();

    act(() => {
      vi.advanceTimersByTime(300_000);
    });
    expect(screen.getByRole('status').textContent).toContain('刷新用量');
    const afterExpiry = {
      ...page,
      usage: {
        ...page.usage,
        dashboard: {
          ...page.usage.dashboard,
          generatedAt: new Date(start + 310_000).toISOString(),
          serverTime: new Date(start + 310_000).toISOString(),
        },
      },
    };
    view.rerender(
      <I18nProvider language="zh-CN">
        <UsageAnalysis id="usage" page={afterExpiry} refreshing={false} />
      </I18nProvider>,
    );
    expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe(
      '保留未提交问题草稿',
    );
  } finally {
    vi.useRealTimers();
  }
});

it('cancels only the replacement and retains the previous result until revocation', async () => {
  const { request, revoke } = setup(new Date().toISOString(), {
    usageStatus: 200,
  });
  fireEvent.click(screen.getByText('团队扩容'));
  fireEvent.click(screen.getByText('生成分析'));
  fireEvent.click(await screen.findByText('编辑问题'));
  const previous = screen.getByText(/仅示例/);
  const stalled = Promise.withResolvers<Response>();
  request
    .mockResolvedValueOnce(new Response(null, { status: 204 }))
    .mockReturnValueOnce(stalled.promise);
  fireEvent.click(screen.getByText('生成分析'));
  await waitFor(() =>
    expect(
      request.mock.calls.filter(([, init]) => init?.method === 'POST'),
    ).toHaveLength(2),
  );
  fireEvent.click(screen.getByText('取消'));
  expect(previous.isConnected).toBe(true);
  stalled.resolve(new Response(null, { status: 503 }));
  act(() => revoke());
  await waitFor(() => expect(previous.isConnected).toBe(false));
  expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe('');
});

it('clears the active view and question draft when policy revocation arrives', async () => {
  const { request, revoke } = setup(new Date().toISOString(), {
    usageStatus: 200,
  });
  const field = screen.getByRole('textbox') as HTMLTextAreaElement;
  fireEvent.change(field, { target: { value: '撤权后应清空此草稿' } });
  fireEvent.click(screen.getByText('生成分析'));
  await waitFor(() =>
    expect(
      request.mock.calls.some(([path]) =>
        path.includes('/generated-ui/events'),
      ),
    ).toBe(true),
  );
  expect(screen.queryByRole('textbox')).toBeNull();
  fireEvent.click(screen.getByText('编辑问题'));
  expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe(
    '撤权后应清空此草稿',
  );
  act(() => revoke());
  await waitFor(() =>
    expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe(''),
  );
  expect(screen.getByRole('alert').textContent).toContain('无法生成分析');
});

it('restores focus to the question editor after a failed refresh recovers', async () => {
  const { page, view } = setup(new Date().toISOString(), {
    usageStatus: 200,
  });
  const field = screen.getByRole('textbox') as HTMLTextAreaElement;
  fireEvent.change(field, { target: { value: '保留问题' } });
  fireEvent.click(screen.getByText('生成分析'));
  await waitFor(() => expect(screen.queryByRole('textbox')).toBeNull());
  fireEvent.click(screen.getByText('编辑问题'));
  const editing = screen.getByRole('textbox') as HTMLTextAreaElement;
  expect(document.activeElement).toBe(editing);
  act(() => {
    view.rerender(
      <I18nProvider language="zh-CN">
        <UsageAnalysis id="usage" page={null} />
      </I18nProvider>,
    );
  });
  expect(screen.queryByRole('textbox')).toBeNull();
  act(() => {
    view.rerender(
      <I18nProvider language="zh-CN">
        <UsageAnalysis id="usage" page={page} />
      </I18nProvider>,
    );
  });
  const restored = screen.getByRole('textbox') as HTMLTextAreaElement;
  expect(restored.value).toBe('保留问题');
  expect(document.activeElement).toBe(restored);
});

it('does not steal focus when a same-page refresh completes', async () => {
  const { page, view } = setup(new Date().toISOString(), {
    usageStatus: 200,
  });
  const field = screen.getByRole('textbox') as HTMLTextAreaElement;
  fireEvent.change(field, { target: { value: '保留问题' } });
  fireEvent.click(screen.getByText('生成分析'));
  await waitFor(() => expect(screen.queryByRole('textbox')).toBeNull());
  fireEvent.click(screen.getByText('编辑问题'));
  const team = screen.getByText('团队扩容');
  act(() => team.focus());
  expect(document.activeElement).toBe(team);
  act(() => {
    view.rerender(
      <I18nProvider language="zh-CN">
        <UsageAnalysis id="usage" page={page} refreshing />
      </I18nProvider>,
    );
  });
  act(() => {
    view.rerender(
      <I18nProvider language="zh-CN">
        <UsageAnalysis id="usage" page={page} refreshing={false} />
      </I18nProvider>,
    );
  });
  expect(document.activeElement).toBe(team);
});

it('moves focus to Edit question after a successful keyboard submission', async () => {
  setup(new Date().toISOString(), { usageStatus: 200 });
  const field = screen.getByRole('textbox') as HTMLTextAreaElement;
  fireEvent.change(field, { target: { value: '确认焦点' } });
  act(() => field.focus());
  fireEvent.keyDown(field, { key: 'Enter', ctrlKey: true });
  const edit = await screen.findByRole('button', { name: '编辑问题' });
  await waitFor(() => expect(document.activeElement).toBe(edit));
});

it('returns focus to the editor after cancelling an analysis', async () => {
  const state = makePage();
  const original = state.page.request;
  const pending = Promise.withResolvers<Response>();
  state.page.request = vi.fn((path: string, init?: RequestInit) =>
    init?.method === 'POST' ? pending.promise : original(path, init),
  ) as typeof state.page.request;
  render(
    <I18nProvider language="zh-CN">
      <UsageAnalysis id="usage" page={state.page} />
    </I18nProvider>,
  );
  const field = screen.getByRole('textbox') as HTMLTextAreaElement;
  fireEvent.change(field, { target: { value: '取消后继续编辑' } });
  fireEvent.click(screen.getByText('生成分析'));
  const cancel = await screen.findByRole('button', { name: '取消' });
  act(() => cancel.focus());
  fireEvent.click(cancel);
  await waitFor(() =>
    expect(screen.queryByRole('button', { name: '取消' })).toBeNull(),
  );
  expect(document.activeElement).toBe(screen.getByRole('textbox'));
});

it('moves focus to the stale notice when the snapshot expires', () => {
  vi.useFakeTimers();
  try {
    setup();
    const field = screen.getByRole('textbox') as HTMLTextAreaElement;
    act(() => field.focus());
    act(() => {
      vi.advanceTimersByTime(300000);
    });
    const status = screen.getByRole('status');
    expect(status.textContent).toContain('刷新用量');
    expect(document.activeElement).toBe(status);
  } finally {
    vi.useRealTimers();
  }
});

it('does not deliver a stale focus handoff on a later commit', async () => {
  const state = makePage();
  const original = state.page.request;
  const pending = Promise.withResolvers<Response>();
  state.page.request = vi.fn((path: string, init?: RequestInit) =>
    init?.method === 'POST' ? pending.promise : original(path, init),
  ) as typeof state.page.request;
  const view = render(
    <I18nProvider language="zh-CN">
      <button type="button">outside</button>
      <UsageAnalysis id="usage" page={state.page} />
    </I18nProvider>,
  );
  const field = screen.getByRole('textbox') as HTMLTextAreaElement;
  fireEvent.change(field, { target: { value: '离开后不抢焦点' } });
  act(() => field.focus());
  fireEvent.keyDown(field, { key: 'Enter', ctrlKey: true });
  await screen.findByRole('button', { name: '取消' });
  const outside = screen.getByRole('button', { name: 'outside' });
  act(() => outside.focus());
  pending.resolve(
    Response.json({
      content: [],
      structuredContent: { title: '估算', summary: '仅示例' },
    }),
  );
  await screen.findByRole('button', { name: '编辑问题' });
  expect(document.activeElement).toBe(outside);
  act(() => outside.blur());
  expect(document.activeElement).toBe(document.body);
  view.rerender(
    <I18nProvider language="zh-CN">
      <button type="button">outside</button>
      <UsageAnalysis id="usage" page={state.page} />
    </I18nProvider>,
  );
  expect(document.activeElement).toBe(document.body);
});

it('shows a specific clock-skew notice when timestamp is ahead without server calibration', () => {
  const { request } = setup(new Date(Date.now() + 10_000).toISOString());
  expect(screen.getByRole('status').textContent).toContain('时钟');
  expect(screen.queryByRole('textbox')).toBeNull();
  expect(request).not.toHaveBeenCalled();
});

it('marks an untouched open form stale at expiry without a parent rerender', () => {
  vi.useFakeTimers();
  try {
    const { request } = setup();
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
  const { request } = setup(new Date(Date.now() - 301000).toISOString());
  expect(screen.getByRole('status').textContent).toContain('刷新用量');
  expect(screen.queryByRole('textbox')).toBeNull();
  expect(request).not.toHaveBeenCalled();
});
