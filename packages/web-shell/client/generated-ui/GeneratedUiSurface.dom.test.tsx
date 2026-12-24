// @vitest-environment jsdom
import { act, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { I18nProvider } from '../i18n';
import {
  McpAppGeneratedUiContext,
  McpAppHostContext,
  McpAppMessagesContext,
  McpAppModelContextContext,
  McpAppReadOnlyContext,
  McpAppSessionContext,
  McpAppToolsContext,
} from '../mcpAppHostContext';
import { GeneratedUiSurface } from './GeneratedUiSurface';

const bridges = vi.hoisted(() => {
  class Bridge {
    constructor(
      _client: unknown,
      _info: unknown,
      readonly capabilities: unknown,
    ) {
      instances.push(this);
    }
    onsandboxready?: () => void;
    oninitialized?: () => void;
    setHostContext = vi.fn();
    connect = vi.fn().mockResolvedValue(undefined);
    close = vi.fn().mockResolvedValue(undefined);
    teardownResource = vi.fn().mockResolvedValue(undefined);
    sendSandboxResourceReady = vi.fn().mockResolvedValue(undefined);
    sendToolInput = vi.fn().mockResolvedValue(undefined);
    sendToolResult = vi.fn().mockResolvedValue(undefined);
  }
  const instances: Bridge[] = [];
  return { Bridge, instances };
});
vi.mock('@modelcontextprotocol/ext-apps/app-bridge', () => ({
  AppBridge: bridges.Bridge,
  PostMessageTransport: class {},
}));

const host = {
  scopeId: 'page-a',
  appHtml: '<main>Bundled App</main>',
  baseUrl: 'http://127.0.0.1:5123',
};
const view = {
  scopeId: host.scopeId,
  result: {
    content: [{ type: 'text' as const, text: 'Raw result' }],
    structuredContent: { title: 'Bill', summary: 'Each pays 154.' },
    _meta: {
      'qwen/generated-ui': {
        cardId: 'gc_aaaaaaaaaaaaaaaaaaaaaa',
        html: '<input>',
      },
    },
  },
};
const ready = { status: 'ready', view } as const;
const stale = { status: 'unavailable', view } as const;
let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  bridges.instances.length = 0;
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

function render(
  analysis: ComponentProps<typeof GeneratedUiSurface>['analysis'],
  pageHost: typeof host | null = host,
  readOnly = false,
) {
  act(() =>
    root.render(
      <I18nProvider language="en">
        <McpAppReadOnlyContext.Provider value={readOnly}>
          <GeneratedUiSurface host={pageHost} analysis={analysis} />
        </McpAppReadOnlyContext.Provider>
      </I18nProvider>,
    ),
  );
}

it('keeps model data out of the bootstrap and grants no surrounding chat capabilities or handlers', async () => {
  const sessionId = 'live';
  const result = {
    ...view.result,
    html: 'not bootstrap',
    csp: { connectDomains: ['https://example.com'] },
  };
  await act(async () =>
    root.render(
      <McpAppHostContext.Provider value="http://127.0.0.1:4444">
        <McpAppSessionContext.Provider value={sessionId}>
          <McpAppGeneratedUiContext.Provider
            value={{ sessionId, status: { version: 1, enabled: true } }}
          >
            <McpAppMessagesContext.Provider
              value={{ sessionId, requestMessage: vi.fn() }}
            >
              <McpAppToolsContext.Provider
                value={{
                  sessionId,
                  callTool: vi.fn(),
                  viewState: { get: vi.fn(), set: vi.fn() },
                }}
              >
                <McpAppModelContextContext.Provider
                  value={{ sessionId, attach: vi.fn() }}
                >
                  <GeneratedUiSurface
                    host={host}
                    analysis={{ status: 'ready', view: { ...view, result } }}
                  />
                </McpAppModelContextContext.Provider>
              </McpAppToolsContext.Provider>
            </McpAppMessagesContext.Provider>
          </McpAppGeneratedUiContext.Provider>
        </McpAppSessionContext.Provider>
      </McpAppHostContext.Provider>,
    ),
  );
  const [bridge] = bridges.instances;
  expect(container.querySelector('iframe')?.src).toContain(host.baseUrl);
  const csp = {
    connectDomains: [],
    resourceDomains: [],
    frameDomains: [],
    baseUriDomains: [],
  };
  expect(bridge.capabilities).toEqual({ sandbox: { csp } });
  await act(async () => {
    bridge.onsandboxready!();
    bridge.oninitialized!();
  });
  expect(bridge.sendSandboxResourceReady).toHaveBeenCalledWith({
    html: host.appHtml,
    csp,
  });
  expect(bridge.sendToolResult).toHaveBeenCalledWith(result);
  for (const method of [
    'oncalltool',
    'onmessage',
    'onupdatemodelcontext',
    'ondownloadfile',
    'fallbackRequestHandler',
  ]) {
    expect(Reflect.get(bridge, method)).toBeUndefined();
  }
});

it('does not start a frame on first failure or share the old result across scopes', () => {
  render({ status: 'unavailable' });
  expect(container.textContent).toContain('Try again later');
  expect(bridges.instances).toHaveLength(0);
  render(ready);
  const frame = container.querySelector('iframe');
  expect(frame).not.toBeNull();
  render({ status: 'unavailable', view: structuredClone(view) });
  expect(container.querySelector('iframe')).toBe(frame);
  expect(container.textContent).toContain('previous result');
  expect(bridges.instances).toHaveLength(1);
  render(stale, { ...host, scopeId: 'page-b' });
  expect(bridges.instances[0].close).toHaveBeenCalledOnce();
  expect(container.querySelector('iframe')).toBeNull();
  expect(container.textContent).toBe(
    'The model service is unavailable. Try again later.',
  );
  render(stale, null);
  expect(container.textContent).toBe('');
  render(stale, host, true);
  expect(container.textContent).toBe('');
  vi.stubEnv('MODE', 'transcript');
  render(ready);
  expect(container.textContent).toBe('');
  expect(bridges.instances).toHaveLength(1);
});

it('closes a failed data-sandbox frame and ignores its late handshake without restarting the view', async () => {
  render(ready, { ...host, baseUrl: 'https://daemon.example' });
  const [bridge] = bridges.instances;
  const frame = container.querySelector('iframe')!;
  await act(async () => {
    await Promise.resolve();
  });
  expect(frame.src).toContain('mode=data');
  await act(async () => {
    frame.dispatchEvent(new Event('error'));
    bridge.onsandboxready!();
    bridge.oninitialized!();
  });
  expect(bridge.close).toHaveBeenCalledOnce();
  expect(bridge.sendSandboxResourceReady).not.toHaveBeenCalled();
  expect(bridge.sendToolResult).not.toHaveBeenCalled();
  expect(frame.getAttribute('src')).toBeNull();
  expect(container.textContent).toBe('Bill\nEach pays 154.');
});

it('falls back to a data sandbox when the loopback frame reports a load error', async () => {
  render(ready);
  const [first] = bridges.instances;
  const frame = container.querySelector('iframe')!;
  await act(async () => {
    await Promise.resolve();
  });
  expect(frame.src).not.toContain('mode=data');
  await act(async () => {
    frame.dispatchEvent(new Event('error'));
    first.onsandboxready!();
    first.oninitialized!();
    await Promise.resolve();
  });
  expect(first.sendSandboxResourceReady).not.toHaveBeenCalled();
  expect(first.sendToolInput).not.toHaveBeenCalled();
  expect(first.close).toHaveBeenCalledOnce();
  expect(bridges.instances).toHaveLength(2);
  expect(container.querySelector('iframe')?.src).toContain('mode=data');
  expect(container.querySelector('[role="status"]')).not.toBeNull();
});

it('shows only the summary for a missing runtime or a failed handoff, even when generation is offline', async () => {
  render(ready, { ...host, appHtml: '' });
  expect(bridges.instances).toHaveLength(0);
  expect(container.textContent).toBe('Bill\nEach pays 154.');
  render({
    status: 'unavailable',
    view: { ...view, result: { ...view.result, _meta: {} } },
  });
  expect(bridges.instances).toHaveLength(0);
  expect(container.textContent).toContain('Bill\nEach pays 154.');
  render(stale);
  const [bridge] = bridges.instances;
  bridge.sendToolResult.mockRejectedValueOnce(new Error('handoff'));
  await act(async () => {
    bridge.onsandboxready!();
    bridge.oninitialized!();
  });
  expect(bridge.close).toHaveBeenCalledOnce();
  expect(container.querySelector('iframe')?.getAttribute('src')).toBeNull();
  expect(container.textContent).toContain('previous result');
  expect(container.textContent).toContain('Bill\nEach pays 154.');
  expect(container.textContent).not.toContain('Raw result');
});
