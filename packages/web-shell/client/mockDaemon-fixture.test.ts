import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it, vi } from 'vitest';
import type { FullConfig, Page } from '@playwright/test';
import type {
  DaemonGitRemoteInfo,
  DaemonSessionSummary,
  DaemonStandaloneSessionSummary,
} from '@qwen-code/sdk/daemon';
import globalSetup from './e2e/utils/global-setup';
import playwrightConfig from '../playwright.config';
import {
  createWebShellDaemonScenario,
  daemonUrlPattern,
  handleDaemonRoute,
  installMockDaemon,
  isDaemonPath,
} from './e2e/utils/mockDaemon';
import { makeSidebarSession } from './test/sidebarHarness';

// The e2e notification-path cases mutate scenario.sessions in place after
// install, and installMockDaemon keeps the scenario by reference so routes
// see those mutations. That is only safe if the factory does not alias the
// caller's fixture array — otherwise one case's mutation leaks into every
// later case sharing the fixture, in the same worker and across retries.
// e2e/** is excluded from vitest, so this contract is pinned here.
const goalSession = (): DaemonSessionSummary =>
  makeSidebarSession('fixture-session', {
    displayName: 'Fixture Session',
    goal: {
      status: 'active',
      objective: 'keep the loop running',
      updatedAt: '2026-11-17T00:00:00.000Z',
    },
  });

describe('createWebShellDaemonScenario fixture ownership', () => {
  it('does not hand back the caller array', () => {
    const fixture = [goalSession()];
    const scenario = createWebShellDaemonScenario({ sessions: fixture });
    expect(scenario.sessions).not.toBe(fixture);
    expect(scenario.sessions[0]).not.toBe(fixture[0]);
    // Identity alone survives a clone that drops rows: the sibling cases below
    // would throw on the missing element, but this one would stay green.
    expect(scenario.sessions).toEqual(fixture);
  });

  it('keeps an in-place mutation out of the caller fixture', () => {
    const fixture = [goalSession()];
    const scenario = createWebShellDaemonScenario({ sessions: fixture });

    scenario.sessions[0]!.goal = undefined;

    expect(scenario.sessions[0]!.goal).toBeUndefined();
    expect(fixture[0]!.goal).toMatchObject({ status: 'active' });
  });

  it('keeps a nested element mutation out of the caller fixture', () => {
    // Reassigning a top-level field cannot tell a deep clone from a per-element
    // shallow one: both give the scenario its own element object. Writing into
    // a nested object is what separates them, and `goal` is the field the e2e
    // goal path writes.
    const fixture = [goalSession()];
    const scenario = createWebShellDaemonScenario({ sessions: fixture });

    scenario.sessions[0]!.goal!.status = 'paused';

    expect(scenario.sessions[0]!.goal).toMatchObject({ status: 'paused' });
    expect(fixture[0]!.goal).toMatchObject({ status: 'active' });
  });

  it('keeps one scenario mutation out of a later scenario over the same fixture', () => {
    const fixture = [goalSession()];
    const first = createWebShellDaemonScenario({ sessions: fixture });
    const later = createWebShellDaemonScenario({ sessions: fixture });

    first.sessions[0]!.goal = undefined;

    expect(later.sessions[0]!.goal).toMatchObject({
      status: 'active',
      objective: 'keep the loop running',
    });
  });

  it('still exposes the scenario array by reference for post-install mutation', () => {
    const scenario = createWebShellDaemonScenario({
      sessions: [goalSession()],
    });
    const held = scenario.sessions;

    held[0]!.goal = { ...held[0]!.goal!, status: 'paused' };

    // Routes re-read scenario.sessions per request; the factory must not
    // snapshot or re-copy it on access, or the notification path breaks.
    expect(scenario.sessions).toBe(held);
    expect(scenario.sessions[0]!.goal).toMatchObject({ status: 'paused' });
  });

  it('does not hand back the caller standaloneSessions array', () => {
    // Array and element identity both decide whether a case's writes reach the
    // caller. The standalone create and patch routes only unshift and replace
    // whole elements, so array identity covers them; the element assertion is
    // for web-shell.standalone.spec.ts, which writes displayName into a found
    // summary in place. A shallow copy satisfies not.toBe(fixture) and
    // toEqual(fixture) alike, so only the element assertion catches it. A
    // populated fixture is what lets any of this be exercised — an empty one
    // would pass for any fresh empty array.
    const fixture: DaemonStandaloneSessionSummary[] = [
      {
        ...makeSidebarSession('standalone-fixture'),
        sourceType: 'standalone',
        context: { kind: 'standalone' },
      },
    ];
    const scenario = createWebShellDaemonScenario({
      standaloneSessions: fixture,
    });

    expect(scenario.standaloneSessions).not.toBe(fixture);
    expect(scenario.standaloneSessions[0]).not.toBe(fixture[0]);
    expect(scenario.standaloneSessions).toEqual(fixture);
  });

  it('does not hand back the caller gitRemotes array', () => {
    // materializeRemotes returns the array itself, and the add/remove routes
    // splice and push it, so identity decides whether those writes reach the
    // caller. The value assertion is what keeps an empty fixture meaning "no
    // remotes": identity alone is also satisfied by undefined, which would let
    // ??= seed the default origin row for a caller that asked for none.
    const fixture: DaemonGitRemoteInfo[] = [];
    const scenario = createWebShellDaemonScenario({ gitRemotes: fixture });

    expect(scenario.gitRemotes).not.toBe(fixture);
    expect(scenario.gitRemotes).toEqual([]);
  });

  it('keeps a goal-control write out of the caller goalsByWorkspace', () => {
    // The goal-control route takes an entry out of this map and assigns
    // wsEntry.snapshot, so the write lands inside the caller's object unless
    // the map is cloned. web-shell.goals-multi-workspace.spec.ts builds every
    // case from one module-level const, which is where that would leak.
    const fixture = {
      'ws-secondary': {
        sessionId: 'sess-secondary',
        snapshot: {
          v: 2 as const,
          activity: 'idle' as const,
          goal: null,
        },
      },
    };
    const scenario = createWebShellDaemonScenario({
      goalsByWorkspace: fixture,
    });

    expect(scenario.goalsByWorkspace).not.toBe(fixture);
    expect(scenario.goalsByWorkspace!['ws-secondary']).not.toBe(
      fixture['ws-secondary'],
    );
    expect(scenario.goalsByWorkspace).toEqual(fixture);

    scenario.goalsByWorkspace!['ws-secondary']!.snapshot = {
      v: 2,
      activity: 'running',
      goal: null,
    };

    expect(fixture['ws-secondary'].snapshot.activity).toBe('idle');
  });

  it('keeps a mid-turn message push out of the caller fixture', () => {
    const fixture = [{ messageId: 'seed', text: 'seed text' }];
    const scenario = createWebShellDaemonScenario({
      midTurnMessages: fixture,
    });

    scenario.midTurnMessages.push({ messageId: 'sent', text: 'sent text' });

    expect(scenario.midTurnMessages).toHaveLength(2);
    expect(fixture).toEqual([{ messageId: 'seed', text: 'seed text' }]);
  });
});

describe('mock daemon POST /session startupConfig validation', () => {
  it('does not apply startupConfig or persist reasoning when workspace validation rejects the create', async () => {
    const scenario = createWebShellDaemonScenario({
      currentModel: 'qwen-test',
      state: {
        configOptions: [
          {
            id: 'reasoning_effort',
            name: 'Reasoning effort',
            type: 'select',
            currentValue: 'xhigh',
            options: [
              { value: 'xhigh', name: 'Extra high' },
              { value: 'medium', name: 'Medium' },
            ],
          },
        ],
      },
    });
    const before = {
      currentModel: scenario.currentModel,
      state: structuredClone(scenario.state),
      providers: structuredClone(scenario.providers),
      savedReasoningDefault: scenario.savedReasoningDefault,
      allocatedSessions: scenario.allocatedSessions.length,
    };
    let response: { status?: number; body?: string } | undefined;
    const route = {
      fulfill: async (fulfilled: { status?: number; body?: string }) => {
        response = fulfilled;
      },
    } as unknown as Parameters<typeof handleDaemonRoute>[0];

    await handleDaemonRoute(route, 'POST', '/session', scenario, {
      cwd: '/unregistered-workspace',
      startupConfig: {
        modelServiceId: 'qwen-test-alt',
        reasoningEffort: 'medium',
      },
      persistReasoningPreference: true,
    });

    expect(response?.status).toBe(400);
    expect(JSON.parse(response?.body ?? 'null')).toMatchObject({
      code: 'workspace_mismatch',
    });
    expect(scenario.currentModel).toBe(before.currentModel);
    expect(scenario.state).toEqual(before.state);
    expect(scenario.providers).toEqual(before.providers);
    expect(scenario.savedReasoningDefault).toBe(before.savedReasoningDefault);
    expect(scenario.allocatedSessions).toHaveLength(before.allocatedSessions);
  });

  it('does not apply startupConfig or persist reasoning when the workspace is untrusted', async () => {
    const scenario = createWebShellDaemonScenario({
      currentModel: 'qwen-test',
      state: {
        configOptions: [
          {
            id: 'reasoning_effort',
            name: 'Reasoning effort',
            type: 'select',
            currentValue: 'xhigh',
            options: [
              { value: 'xhigh', name: 'Extra high' },
              { value: 'medium', name: 'Medium' },
            ],
          },
        ],
      },
      capabilities: {
        workspaces: [
          {
            id: 'primary',
            cwd: '/tmp/qwen-web-shell-e2e',
            primary: true,
            trusted: true,
          },
          {
            id: 'untrusted',
            cwd: '/untrusted-workspace',
            primary: false,
            trusted: false,
          },
        ],
      },
    });
    const before = {
      currentModel: scenario.currentModel,
      state: structuredClone(scenario.state),
      providers: structuredClone(scenario.providers),
      savedReasoningDefault: scenario.savedReasoningDefault,
      allocatedSessions: scenario.allocatedSessions.length,
    };
    let response: { status?: number; body?: string } | undefined;
    const route = {
      fulfill: async (fulfilled: { status?: number; body?: string }) => {
        response = fulfilled;
      },
    } as unknown as Parameters<typeof handleDaemonRoute>[0];

    await handleDaemonRoute(route, 'POST', '/session', scenario, {
      cwd: '/untrusted-workspace',
      startupConfig: {
        modelServiceId: 'qwen-test-alt',
        reasoningEffort: 'medium',
      },
      persistReasoningPreference: true,
    });

    expect(response?.status).toBe(403);
    expect(JSON.parse(response?.body ?? 'null')).toMatchObject({
      code: 'untrusted_workspace',
    });
    expect(scenario.currentModel).toBe(before.currentModel);
    expect(scenario.state).toEqual(before.state);
    expect(scenario.providers).toEqual(before.providers);
    expect(scenario.savedReasoningDefault).toBe(before.savedReasoningDefault);
    expect(scenario.allocatedSessions).toHaveLength(before.allocatedSessions);
  });
});

describe('mockDaemon route scoping and reinstall cleanup', () => {
  const origin = 'http://127.0.0.1:5174';
  const pattern = daemonUrlPattern(origin);

  const daemonPaths = [
    '/health',
    '/daemon/status',
    '/daemon/inbox/agent/status',
    '/daemon/inbox/agent/cases',
    '/capabilities',
    '/workspace-order',
    '/brand',
    '/auth/subscription',
    '/workspace/models',
    '/workspace/settings',
    '/workspace/hooks',
    '/workspace/providers',
    '/workspace/skills',
    '/workspace/tools',
    '/workspace/extensions',
    '/workspace/extensions/operations',
    '/workspace/extensions/check-updates',
    '/workspace/mcp',
    '/workspace/mcp/srv-1/tools',
    '/workspace/mcp/srv-1/resources/',
    '/workspace/voice',
    '/workspace-path-suggestions',
    '/remote-workspace-path-suggestions',
    '/remote-workspaces',
    '/workspaces',
    '/workspaces/%2Ftmp%2Frepo/settings',
    '/workspaces/%2Ftmp%2Frepo/settings/vision-bridge',
    '/workspaces/%2Ftmp%2Frepo/voice/',
    '/workspaces/%2Ftmp%2Frepo/providers',
    '/workspaces/%2Ftmp%2Frepo/skills',
    '/workspaces/%2Ftmp%2Frepo/mcp',
    '/workspaces/%2Ftmp%2Frepo/extensions',
    '/workspaces/%2Ftmp%2Frepo/memory',
    '/workspaces/%2Ftmp%2Frepo/hooks',
    '/workspaces/%2Ftmp%2Frepo/open',
    '/workspaces/%2Ftmp%2Frepo/channel-types',
    '/workspaces/%2Ftmp%2Frepo/channels',
    '/workspaces/%2Ftmp%2Frepo/channels/bot-1',
    '/workspaces/%2Ftmp%2Frepo/channels/bot-1/pairing-requests',
    '/workspaces/%2Ftmp%2Frepo/channels/bot-1/pairing-requests/approve',
    '/workspaces/%2Ftmp%2Frepo/channels/bot-1/pairing-approvals',
    '/workspaces/%2Ftmp%2Frepo/sessions',
    '/workspaces/%2Ftmp%2Frepo/sessions/live-state',
    '/workspaces/%2Ftmp%2Frepo/sessions/search',
    '/workspaces/%2Ftmp%2Frepo/session-groups',
    '/workspaces/%2Ftmp%2Frepo/goals',
    '/workspaces/%2Ftmp%2Frepo/session/s-1/metadata',
    '/workspaces/%2Ftmp%2Frepo/git',
    '/workspaces/%2Ftmp%2Frepo/git/branches',
    '/workspaces/%2Ftmp%2Frepo/git/remote/remove',
    '/workspaces/%2Ftmp%2Frepo/github/prs',
    '/workspaces/%2Ftmp%2Frepo/github/prs/resolve',
    '/workspaces/%2Ftmp%2Frepo/github/prs/create',
    '/workspaces/%2Ftmp%2Frepo/github/default-branch',
    '/workspace/%2Ftmp%2Frepo/sessions',
    '/workspace/%2Ftmp%2Frepo/sessions/search',
    '/workspace/%2Ftmp%2Frepo/session-groups',
    '/workspace/git/branches',
    '/workspace/github/prs/create',
    '/workspace/github/default-branch',
    '/session',
    '/standalone/sessions',
    '/standalone/sessions/st-1',
    '/standalone/sessions/st-1/load',
    '/standalone/sessions/st-1/repair-directory',
    '/goals',
    '/file',
    '/file/',
    '/permission/perm-1',
    '/session/s-1/metadata',
    '/session/s-1/artifacts',
    '/session/s-1/transcript',
    '/session/s-1/pending-prompts',
    '/session/s-1/pending-prompts/p-1',
    '/session/s-1/goal',
    '/session/s-1/status',
    '/session/s-1/stats',
    '/session/s-1/tasks',
    '/session/s-1/saved-workflows/wf-1',
    '/session/s-1/mid-turn-message',
    '/session/s-1/mid-turn-messages',
    '/session/s-1/mid-turn-messages/m-1',
    '/session/s-1/btw/stream',
    '/session/s-1/btw/stream/b-1',
    '/session/s-1/load',
    '/session/s-1/resume',
    '/session/s-1/branch',
    '/session/s-1/prompt',
    '/session/s-1/permission/perm-1',
    '/session/s-1/context',
    '/session/s-1/context-usage',
    '/session/s-1/supported-commands',
    '/session/s-1/events',
    '/session/s-1/model',
    '/session/s-1/config-option',
    '/session/s-1/approval-mode',
    '/session/s-1/heartbeat',
    '/session/s-1/cancel',
    '/session/s-1/detach',
    '/session/s-1/btw',
    '/session/s-1/generate',
  ];

  const nonDaemonUrls = [
    `${origin}/`,
    `${origin}/main.tsx`,
    `${origin}/App.tsx`,
    `${origin}/brandContext.ts`,
    `${origin}/daemon/chat-controller.ts`,
    `${origin}/components/messages/ToolGroup.tsx`,
    `${origin}/@fs/tmp/node_modules/react.js`,
    `${origin}/node_modules/.vite/deps/react.js?v=123`,
    `${origin}/e2e/composer-layout-harness.html?sessionId=s-1`,
    `${origin}/session/followup-a?lang=en`,
    `${origin}/session/followup-a?next=/status`,
    `${origin}/workspace/foo?next=/sessions/search`,
    `${origin}/workspace/foo/sessions/live-state`,
    `${origin}/standalone/sessions/`,
    `${origin}/workspace/extensions/`,
    'http://127.0.0.1:4171/daemon/status',
    'http://127x0x0x1:5174/health',
  ];

  it('matches every daemon endpoint with or without query strings', () => {
    expect(daemonPaths.filter((path) => !isDaemonPath(path))).toEqual([]);
    expect(
      daemonPaths.filter((path) => !pattern.test(`${origin}${path}`)),
    ).toEqual([]);
    expect(
      daemonPaths.filter((path) => !pattern.test(`${origin}${path}?v=1`)),
    ).toEqual([]);
  });

  it('leaves Vite modules, SPA document routes, query-smuggled paths, and foreign origins unmatched', () => {
    expect(nonDaemonUrls.filter((url) => pattern.test(url))).toEqual([]);
    const sameOriginNonDaemonPaths = nonDaemonUrls
      .filter((url) => url.startsWith(`${origin}/`))
      .map((url) => new URL(url).pathname);
    expect(
      sameOriginNonDaemonPaths.filter((path) => isDaemonPath(path)),
    ).toEqual([]);
    expect(isDaemonPath('/workspaces/%ZZ/sessions')).toBe(false);
    expect(isDaemonPath('/workspace/foo/sessions/live-state')).toBe(false);
  });

  it('replaces the previous route and reuses SSE init script when reinstalled on the same origin', async () => {
    const calls: string[] = [];
    const routes: Array<{ url: unknown; handler: unknown }> = [];
    const addInitScript = vi.fn(async () => {
      calls.push('addInitScript');
    });
    const route = vi.fn(async (url: unknown, handler: unknown) => {
      calls.push('route');
      routes.push({ url, handler });
    });
    const unroute = vi.fn(async (url: unknown, handler: unknown) => {
      calls.push('unroute');
      const idx = routes.findIndex(
        (entry) => entry.url === url && entry.handler === handler,
      );
      if (idx >= 0) routes.splice(idx, 1);
    });
    const page = {
      on: vi.fn(),
      addInitScript,
      route,
      unroute,
      mainFrame: vi.fn(),
    } as unknown as Page;

    await installMockDaemon(page, createWebShellDaemonScenario(), {
      baseURL: origin,
    });
    expect(routes).toHaveLength(1);
    expect(routes[0]!.url).toBeInstanceOf(RegExp);
    const firstHandler = routes[0]!.handler;

    await installMockDaemon(page, createWebShellDaemonScenario(), {
      baseURL: origin,
    });
    expect(routes).toHaveLength(1);
    expect(routes[0]!.handler).not.toBe(firstHandler);
    expect(unroute).toHaveBeenCalledTimes(1);
    expect(addInitScript).toHaveBeenCalledTimes(1);
    // Register replacement before unrouting the prior handler so in-flight
    // daemon requests never see an unmocked gap.
    expect(calls).toEqual(['addInitScript', 'route', 'route', 'unroute']);

    await installMockDaemon(page, createWebShellDaemonScenario(), {
      baseURL: 'http://127.0.0.1:4171',
    });
    expect(routes).toHaveLength(2);
    expect(unroute).toHaveBeenCalledTimes(1);
    expect(addInitScript).toHaveBeenCalledTimes(2);
  });

  it('answers GET /session/:id/context-usage with a valid JSON payload by default', async () => {
    let handler:
      | ((route: {
          request: () => {
            url: () => string;
            method: () => string;
            headers: () => Record<string, string>;
            postData: () => string | null;
          };
          fulfill: (response: {
            status?: number;
            contentType?: string;
            body?: string;
          }) => Promise<void>;
          fallback: () => Promise<void>;
        }) => Promise<void>)
      | undefined;
    const page = {
      on: vi.fn(),
      addInitScript: vi.fn(async () => {}),
      route: vi.fn(async (_url: unknown, fn: typeof handler) => {
        handler = fn;
      }),
      unroute: vi.fn(async () => {}),
      mainFrame: vi.fn(),
    } as unknown as Page;

    const scenario = createWebShellDaemonScenario();
    await installMockDaemon(page, scenario, { baseURL: origin });
    expect(handler).toBeTypeOf('function');

    const fulfilled: Array<{
      status?: number;
      contentType?: string;
      body?: string;
    }> = [];
    const fallback = vi.fn(async () => {});
    await handler!({
      request: () => ({
        url: () =>
          `${origin}/session/${scenario.sessionId}/context-usage?detail=true`,
        method: () => 'GET',
        headers: () => ({}),
        postData: () => null,
      }),
      fulfill: async (response) => {
        fulfilled.push(response);
      },
      fallback,
    });

    expect(fallback).not.toHaveBeenCalled();
    expect(fulfilled).toHaveLength(1);
    expect(fulfilled[0]?.status).toBe(200);
    expect(JSON.parse(fulfilled[0]!.body!)).toEqual({
      v: 1,
      sessionId: scenario.sessionId,
      workspaceCwd: scenario.workspaceCwd,
      formattedText: '',
      usage: {
        modelName: 'Qwen Test',
        totalTokens: 0,
        contextWindowSize: 32_768,
        breakdown: {
          systemPrompt: 0,
          builtinTools: 0,
          mcpTools: 0,
          memoryFiles: 0,
          skills: 0,
          messages: 0,
          freeSpace: 32_768,
          autocompactBuffer: 0,
        },
        builtinTools: [],
        mcpTools: [],
        memoryFiles: [],
        skills: [],
        showDetails: true,
      },
    });
  });
});

describe('globalSetup Vite dev-server warmup', () => {
  async function withStubServer(
    handler: http.RequestListener,
    run: (baseURL: string) => Promise<void>,
  ): Promise<void> {
    const server = http.createServer(handler);
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', () => resolve()),
    );
    const { port } = server.address() as AddressInfo;
    try {
      await run(`http://127.0.0.1:${port}`);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }

  function makeConfig(baseURL: string): FullConfig {
    return { projects: [{ use: { baseURL } }] } as unknown as FullConfig;
  }

  it('warms transitive static Vite modules while skipping Vite client, pre-bundled dep internals, and non-module paths', async () => {
    const seen: string[] = [];
    const fsDepPath =
      '/@fs/repo/packages/web-shell/node_modules/.vite/deps/react.js?v=abc';
    const bareDepPath = '/node_modules/.vite/deps/bare.js?v=abc';
    const modules: Record<string, string> = {
      '/main.tsx': [
        'import "/@vite/client";',
        'import "/styles/globals.css";',
        'import { App } from "/App.tsx";',
      ].join('\n'),
      '/App.tsx': [
        `import "${fsDepPath}";`,
        `import "${bareDepPath}";`,
        'import { leaf } from "/components/Leaf.tsx";',
        'const doc = `load from "/daemon/status", import "/health", import "//external.invalid/evil.js"`;',
      ].join('\n'),
      '/styles/globals.css': 'export default "";',
      '/components/Leaf.tsx': 'export const leaf = 1;',
      [fsDepPath]: 'import "/should-not-crawl-inside-fs-dep.ts";',
      [bareDepPath]: 'import "/should-not-crawl-inside-bare-dep.ts";',
    };

    await withStubServer(
      (req, res) => {
        const url = req.url ?? '/';
        seen.push(url);
        const body = modules[url];
        if (body !== undefined) {
          res.writeHead(200, {
            'content-type': 'text/javascript; charset=utf-8',
          });
          res.end(body);
          return;
        }
        res.writeHead(404, { 'content-type': 'text/plain' });
        res.end('not found');
      },
      async (baseURL) => {
        await globalSetup(makeConfig(baseURL));
      },
    );

    expect(seen).toContain('/main.tsx');
    expect(seen).toContain('/App.tsx');
    expect(seen).toContain('/styles/globals.css');
    expect(seen).toContain('/components/Leaf.tsx');
    expect(seen).toContain(fsDepPath);
    expect(seen).toContain(bareDepPath);
    expect(seen).not.toContain('/@vite/client');
    expect(seen).not.toContain('/daemon/status');
    expect(seen).not.toContain('/health');
    expect(seen).not.toContain('//external.invalid/evil.js');
    expect(seen).not.toContain('/should-not-crawl-inside-fs-dep.ts');
    expect(seen).not.toContain('/should-not-crawl-inside-bare-dep.ts');
  });

  it('caps crawled modules at MAX_WARMUP_MODULES', async () => {
    const seen: string[] = [];
    const manyImports = Array.from(
      { length: 2_050 },
      (_, i) => `import "/m/${i}.ts";`,
    ).join('\n');

    await withStubServer(
      (req, res) => {
        const url = req.url ?? '/';
        seen.push(url);
        res.writeHead(200, {
          'content-type': 'text/javascript; charset=utf-8',
        });
        res.end(url === '/App.tsx' ? manyImports : 'export {};');
      },
      async (baseURL) => {
        await globalSetup(makeConfig(baseURL));
      },
    );

    expect(seen).toHaveLength(2_000);
  });

  it('stops cleanly when pointed at a preview server that answers with HTML', async () => {
    const seen: string[] = [];
    await withStubServer(
      (req, res) => {
        seen.push(req.url ?? '/');
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end('<!doctype html><script>import "/ignored.ts";</script>');
      },
      async (baseURL) => {
        await globalSetup(makeConfig(baseURL));
      },
    );

    expect(seen.sort()).toEqual(['/App.tsx', '/main.tsx']);
  });

  it('wires globalSetup and on-first-retry video in playwright.config.ts', () => {
    expect(playwrightConfig.globalSetup).toBe(
      './client/e2e/utils/global-setup.ts',
    );
    expect(playwrightConfig.use?.video).toBe('on-first-retry');
  });
});

describe('mock daemon startup reasoning validation and effective reasoning', () => {
  const qwenReasoningOptions = (currentValue = 'xhigh') => [
    {
      id: 'reasoning_effort',
      name: 'Reasoning effort',
      type: 'select',
      currentValue,
      options: [
        { value: 'none', name: 'Thinking off' },
        { value: 'low', name: 'Low' },
        { value: 'medium', name: 'Medium' },
        { value: 'xhigh', name: 'Extra high' },
      ],
      _meta: { 'qwenCode/reasoning': { defaultEffort: 'xhigh' } },
    },
  ];

  async function postSession(scenario: unknown, body: unknown) {
    let response: { status?: number; body?: string } | undefined;
    const route = {
      fulfill: async (fulfilled: { status?: number; body?: string }) => {
        response = fulfilled;
      },
    } as unknown as Parameters<typeof handleDaemonRoute>[0];
    await handleDaemonRoute(
      route,
      'POST',
      '/session',
      scenario as Parameters<typeof handleDaemonRoute>[3],
      body,
    );
    return response;
  }

  it('rejects a startup reasoning effort the selected model does not offer', async () => {
    const scenario = createWebShellDaemonScenario({
      currentModel: 'qwen3.8-max',
      state: { configOptions: qwenReasoningOptions() },
    });
    const before = structuredClone(scenario.state.configOptions);

    const response = await postSession(scenario, {
      cwd: scenario.workspaceCwd,
      startupConfig: {
        modelServiceId: 'qwen3.8-max',
        reasoningEffort: 'max',
      },
    });

    expect(response?.status).toBe(400);
    expect(scenario.state.configOptions).toEqual(before);
  });

  it('derives effectiveReasoning from the resolved default effort', async () => {
    const scenario = createWebShellDaemonScenario({
      currentModel: 'qwen3.8-max',
      state: { configOptions: qwenReasoningOptions('low') },
    });

    const response = await postSession(scenario, {
      cwd: scenario.workspaceCwd,
      startupConfig: {
        modelServiceId: 'qwen3.8-max',
        reasoningEffort: 'default',
      },
    });

    expect(response?.status).toBe(200);
    expect(
      JSON.parse(response?.body ?? 'null').startupConfigApplied,
    ).toMatchObject({
      reasoningEffort: 'default',
      effectiveReasoning: { state: 'enabled', effort: 'xhigh' },
    });
  });

  it('updates a provider reasoning option before deriving effectiveReasoning', async () => {
    const scenario = createWebShellDaemonScenario({
      currentModel: 'qwen3.8-max',
    });
    delete (scenario.state as { configOptions?: unknown }).configOptions;
    (
      scenario.providers.providers[0].models[0] as unknown as Record<
        string,
        unknown
      >
    ).configOptions = qwenReasoningOptions('xhigh');

    const response = await postSession(scenario, {
      cwd: scenario.workspaceCwd,
      startupConfig: {
        modelServiceId: 'qwen3.8-max',
        reasoningEffort: 'medium',
      },
    });

    expect(response?.status).toBe(200);
    expect(
      JSON.parse(response?.body ?? 'null').startupConfigApplied,
    ).toMatchObject({
      reasoningEffort: 'medium',
      effectiveReasoning: { state: 'enabled', effort: 'medium' },
    });
  });

  it('reports toggle-only default reasoning as enabled', async () => {
    const scenario = createWebShellDaemonScenario({
      currentModel: 'qwen-toggle',
      state: {
        configOptions: [
          {
            id: 'reasoning_effort',
            name: 'Reasoning effort',
            type: 'select',
            currentValue: 'default',
            options: [
              { value: 'none', name: 'Thinking off' },
              { value: 'default', name: 'Thinking on' },
            ],
            _meta: { 'qwenCode/reasoning': { toggleOnly: true } },
          },
        ],
      },
    });

    const response = await postSession(scenario, {
      cwd: scenario.workspaceCwd,
      startupConfig: {
        modelServiceId: 'qwen-toggle',
        reasoningEffort: 'default',
      },
    });

    expect(response?.status).toBe(200);
    expect(
      JSON.parse(response?.body ?? 'null').startupConfigApplied,
    ).toMatchObject({
      reasoningEffort: 'default',
      effectiveReasoning: { state: 'enabled' },
    });
  });
});
