// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { I18nProvider, type WebShellLanguage } from '../../i18n';
import { LocalWorkersContext, LocalWorkersPage } from './LocalWorkersPage';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let host: HTMLElement;
let root: Root;

beforeEach(() => {
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

function opsBody(items: unknown[] = []) {
  return {
    workers: {
      total: items.length,
      alive: items.filter((i) => (i as { alive: boolean }).alive).length,
      ready: 0,
      stale: 0,
      retired: 0,
      truncated: false,
      itemsTruncated: false,
      items,
    },
  };
}

async function renderPage(
  request: (path: string) => Promise<Response>,
  language: WebShellLanguage = 'en',
) {
  await act(async () => {
    root.render(
      <I18nProvider language={language}>
        <LocalWorkersContext.Provider value={request}>
          <LocalWorkersPage close={() => {}} />
        </LocalWorkersContext.Provider>
      </I18nProvider>,
    );
  });
}

async function clickRefresh(label = 'Refresh') {
  const button = [...host.querySelectorAll('button')].find(
    (b) => b.textContent?.trim() === label,
  );
  expect(button).toBeDefined();
  await act(async () => {
    button!.click();
  });
}

it('updates the open declaration list on refresh without probing on toggle', async () => {
  const node = {
    nodeId: 'n1',
    online: true,
    status: 'ACTIVE',
    capabilities: [
      'files/1',
      'files/1',
      'workspace/files/1',
      'workspace/git/1',
      'terminal/1',
      'private/2',
    ],
  };
  const request = vi.fn(async (path: string) =>
    Response.json(
      path.startsWith('/v1/personal-workers/nodes')
        ? { nodes: [node] }
        : opsBody(),
    ),
  );
  await renderPage(request);
  const trigger = host.querySelector<HTMLButtonElement>(
    'li button[aria-expanded]',
  )!;
  expect(trigger.getAttribute('aria-expanded')).toBe('false');
  expect(trigger.textContent).not.toContain('Last report');
  expect(request).toHaveBeenCalledTimes(2);
  await act(async () => trigger.click());
  expect(request).toHaveBeenCalledTimes(2);
  const entries = () =>
    [...host.querySelectorAll('li dl > div')].map((row) => [
      row.querySelector('dt')?.textContent,
      row.querySelector('dd')?.textContent,
    ]);
  expect(entries()).toEqual([
    ['Files', 'Declared'],
    ['Directory listing', 'Not declared'],
    ['Workspace file preview', 'Declared'],
    ['Workspace Git', 'Declared'],
    ['Foreground Shell', 'Not declared'],
    ['Terminal', 'Declared'],
  ]);
  expect(host.textContent).not.toContain('private/2');
  expect(host.textContent).toContain('workspace or session');
  node.online = false;
  node.capabilities = ['files/list-dir/1', 'fg-shell/1'];
  await clickRefresh();
  expect(host.textContent).toContain('Last report');
  expect(entries().map(([, value]) => value)).toEqual([
    'Not declared',
    'Declared',
    'Not declared',
    'Not declared',
    'Declared',
    'Not declared',
  ]);
  node.status = 'REVOKED';
  await clickRefresh();
  expect(host.textContent).not.toContain('Node capabilities');
  expect(entries()).toEqual([]);
});

it.each([
  ['en', undefined, 'Not reported'],
  ['zh-CN', [], '未上报'],
  ['zh-TW', ['files/10'], '未上報'],
  ['ja', [null, 1, ''], '未報告'],
  ['ru', ['private/2'], 'Нет данных'],
  ['ar', 'files/1', 'لم يتم الإبلاغ'],
] as const)(
  'shows unreported instead of negative declarations in %s',
  async (language, capabilities, missing) => {
    await renderPage(
      async (path) =>
        Response.json(
          path.startsWith('/v1/personal-workers/nodes')
            ? { nodes: [{ nodeId: 'n1', capabilities }] }
            : opsBody(),
        ),
      language,
    );
    await act(async () =>
      host
        .querySelector<HTMLButtonElement>('li button[aria-expanded]')!
        .click(),
    );
    expect(host.querySelector('li')?.textContent).toContain(missing);
    expect(host.querySelector('li dl')).toBeNull();
    expect(host.textContent).not.toContain('private/2');
    expect(host.querySelector('li button')?.textContent).not.toContain(
      'Last report',
    );
  },
);

it.each([
  [
    'en',
    'Node capabilities',
    'Declared',
    'Not declared',
    [
      'Files',
      'Directory listing',
      'Workspace file preview',
      'Workspace Git',
      'Foreground Shell',
      'Terminal',
    ],
    'Declarations do not guarantee availability or grant workspace or session access.',
  ],
  [
    'zh-CN',
    '节点能力声明',
    '已声明',
    '未声明',
    ['文件', '列出目录', '工作区文件预览', '工作区 Git', '前台 Shell', '终端'],
    '节点声明不代表当前可用，也不等于工作区或会话授权。',
  ],
  [
    'zh-TW',
    '節點能力宣告',
    '已宣告',
    '未宣告',
    [
      '檔案',
      '列出目錄',
      '工作區檔案預覽',
      '工作區 Git',
      '前臺 Shell',
      '終端機',
    ],
    '節點宣告不代表目前可用，也不等於工作區或會話授權。',
  ],
  [
    'ja',
    'ノードの機能宣言',
    '宣言済み',
    '未宣言',
    [
      'ファイル',
      'ディレクトリ一覧',
      'ワークスペースのファイルプレビュー',
      'ワークスペースの Git',
      'フォアグラウンドシェル',
      'ターミナル',
    ],
    '宣言は現在の利用可否やワークスペースまたはセッションのアクセス権を保証しません。',
  ],
  [
    'ru',
    'Возможности узла',
    'Заявлено',
    'Не заявлено',
    [
      'Файлы',
      'Просмотр каталогов',
      'Просмотр файлов рабочей области',
      'Git рабочей области',
      'Оболочка переднего плана',
      'Терминал',
    ],
    'Заявленные возможности не гарантируют доступность и не дают прав на рабочую область или сеанс.',
  ],
  [
    'ar',
    'إمكانات العقدة',
    'معلنة',
    'غير معلنة',
    [
      'الملفات',
      'عرض محتويات المجلد',
      'معاينة ملفات مساحة العمل',
      'Git لمساحة العمل',
      'الصدفة الأمامية',
      'الطرفية',
    ],
    'الإمكانات المعلنة لا تضمن التوفر ولا تمنح صلاحيات في مساحة العمل أو الجلسة.',
  ],
] as const)(
  'renders declared and absent states in %s',
  async (language, title, declared, absent, labels, note) => {
    await renderPage(
      async (path) =>
        Response.json(
          path.startsWith('/v1/personal-workers/nodes')
            ? {
                nodes: [
                  {
                    nodeId: 'n1',
                    online: true,
                    capabilities: ['workspace/files/1', 'terminal/1'],
                  },
                ],
              }
            : opsBody(),
        ),
      language,
    );
    const trigger = host.querySelector<HTMLButtonElement>(
      'li button[aria-expanded]',
    )!;
    expect(trigger.textContent).toBe(title);
    await act(async () => trigger.click());
    const rows = [...host.querySelectorAll('li dl > div')];
    expect(rows.map((row) => row.querySelector('dt')?.textContent)).toEqual(
      labels,
    );
    expect(rows.map((row) => row.querySelector('dd')?.textContent)).toEqual([
      absent,
      absent,
      declared,
      absent,
      absent,
      declared,
    ]);
    expect(host.querySelector('li dl')?.parentElement?.textContent).toContain(
      note,
    );
  },
);

it.each([
  ['en', 'Node capabilities', 'Last report'],
  ['zh-CN', '节点能力声明', '上次报告'],
  ['zh-TW', '節點能力宣告', '上次報告'],
  ['ja', 'ノードの機能宣言', '前回の報告'],
  ['ru', 'Возможности узла', 'Последний отчёт'],
  ['ar', 'إمكانات العقدة', 'آخر تقرير'],
] as const)('labels an offline report in %s', async (language, title, last) => {
  await renderPage(
    async (path) =>
      Response.json(
        path.startsWith('/v1/personal-workers/nodes')
          ? {
              nodes: [
                {
                  nodeId: 'n1',
                  online: false,
                  capabilities: ['files/1'],
                },
              ],
            }
          : opsBody(),
      ),
    language,
  );
  expect(
    host.querySelector<HTMLButtonElement>('li button[aria-expanded]')
      ?.textContent,
  ).toBe(`${title} · ${last}`);
});

it('labels an unknown node state as a last report even while online', async () => {
  await renderPage(async (path) =>
    Response.json(
      path.startsWith('/v1/personal-workers/nodes')
        ? {
            nodes: [
              {
                nodeId: 'n1',
                online: true,
                onlineState: 'UNKNOWN',
                capabilities: ['terminal/1'],
              },
            ],
          }
        : opsBody(),
    ),
  );
  expect(
    host.querySelector<HTMLButtonElement>('li button[aria-expanded]')
      ?.textContent,
  ).toBe('Node capabilities · Last report');
});

it('does not call an unreported offline snapshot a last report', async () => {
  await renderPage(async (path) =>
    Response.json(
      path.startsWith('/v1/personal-workers/nodes')
        ? {
            nodes: [
              {
                nodeId: 'n1',
                online: false,
                status: 'ACTIVE',
                capabilities: [],
              },
            ],
          }
        : opsBody(),
    ),
  );
  const trigger = host.querySelector<HTMLButtonElement>(
    'li button[aria-expanded]',
  )!;
  expect(trigger.textContent).toBe('Node capabilities');
  await act(async () => trigger.click());
  expect(host.querySelector('li dl')).toBeNull();
  expect(host.querySelector('li')?.textContent).toContain('Not reported');
});

it('renders 200 empty as empty rather than unsupported or failure', async () => {
  await renderPage(async (path) =>
    path.startsWith('/v1/personal-workers/nodes')
      ? Response.json({ nodes: [] })
      : Response.json(opsBody()),
  );
  expect(host.textContent).toContain('No paired devices');
  expect(host.querySelector('[role="alert"]')).toBeNull();
  expect(host.textContent).not.toContain('Device management is not enabled');
});

it('treats a 503 nodes response as a failure alert', async () => {
  await renderPage(async (path) =>
    path.startsWith('/v1/personal-workers/nodes')
      ? new Response('boom', { status: 503 })
      : Response.json(opsBody()),
  );
  expect(host.querySelector('[role="alert"]')).not.toBeNull();
});

it('shows the latest result when an unsupported gateway fails and recovers', async () => {
  let status = 404;
  await renderPage(async (path) => {
    if (!path.startsWith('/v1/personal-workers/nodes'))
      return Response.json(opsBody());
    return status === 200
      ? Response.json({ nodes: [] })
      : new Response(null, { status });
  });
  expect(host.textContent).toContain('Device management is not enabled');
  expect(host.querySelector('[role="alert"]')).toBeNull();
  status = 503;
  await clickRefresh();
  expect(host.querySelector('[role="alert"]')?.textContent ?? '').toContain(
    '503',
  );
  expect(host.textContent).not.toContain('Device management is not enabled');
  status = 200;
  await clickRefresh();
  expect(host.textContent).toContain('No paired devices');
  expect(host.querySelector('[role="alert"]')).toBeNull();
});

it('ignores repeat activation while loading and allows retry after timeout', async () => {
  vi.useFakeTimers();
  try {
    let nodeCalls = 0;
    let opsCalls = 0;
    await renderPage(async (path) => {
      if (!path.startsWith('/v1/personal-workers/nodes')) {
        opsCalls++;
        return Response.json(opsBody());
      }
      if (++nodeCalls === 1) return new Promise<Response>(() => {});
      return Response.json({ nodes: [] });
    });
    const button = host.querySelector<HTMLButtonElement>(
      'button[aria-disabled="true"]',
    )!;
    button.focus();
    await act(async () => button.click());
    expect(nodeCalls).toBe(1);
    expect(opsCalls).toBe(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });
    expect(host.querySelector('[role="alert"]')?.textContent).toContain(
      'timed out',
    );
    expect(document.activeElement).toBe(button);
    await clickRefresh();
    expect(nodeCalls).toBe(2);
    expect(opsCalls).toBe(2);
    expect(host.textContent).toContain('No paired devices');
  } finally {
    vi.useRealTimers();
  }
});

it('only retains devices from the current requester on failure', async () => {
  await renderPage(async (path) =>
    path.startsWith('/v1/personal-workers/nodes')
      ? Response.json({ nodes: [{ nodeId: 'n1', displayName: 'Old device' }] })
      : Response.json(opsBody()),
  );
  expect(host.textContent).toContain('Old device');
  await renderPage(async (path) =>
    path.startsWith('/v1/personal-workers/nodes')
      ? new Response(null, { status: 503 })
      : Response.json(opsBody()),
  );
  expect(host.textContent).not.toContain('Old device');
  expect(host.querySelector('[role="alert"]')?.textContent).toContain('503');
});

it('hides stale diagnostics after a failure and while retrying', async () => {
  let calls = 0;
  const retry = Promise.withResolvers<Response>();
  await renderPage(async (path) => {
    if (path.startsWith('/v1/personal-workers/nodes'))
      return Response.json({ nodes: [] });
    calls++;
    if (calls === 1)
      return Response.json(
        opsBody([
          { id: 'p', pid: 0, state: 'INTENT', alive: false, version: 1 },
        ]),
      );
    if (calls === 2) return new Response(null, { status: 503 });
    return retry.promise;
  });
  expect(host.querySelector('summary')?.textContent).toContain(
    'Pending starts 1',
  );
  await clickRefresh();
  expect(host.querySelector('[role="alert"]')).not.toBeNull();
  expect(host.textContent).not.toContain('Pending starts');
  await clickRefresh();
  expect(host.textContent).not.toContain('Pending starts');
  expect(host.querySelector('details [role="status"]')?.textContent).toBe(
    'Refreshing…',
  );
  await act(async () => retry.resolve(Response.json(opsBody())));
  expect(host.textContent).toContain(
    'No persisted durable workers recorded yet.',
  );
});

it('refreshes devices while diagnostics are still pending', async () => {
  let nodeCalls = 0;
  await renderPage(async (path) => {
    if (path.startsWith('/v1/personal-workers/nodes')) {
      nodeCalls += 1;
      return Response.json({
        nodes: [
          {
            nodeId: 'n1',
            displayName: 'Orange',
            online: nodeCalls === 1,
            platform: 'linux',
          },
        ],
      });
    }
    return new Promise<Response>(() => {});
  }, 'zh-CN');
  expect(host.textContent).toContain('在线');
  await clickRefresh('刷新');
  expect(nodeCalls).toBe(2);
  expect(host.textContent).toContain('离线');
  expect(host.textContent).not.toContain('在线');
});

it('surfaces a diagnostics failure outside collapsed details without expanding it', async () => {
  await renderPage(async (path) =>
    path.startsWith('/v1/personal-workers/nodes')
      ? Response.json({
          nodes: [{ nodeId: 'n1', displayName: 'Orange', online: true }],
        })
      : new Response('fail', { status: 503 }),
  );
  const alert = host.querySelector('[role="alert"]');
  expect(alert).not.toBeNull();
  expect(alert!.closest('details')).toBeNull();
  expect(host.querySelector('details')).toBeNull();
});

it('shows the pending count in the collapsed diagnostics summary', async () => {
  await renderPage(
    async (path) =>
      path.startsWith('/v1/personal-workers/nodes')
        ? Response.json({ nodes: [] })
        : Response.json(
            opsBody([
              { id: 'a', pid: 0, state: 'INTENT', alive: false, version: 1 },
              { id: 'b', pid: 0, state: 'LAUNCHING', alive: false, version: 1 },
              { id: 'c', pid: 9, state: 'RETIRED', alive: false, version: 1 },
            ]),
          ),
    'zh-CN',
  );
  const wrapper = host.querySelector('details')!;
  expect(wrapper.open).toBe(false);
  const summary = wrapper.querySelector(':scope > summary')?.textContent ?? '';
  expect(summary).toContain('待启动');
  expect(summary).toContain('2');
});

it('requests revoked nodes and suppresses resource summary for revoked devices', async () => {
  const paths: string[] = [];
  await renderPage(async (path) => {
    paths.push(path);
    return path.startsWith('/v1/personal-workers/nodes')
      ? Response.json({
          nodes: [
            {
              nodeId: 'r',
              displayName: 'Old',
              status: 'REVOKED',
              online: true,
              platform: 'linux',
              resources: {
                arch: 'x64',
                cpuCount: 16,
                totalMemoryBytes: 8589934592,
                sampledAt: new Date().toISOString(),
              },
            },
          ],
        })
      : Response.json(opsBody());
  });
  expect(paths.some((p) => p.includes('includeRevoked=true'))).toBe(true);
  expect(host.textContent).toContain('Revoked');
  expect(host.textContent).not.toContain('16');
});

it('shares platform names and node-state precedence', async () => {
  await renderPage(async (path) =>
    path.startsWith('/v1/personal-workers/nodes')
      ? Response.json({
          nodes: [
            {
              nodeId: 'f',
              displayName: 'Free',
              online: true,
              platform: 'freebsd',
            },
            {
              nodeId: 'd',
              displayName: 'Drain',
              online: true,
              draining: true,
              platform: 'linux',
            },
            {
              nodeId: 'o',
              displayName: 'Off',
              online: false,
              platform: 'linux',
            },
          ],
        })
      : Response.json(opsBody()),
  );
  expect(host.textContent).toContain('FreeBSD');
  const items = [...host.querySelectorAll('li')];
  const drain = items.find((li) => li.textContent?.includes('Drain'))!;
  expect(drain.textContent).toContain('Draining');
  expect(drain.querySelector('[aria-hidden="true"]')?.className).toContain(
    'bg-amber-500',
  );
  const off = items.find((li) => li.textContent?.includes('Off'))!;
  expect(off.querySelector('[aria-hidden="true"]')?.className).toContain(
    'bg-destructive',
  );
});

it('uses Japanese localized status labels for devices and history', async () => {
  await renderPage(
    async (path) =>
      path.startsWith('/v1/personal-workers/nodes')
        ? Response.json({
            nodes: [
              {
                nodeId: 'j',
                displayName: 'JP',
                online: true,
                status: 'ACTIVE',
              },
            ],
          })
        : Response.json(
            opsBody([
              { id: 'r', pid: 5, state: 'RETIRED', alive: false, version: 1 },
              {
                id: 'g',
                pid: 6,
                state: 'REGISTERED',
                alive: false,
                version: 1,
              },
            ]),
          ),
    'ja',
  );
  const listItem = host.querySelector('ul li')!;
  expect(listItem.textContent).toContain('オンライン');
  expect(listItem.textContent).not.toContain('Online');
  const summaries = [...host.querySelectorAll('summary')].map(
    (s) => s.textContent ?? '',
  );
  expect(summaries.some((s) => s.includes('終了済み'))).toBe(true);
  expect(summaries.some((s) => s.includes('RETIRED'))).toBe(false);
  expect(summaries.some((s) => s.includes('REGISTERED'))).toBe(false);
});

it('keeps an h2 heading for each PID group inside diagnostics', async () => {
  await renderPage(async (path) =>
    path.startsWith('/v1/personal-workers/nodes')
      ? Response.json({ nodes: [] })
      : Response.json(
          opsBody([
            { id: 'live', pid: 42, state: 'READY', alive: true, version: 3 },
          ]),
        ),
  );
  const heading = [...host.querySelectorAll('h2')].find(
    (h) => h.textContent === 'PID 42',
  );
  expect(heading).toBeDefined();
});

it('displays remote worker version, inline update hint, skips revoked, and clears durable format labels', async () => {
  await renderPage(async (path) => {
    if (path.startsWith('/v1/personal-workers/nodes')) {
      return Response.json({
        nodes: [
          {
            nodeId: 'n_old',
            displayName: 'Old Box',
            online: true,
            platform: 'linux',
            protocolVersion: 1,
            clientVersion: 'v0.34.0',
          },
          {
            nodeId: 'n_curr',
            displayName: 'Current Box',
            online: true,
            platform: 'darwin',
            protocolVersion: 2,
            clientVersion: '0.36.0',
          },
          {
            nodeId: 'n_revoked',
            displayName: 'Old Revoked',
            online: false,
            status: 'REVOKED',
            platform: 'linux',
            protocolVersion: 1,
            clientVersion: '0.33.0',
          },
        ],
      });
    }
    return Response.json({
      ...opsBody([
        { id: 'live-1', pid: 42, state: 'READY', alive: true, version: 1 },
        { id: 'live-2', pid: 43, state: 'READY', alive: true, version: 2 },
      ]),
      runtime: { cliVersion: '0.35.0', hostCliVersion: '0.36.0' },
    });
  }, 'en');

  const oldVer = host.querySelector(
    '[data-testid="local-worker-node-version-n_old"]',
  );
  expect(oldVer?.textContent).toBe('v0.34.0');
  expect(oldVer?.getAttribute('title')).toContain('protocol v1');
  expect(oldVer?.getAttribute('title')).toContain('v0.36.0');
  expect(
    host.querySelector('[data-testid="local-worker-node-outdated-n_old"]')
      ?.textContent,
  ).toBe('Update recommended');
  expect(
    host.querySelector('[data-testid="local-worker-node-outdated-hint-n_old"]')
      ?.textContent,
  ).toContain('local Managed Agent v0.36.0');

  const currVer = host.querySelector(
    '[data-testid="local-worker-node-version-n_curr"]',
  );
  expect(currVer?.textContent).toBe('v0.36.0');
  expect(currVer?.getAttribute('title')).toBe('Worker v0.36.0 · protocol v2');
  expect(
    host.querySelector('[data-testid="local-worker-node-outdated-n_curr"]'),
  ).toBeNull();

  expect(
    host.querySelector('[data-testid="local-worker-node-version-n_revoked"]')
      ?.textContent,
  ).toBe('v0.33.0');
  expect(
    host.querySelector('[data-testid="local-worker-node-outdated-n_revoked"]'),
  ).toBeNull();
  expect(
    host.querySelector(
      '[data-testid="local-worker-node-outdated-hint-n_revoked"]',
    ),
  ).toBeNull();

  expect(host.textContent).toContain('record format v1');
  expect(host.textContent).toContain('cgroup v2 format');
});

it('localizes outdated worker badge and hint into Japanese without English leakage', async () => {
  await renderPage(async (path) => {
    if (path.startsWith('/v1/personal-workers/nodes')) {
      return Response.json({
        nodes: [
          {
            nodeId: 'n_ja',
            displayName: 'Mac Mini',
            online: true,
            platform: 'darwin',
            protocolVersion: 1,
            clientVersion: '0.34.0',
          },
        ],
      });
    }
    return Response.json({
      ...opsBody([]),
      runtime: { hostCliVersion: '0.36.0' },
    });
  }, 'ja');

  expect(
    host.querySelector('[data-testid="local-worker-node-outdated-n_ja"]')
      ?.textContent,
  ).toBe('アップデート推奨');
  expect(
    host.querySelector('[data-testid="local-worker-node-outdated-hint-n_ja"]')
      ?.textContent,
  ).toContain('プロトコル v1');
  expect(host.textContent).not.toContain('Update recommended');
});
