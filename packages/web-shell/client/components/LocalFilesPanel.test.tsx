/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  I18nProvider,
  WEB_SHELL_LANGUAGES,
  getTranslator,
  type WebShellLanguage,
} from '../i18n';
import type { LocalFilesStatus } from '../local-files/useLocalFilesBridge';
import {
  LocalFilesPanel,
  getLocalFilesTooltip,
  type LocalFilesPanelProps,
} from './LocalFilesPanel';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let container: HTMLDivElement | null = null;
let root: Root | null = null;

interface Handlers {
  onConnect: () => void;
  onDisconnect: () => void;
  onOpenInNewTab: () => void;
}

function mount(
  status: LocalFilesStatus,
  language: 'en' | 'zh-CN' = 'en',
): Handlers {
  const handlers: Handlers = {
    onConnect: vi.fn(),
    onDisconnect: vi.fn(),
    onOpenInNewTab: vi.fn(),
  };
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(
      <I18nProvider language={language}>
        <LocalFilesPanel status={status} {...handlers} />
      </I18nProvider>,
    );
  });
  return handlers;
}

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  vi.unstubAllGlobals();
});

function text(): string {
  return container?.textContent ?? '';
}

function buttons(): HTMLButtonElement[] {
  return Array.from(container?.querySelectorAll('button') ?? []);
}

function buttonByLabel(label: string): HTMLButtonElement | undefined {
  return buttons().find((button) => button.textContent?.trim() === label);
}

describe('LocalFilesPanel degradation matrix', () => {
  it('explains an insecure origin and offers no connect path', () => {
    mount({ phase: 'unavailable', blocker: 'insecure-context' });
    expect(text()).toContain('not a secure context');
    expect(text()).toContain('SSH');
    expect(buttonByLabel('Connect a directory…')).toBeUndefined();
    expect(buttons()).toHaveLength(0);
  });

  it('offers to open a top-level tab when framed cross-origin', () => {
    const handlers = mount({
      phase: 'unavailable',
      blocker: 'cross-origin-frame',
    });
    expect(text()).toContain('cross-origin frame');
    const open = buttonByLabel('Open in a new tab');
    expect(open).toBeDefined();
    act(() => {
      open!.click();
    });
    expect(handlers.onOpenInNewTab).toHaveBeenCalledOnce();
  });

  it('names the browser requirement when the picker is missing', () => {
    mount({ phase: 'unavailable', blocker: 'unsupported-browser' });
    expect(text()).toContain('File System Access API');
    expect(text()).toContain('Chrome or Edge');
  });

  it('never renders a raw i18n key in Chinese', () => {
    mount({ phase: 'unavailable', blocker: 'insecure-context' }, 'zh-CN');
    // Messages is Record<string, MessageValue>, so a missing zh key falls back
    // to the raw key rather than failing — only rendering catches it.
    expect(text()).not.toContain('localFiles.');
    expect(text()).toContain('安全上下文');
    expect(text()).toContain('当前环境不可用');
  });

  // A missing zh key degrades silently to the EN string (messages[key] ??
  // EN[key] ?? key), and nothing in the type system enforces that EN and ZH
  // stay in sync — so every state this panel can render is checked in
  // Chinese against its actual zh string.
  it.each<[string, LocalFilesStatus, string[]]>([
    ['idle', { phase: 'idle', blocker: null }, ['未连接']],
    [
      'needs-gesture',
      { phase: 'needs-gesture', blocker: null, rootName: 'd' },
      ['需要重新连接'],
    ],
    [
      'needs-session',
      { phase: 'needs-session', blocker: null, rootName: 'd' },
      ['等待会话'],
    ],
    [
      'held-elsewhere',
      { phase: 'held-elsewhere', blocker: null },
      ['已在其他标签页连接'],
    ],
    ['connecting', { phase: 'connecting', blocker: null }, ['连接中']],
    ['registering', { phase: 'registering', blocker: null }, ['注册中']],
    [
      'reconnecting',
      { phase: 'reconnecting', blocker: null, message: 'x' },
      ['重连中'],
    ],
    [
      'connected',
      { phase: 'connected', blocker: null, rootName: 'd', toolCount: 4 },
      ['已连接'],
    ],
    [
      'failed',
      { phase: 'failed', blocker: null, message: 'boom' },
      ['连接失败'],
    ],
    [
      'unavailable/insecure',
      { phase: 'unavailable', blocker: 'insecure-context' },
      ['安全上下文'],
    ],
    [
      'unavailable/cross-origin',
      { phase: 'unavailable', blocker: 'cross-origin-frame' },
      ['跨源 iframe'],
    ],
    [
      'unavailable/unsupported',
      { phase: 'unavailable', blocker: 'unsupported-browser' },
      ['当前浏览器没有'],
    ],
    [
      'unavailable/workspace-ineligible',
      { phase: 'unavailable', blocker: 'workspace-ineligible' },
      ['该会话的工作区不能托管本地目录'],
    ],
    [
      'unavailable/workspace-resolving',
      { phase: 'unavailable', blocker: 'workspace-resolving' },
      // Every string this render emits, including the transient status
      // line: t() falls back to English silently, so the blocker sentence
      // alone would pass with a half-English panel.
      ['尚不能确定该会话所属的工作区', '解析中…'],
    ],
    [
      'unavailable/unsupported-daemon',
      { phase: 'unavailable', blocker: 'unsupported-daemon' },
      ['该 daemon 未启用客户端文件桥'],
    ],
  ])('renders %s fully translated', (_label, status, zh) => {
    mount(status, 'zh-CN');
    expect(text()).not.toContain('localFiles.');
    for (const line of zh) {
      expect(text()).toContain(line);
    }
  });

  it.each([
    ['workspace-resolving'],
    ['workspace-ineligible'],
    ['unsupported-daemon'],
  ])('keeps revoke reachable for %s with a stored grant', (blocker) => {
    // Disconnect is the only store.clear() caller: a withheld entry that
    // names its stored grant must keep the affordance, not just the copy.
    mount({
      phase: 'unavailable',
      blocker: blocker as LocalFilesStatus['blocker'],
      rootName: 'ai_coding',
    });
    expect(buttonByLabel('Disconnect')).toBeDefined();
    expect(buttonByLabel('Connect a directory…')).toBeUndefined();
    expect(text()).toContain('ai_coding');
  });

  it('presents the resolving blocker as transient, not permanent', () => {
    mount({ phase: 'unavailable', blocker: 'workspace-resolving' });
    // The one transient blocker must not pair its copy with the permanent
    // "Unavailable here" header, and must show progress instead.
    expect(container?.querySelector('[data-slot="spinner"]')).not.toBeNull();
    expect(text()).toContain('Resolving…');
    expect(text()).not.toContain('Unavailable here');
    expect(buttons()).toHaveLength(0);
  });
});

describe('LocalFilesPanel affordances', () => {
  it('offers to connect when idle', () => {
    const handlers = mount({ phase: 'idle', blocker: null });
    const connect = buttonByLabel('Connect a directory…');
    expect(connect).toBeDefined();
    expect(buttonByLabel('Disconnect')).toBeUndefined();
    act(() => {
      connect!.click();
    });
    expect(handlers.onConnect).toHaveBeenCalledOnce();
  });

  it('labels the click as a reconnect when a stored grant needs a gesture', () => {
    mount({ phase: 'needs-gesture', blocker: null, rootName: 'ai_coding' });
    expect(buttonByLabel('Reconnect')).toBeDefined();
    expect(buttonByLabel('Connect a directory…')).toBeUndefined();
    expect(text()).toContain('ai_coding');
  });

  it('keeps the grant without asking to pick it again while waiting for a session', () => {
    mount({ phase: 'needs-session', blocker: null, rootName: 'ai_coding' });
    expect(text()).toContain('Start a session first');
    expect(buttonByLabel('Connect a directory…')).toBeUndefined();
    // The grant exists, so it must be releasable.
    expect(buttonByLabel('Disconnect')).toBeDefined();
  });

  it('shows the bound directory and tool count when connected, with no connect button', () => {
    mount({
      phase: 'connected',
      blocker: null,
      rootName: 'ai_coding',
      toolCount: 4,
    });
    expect(text()).toContain('Connected');
    expect(text()).toContain('ai_coding');
    expect(text()).toContain('4 tools');
    expect(buttonByLabel('Connect a directory…')).toBeUndefined();
    expect(buttonByLabel('Disconnect')).toBeDefined();
  });

  it('reports another tab owning the bridge without offering to steal it', () => {
    mount({ phase: 'held-elsewhere', blocker: null });
    expect(text()).toContain('Connected in another tab');
    expect(buttonByLabel('Connect a directory…')).toBeUndefined();
  });

  it('lets the user cancel an in-flight connection', () => {
    mount({ phase: 'registering', blocker: null });
    expect(text()).toContain('Registering…');
    expect(buttonByLabel('Connect a directory…')).toBeUndefined();
    expect(buttonByLabel('Disconnect')).toBeDefined();
  });

  it('surfaces the failure reason and offers to try again', () => {
    mount({
      phase: 'failed',
      blocker: null,
      message: 'No live ACP channel after 6 attempt(s)',
    });
    const alert = container?.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain('No live ACP channel');
    expect(buttonByLabel('Connect a directory…')).toBeDefined();
  });

  it('disconnects and reports the click', () => {
    const handlers = mount({
      phase: 'connected',
      blocker: null,
      rootName: 'ai_coding',
      toolCount: 4,
    });
    act(() => {
      buttonByLabel('Disconnect')!.click();
    });
    expect(handlers.onDisconnect).toHaveBeenCalledOnce();
    expect(handlers.onConnect).not.toHaveBeenCalled();
  });
});

describe('LocalFilesPanel usability affordances', () => {
  function mountExtra(
    status: LocalFilesStatus,
    extra: Partial<LocalFilesPanelProps> = {},
    language: 'en' | 'zh-CN' = 'en',
  ): void {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    const handlers = {
      onConnect: vi.fn(),
      onDisconnect: vi.fn(),
      onOpenInNewTab: vi.fn(),
    };
    act(() => {
      root!.render(
        <I18nProvider language={language}>
          <LocalFilesPanel status={status} {...handlers} {...extra} />
        </I18nProvider>,
      );
    });
  }

  const connected: LocalFilesStatus = {
    phase: 'connected',
    blocker: null,
    rootName: 'ai_coding',
    toolCount: 4,
  };

  it('inserts a selected local prompt only on click', () => {
    const onInsertPrompt = vi.fn();
    mountExtra(connected, { onInsertPrompt });
    expect(onInsertPrompt).not.toHaveBeenCalled();
    const prompt = 'Explain the structure of the connected local directory.';
    act(() => buttonByLabel(prompt)!.click());
    expect(onInsertPrompt).toHaveBeenCalledWith(prompt);
    expect(onInsertPrompt).toHaveBeenCalledTimes(1);
  });

  it('hides examples until the directory is connected', () => {
    mountExtra(
      { phase: 'reconnecting', rootName: 'dir', blocker: null },
      { onInsertPrompt: vi.fn() },
    );
    expect(text()).not.toContain('Insert a prompt');
  });

  it('offers browse local files only while connected and fires the prop', () => {
    const onOpenBrowser = vi.fn();
    mountExtra(connected, { onOpenBrowser });
    const browse = buttonByLabel('Browse local files');
    expect(browse).toBeDefined();
    act(() => {
      browse!.click();
    });
    expect(onOpenBrowser).toHaveBeenCalledOnce();
  });

  it('hides browse local files when not connected', () => {
    mountExtra(
      { phase: 'reconnecting', rootName: 'dir', blocker: null },
      { onOpenBrowser: vi.fn() },
    );
    expect(buttonByLabel('Browse local files')).toBeUndefined();
  });

  it('offers change directory only while connected and fires the prop', () => {
    const onChangeDirectory = vi.fn();
    mountExtra(connected, { onChangeDirectory });
    const button = buttonByLabel('Change directory…');
    expect(button).toBeDefined();
    act(() => {
      button!.click();
    });
    expect(onChangeDirectory).toHaveBeenCalledOnce();
  });

  it('does not offer change directory when another tab owns the bridge', () => {
    mountExtra(
      { phase: 'held-elsewhere', blocker: null, rootName: 'ai_coding' },
      { onChangeDirectory: vi.fn() },
    );
    expect(buttonByLabel('Change directory…')).toBeUndefined();
  });

  it('omits change directory when the host does not provide it', () => {
    mountExtra(connected);
    expect(buttonByLabel('Change directory…')).toBeUndefined();
  });

  it('names the bound session when connected', () => {
    mountExtra(connected, { sessionName: 'My task' });
    expect(text()).toContain('Session');
    expect(text()).toContain('My task');
  });

  it('omits the session row when no name is known', () => {
    mountExtra(connected);
    expect(text()).not.toContain('Session');
  });

  it('offers new session in needs-session and fires the prop', () => {
    const onNewSession = vi.fn();
    mountExtra({ phase: 'needs-session', blocker: null }, { onNewSession });
    const button = buttonByLabel('New session');
    expect(button).toBeDefined();
    act(() => {
      button!.click();
    });
    expect(onNewSession).toHaveBeenCalledOnce();
  });

  it('omits new session when the host does not provide it', () => {
    mountExtra({ phase: 'needs-session', blocker: null });
    expect(buttonByLabel('New session')).toBeUndefined();
  });

  it('omits new session outside needs-session even when provided (R4-4)', () => {
    mountExtra(connected, { onNewSession: vi.fn() });
    expect(buttonByLabel('New session')).toBeUndefined();
  });

  it('omits the session row outside connected even when named (R4-4)', () => {
    mountExtra(
      { phase: 'needs-session', blocker: null, rootName: 'ai_coding' },
      { sessionName: 'My task' },
    );
    expect(text()).not.toContain('Session');
    expect(text()).not.toContain('My task');
  });

  it('keeps a substitutable port in the port-less insecure instruction (R4-1)', () => {
    // The Managed surface renders this blocker with no tunnel command and no
    // port; pointing at bare http://localhost would land on port 80 where
    // nothing serves the shell.
    mountExtra({ phase: 'unavailable', blocker: 'insecure-context' });
    expect(text()).toContain('http://localhost:<port>');
  });

  it('labels a failed bridge with a stored grant as Retry', () => {
    mountExtra({
      phase: 'failed',
      blocker: null,
      rootName: 'ai_coding',
      message: 'boom',
    });
    expect(buttonByLabel('Retry')).toBeDefined();
    expect(buttonByLabel('Connect a directory…')).toBeUndefined();
  });

  it('keeps Connect a directory for a failed bridge without a grant', () => {
    mountExtra({ phase: 'failed', blocker: null, message: 'boom' });
    expect(buttonByLabel('Connect a directory…')).toBeDefined();
    expect(buttonByLabel('Retry')).toBeUndefined();
  });

  it('copies the daemon startup command for unsupported-daemon', () => {
    const onCopyCommand = vi.fn();
    mountExtra(
      { phase: 'unavailable', blocker: 'unsupported-daemon' },
      { onCopyCommand },
    );
    const button = buttonByLabel('Copy startup command');
    expect(button).toBeDefined();
    act(() => {
      button!.click();
    });
    // Pin the literal, not the exported constant (R1-12): a command that does
    // not enable the reverse channel must make this go red.
    expect(onCopyCommand).toHaveBeenCalledWith(
      'QWEN_SERVE_CLIENT_MCP_OVER_WS=1 qwen serve',
    );
  });

  it('copies the platform-specific startup command when provided (R5-3)', () => {
    const onCopyCommand = vi.fn();
    mountExtra(
      { phase: 'unavailable', blocker: 'unsupported-daemon' },
      {
        onCopyCommand,
        daemonCommand: '$env:QWEN_SERVE_CLIENT_MCP_OVER_WS=1; qwen serve',
      },
    );
    act(() => {
      buttonByLabel('Copy startup command')!.click();
    });
    // PowerShell cannot parse the POSIX env-prefix form.
    expect(onCopyCommand).toHaveBeenCalledWith(
      '$env:QWEN_SERVE_CLIENT_MCP_OVER_WS=1; qwen serve',
    );
  });

  it('copies the tunnel command for insecure-context when provided', () => {
    const onCopyCommand = vi.fn();
    const tunnelCommand = 'ssh -L 4170:localhost:4170 daemon.example';
    mountExtra(
      { phase: 'unavailable', blocker: 'insecure-context' },
      { onCopyCommand, tunnelCommand },
    );
    const button = buttonByLabel('Copy SSH tunnel command');
    expect(button).toBeDefined();
    act(() => {
      button!.click();
    });
    expect(onCopyCommand).toHaveBeenCalledWith(tunnelCommand);
  });

  it('renders no tunnel copy button without a command', () => {
    mountExtra(
      { phase: 'unavailable', blocker: 'insecure-context' },
      { onCopyCommand: vi.fn() },
    );
    expect(buttonByLabel('Copy SSH tunnel command')).toBeUndefined();
  });

  it('names the local tunnel port in the instruction (R3-15)', () => {
    // With the privileged-port clamp the command's only 'localhost' token is
    // the REMOTE side; the instruction must name the local bind to open.
    mountExtra(
      { phase: 'unavailable', blocker: 'insecure-context' },
      {
        onCopyCommand: vi.fn(),
        tunnelCommand: 'ssh -L 8080:localhost:80 host',
        tunnelLocalPort: 8080,
      },
    );
    expect(text()).toContain('not a secure context');
    expect(text()).toContain('http://localhost:8080');
  });

  it('names the local tunnel port in Chinese (R3-15)', () => {
    mountExtra(
      { phase: 'unavailable', blocker: 'insecure-context' },
      {
        onCopyCommand: vi.fn(),
        tunnelCommand: 'ssh -L 8080:localhost:80 host',
        tunnelLocalPort: 8080,
      },
      'zh-CN',
    );
    expect(text()).not.toContain('localFiles.');
    expect(text()).toContain('安全上下文');
    expect(text()).toContain('http://localhost:8080');
  });

  it('renders no copy buttons when the host provides no copy handler', () => {
    mountExtra({ phase: 'unavailable', blocker: 'unsupported-daemon' });
    expect(buttonByLabel('Copy startup command')).toBeUndefined();
  });

  it('states the next step for an ineligible workspace', () => {
    mountExtra({ phase: 'unavailable', blocker: 'workspace-ineligible' });
    expect(text()).toContain('trusted, regular workspace');
  });

  it('renders the new affordances fully translated in Chinese', () => {
    const onCopyCommand = vi.fn();
    mountExtra(
      connected,
      {
        onChangeDirectory: vi.fn(),
        sessionName: '我的任务',
        onCopyCommand,
      },
      'zh-CN',
    );
    expect(text()).not.toContain('localFiles.');
    expect(text()).toContain('更换目录…');
    expect(text()).toContain('会话');
    expect(text()).toContain('我的任务');
  });

  it('renders the new-session and retry affordances in Chinese', () => {
    mountExtra(
      { phase: 'needs-session', blocker: null },
      { onNewSession: vi.fn() },
      'zh-CN',
    );
    expect(text()).not.toContain('localFiles.');
    expect(text()).toContain('新建会话');
  });

  it('renders the copy buttons in Chinese', () => {
    mountExtra(
      { phase: 'unavailable', blocker: 'unsupported-daemon' },
      { onCopyCommand: vi.fn() },
      'zh-CN',
    );
    expect(text()).not.toContain('localFiles.');
    expect(text()).toContain('复制启动命令');
  });
});

describe('LocalFilesPanel mobile platform copy', () => {
  const IPHONE = {
    userAgent:
      'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
    platform: 'iPhone',
    maxTouchPoints: 5,
  };
  const LINUX = {
    userAgent:
      'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
    platform: 'Linux x86_64',
    maxTouchPoints: 0,
  };

  function mountWith(
    status: LocalFilesStatus,
    extra: Partial<LocalFilesPanelProps> = {},
    language: WebShellLanguage = 'en',
  ): (nextStatus: LocalFilesStatus, nextMobile?: boolean) => void {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    const handlers = {
      onConnect: vi.fn(),
      onDisconnect: vi.fn(),
      onOpenInNewTab: vi.fn(),
    };
    const renderPanel = (
      nextStatus: LocalFilesStatus,
      nextMobile?: boolean,
    ) => {
      act(() => {
        root!.render(
          <I18nProvider language={language}>
            <LocalFilesPanel
              status={nextStatus}
              {...handlers}
              {...extra}
              mobile={nextMobile ?? extra.mobile}
            />
          </I18nProvider>,
        );
      });
    };
    renderPanel(status);
    return renderPanel;
  }

  it('replaces the unsupported-browser guidance on a phone', () => {
    vi.stubGlobal('navigator', IPHONE);
    mountWith({ phase: 'unavailable', blocker: 'unsupported-browser' });
    expect(text()).toContain('This mobile browser cannot mount');
    expect(text()).not.toContain('File System Access API');
    expect(text()).not.toContain('Use Chrome or Edge to connect');
  });

  it('localizes the mobile blocker in Chinese', () => {
    vi.stubGlobal('navigator', IPHONE);
    mountWith(
      { phase: 'unavailable', blocker: 'unsupported-browser' },
      {},
      'zh-CN',
    );
    expect(text()).toContain('当前移动浏览器无法挂载本地目录');
  });

  it.each(WEB_SHELL_LANGUAGES)(
    'uses the existing not-connected state and localized guidance in %s',
    (language) => {
      vi.stubGlobal('navigator', IPHONE);
      const status: LocalFilesStatus = {
        phase: 'unavailable',
        blocker: 'unsupported-browser',
      };
      const guidance = getTranslator(language)(
        'localFiles.blocker.mobileUnsupported',
      );
      if (language !== 'en') {
        expect(guidance).not.toBe(
          getTranslator('en')('localFiles.blocker.mobileUnsupported'),
        );
      }
      mountWith(status, {}, language);
      expect(text()).toContain(guidance);
      expect(text()).toContain(
        getTranslator(language)('localFiles.status.idle'),
      );
      expect(text()).not.toContain(
        getTranslator(language)('localFiles.status.unavailable'),
      );
    },
  );

  it('does not reread navigator when the same panel renders again', () => {
    vi.stubGlobal('navigator', IPHONE);
    const status: LocalFilesStatus = {
      phase: 'unavailable',
      blocker: 'unsupported-browser',
    };
    const rerender = mountWith(status);
    vi.stubGlobal('navigator', LINUX);
    rerender(status);
    expect(text()).toContain('This mobile browser cannot mount');
    expect(text()).not.toContain('File System Access API');
  });

  it('uses the container-supplied mobile value instead of re-detecting it', () => {
    vi.stubGlobal('navigator', IPHONE);
    mountWith(
      { phase: 'unavailable', blocker: 'unsupported-browser' },
      { mobile: false },
    );
    expect(text()).toContain('File System Access API');
    expect(text()).toContain('Use Chrome or Edge');
    expect(text()).not.toContain('This mobile browser cannot mount');
  });

  it('updates the supplied mobile value on rerender', () => {
    vi.stubGlobal('navigator', IPHONE);
    const status: LocalFilesStatus = {
      phase: 'unavailable',
      blocker: 'unsupported-browser',
    };
    const renderPanel = mountWith(status, { mobile: false });
    expect(text()).toContain('File System Access API');
    renderPanel(status, true);
    expect(text()).toContain('This mobile browser cannot mount');
    renderPanel(status, false);
    expect(text()).toContain('File System Access API');
  });

  it.each([
    { name: 'iPhone Safari', nav: IPHONE },
    {
      name: 'Android Chrome 132+',
      nav: {
        userAgent:
          'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/132.0.0.0 Mobile Safari/537.36',
        platform: 'Linux armv8l',
        maxTouchPoints: 5,
        userAgentData: { platform: 'Android', mobile: true },
      },
    },
  ])(
    'explains HTTPS without an SSH tunnel button for insecure-context on $name',
    ({ nav }) => {
      vi.stubGlobal('navigator', nav);
      const status: LocalFilesStatus = {
        phase: 'unavailable',
        blocker: 'insecure-context',
      };
      mountWith(status, {
        onCopyCommand: vi.fn(),
        tunnelCommand: 'ssh -L 12170:localhost:4170 devbox',
        tunnelLocalPort: 12170,
      });
      expect(text()).toContain('not a secure context');
      expect(text()).toContain('https');
      expect(text()).toContain('Chrome 132+ on Android');
      expect(text()).toContain('iOS');
      expect(text()).toContain('Unavailable here');
      expect(text()).not.toContain('in a supported browser');
      expect(text()).not.toContain('SSH');
      expect(text()).not.toContain('localhost');
      expect(text()).not.toContain('cannot mount a local directory');
      expect(buttonByLabel('Copy SSH tunnel command')).toBeUndefined();
      expect(getLocalFilesTooltip(status, getTranslator('en'), true)).toBe(
        'Local files — Unavailable here',
      );
    },
  );

  it.each(WEB_SHELL_LANGUAGES)(
    'localizes mobile insecure-context guidance without SSH tunnel in %s',
    (language) => {
      vi.stubGlobal('navigator', IPHONE);
      const status: LocalFilesStatus = {
        phase: 'unavailable',
        blocker: 'insecure-context',
      };
      const guidance = getTranslator(language)(
        'localFiles.blocker.mobileInsecureContext',
      );
      if (language !== 'en') {
        expect(guidance).not.toBe(
          getTranslator('en')('localFiles.blocker.mobileInsecureContext'),
        );
      }
      expect(guidance).toContain('Chrome 132+');
      expect(guidance).toContain('Android');
      expect(guidance).toContain('iOS');
      mountWith(
        status,
        {
          onCopyCommand: vi.fn(),
          tunnelCommand: 'ssh -L 12170:localhost:4170 devbox',
          tunnelLocalPort: 12170,
        },
        language,
      );
      expect(text()).toContain(guidance);
      expect(text()).not.toContain('SSH');
      expect(
        buttonByLabel(getTranslator(language)('localFiles.copyTunnelCommand')),
      ).toBeUndefined();
    },
  );

  it('keeps the tunnel when ARM input does not distinguish phone from desktop', () => {
    vi.stubGlobal('navigator', {
      userAgent:
        'Mozilla/5.0 (X11; Linux x86_64; rv:131.0) Gecko/20100101 Firefox/131.0',
      platform: 'Linux armv8l',
      maxTouchPoints: 5,
    });
    const onCopyCommand = vi.fn();
    const tunnel = 'ssh -L 12170:localhost:4170 devbox';
    mountWith(
      { phase: 'unavailable', blocker: 'insecure-context' },
      { onCopyCommand, tunnelCommand: tunnel, tunnelLocalPort: 12170 },
    );
    expect(text()).toContain('not a secure context');
    expect(text()).toContain('SSH');
    expect(text()).not.toContain('cannot mount a local directory');
    buttonByLabel('Copy SSH tunnel command')!.click();
    expect(onCopyCommand).toHaveBeenCalledWith(tunnel);
  });

  it('keeps the desktop insecure-context guidance and tunnel button off mobile', () => {
    vi.stubGlobal('navigator', LINUX);
    mountWith(
      { phase: 'unavailable', blocker: 'insecure-context' },
      {
        onCopyCommand: vi.fn(),
        tunnelCommand: 'ssh -L 12170:localhost:4170 devbox',
        tunnelLocalPort: 12170,
      },
    );
    expect(text()).toContain('not a secure context');
    expect(text()).toContain('SSH');
    expect(buttonByLabel('Copy SSH tunnel command')).toBeDefined();
  });

  it.each([
    {
      blocker: 'unsupported-daemon' as const,
      expectedStatus: 'Unavailable here',
      expectedCopy: 'QWEN_SERVE_CLIENT_MCP_OVER_WS=1',
      expectedButton: 'Copy startup command',
    },
    {
      blocker: 'workspace-ineligible' as const,
      expectedStatus: 'Unavailable here',
      expectedCopy: 'untrusted or live workspace',
      expectedButton: undefined,
    },
    {
      blocker: 'workspace-resolving' as const,
      expectedStatus: 'Resolving…',
      expectedCopy: 'not known yet',
      expectedButton: undefined,
    },
    {
      blocker: 'cross-origin-frame' as const,
      expectedStatus: 'Unavailable here',
      expectedCopy: 'cross-origin frame',
      expectedButton: 'Open in a new tab',
    },
  ])(
    'preserves non-capability blocker $blocker on mobile without substituting mobile copy',
    ({ blocker, expectedStatus, expectedCopy, expectedButton }) => {
      vi.stubGlobal('navigator', IPHONE);
      const onCopyCommand = vi.fn();
      const status: LocalFilesStatus = { phase: 'unavailable', blocker };
      mountWith(status, { mobile: true, onCopyCommand });
      expect(text()).toContain(expectedStatus);
      expect(text()).toContain(expectedCopy);
      expect(text()).not.toContain('cannot mount a local directory');
      if (expectedButton) {
        expect(buttonByLabel(expectedButton)).toBeDefined();
      }
      expect(getLocalFilesTooltip(status, getTranslator('en'), true)).toContain(
        expectedStatus,
      );
    },
  );
});
