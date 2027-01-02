/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  AppBridge,
  PostMessageTransport,
  type McpUiStyles,
} from '@modelcontextprotocol/ext-apps/app-bridge';
import { useI18n } from '../i18n';
import { useTheme, usePresetId, useThemePresets } from '../themeContext';
import styles from './McpAppFrame.module.css';

export interface FrameResource {
  html: string;
  toolResult: Parameters<AppBridge['sendToolResult']>[0];
  toolArguments: Record<string, unknown>;
  fallbackText: string;
  csp?: Parameters<AppBridge['sendSandboxResourceReady']>[0]['csp'];
}

export interface FrameHost {
  capabilities: ConstructorParameters<typeof AppBridge>[2];
  bind(bridge: AppBridge, signal: AbortSignal): void;
  isVisible?: () => boolean;
}

// Must stay under Node's default 16 KiB HTTP request-line limit.
const MAX_SANDBOX_QUERY_LENGTH = 8192;

function isLoopbackHostname(hostname: string): boolean {
  const octets = hostname.split('.');
  const isIpv4Loopback =
    octets.length === 4 &&
    octets[0] === '127' &&
    octets.slice(1).every((octet) => {
      if (!/^\d+$/.test(octet)) return false;
      const value = Number(octet);
      return value >= 0 && value <= 255;
    });
  return hostname === 'localhost' || hostname === '[::1]' || isIpv4Loopback;
}

function loopbackCrossOriginHostname(hostname: string): string | undefined {
  if (hostname === '127.0.0.1' || hostname === '[::1]') return 'localhost';
  return undefined;
}

export function resolveMcpAppSandboxUrl(
  daemonBaseUrl: string,
  hostUrl: string,
  dataMode = false,
): string | undefined {
  try {
    const host = new URL(hostUrl);
    const sandbox = new URL(daemonBaseUrl, host);
    if (
      !['http:', 'https:'].includes(host.protocol) ||
      !['http:', 'https:'].includes(sandbox.protocol) ||
      sandbox.username ||
      sandbox.password
    )
      return undefined;
    dataMode ||=
      host.protocol === 'https:' ||
      !isLoopbackHostname(host.hostname) ||
      !isLoopbackHostname(sandbox.hostname);
    if (!dataMode) {
      // The dedicated HTTP listener uses localhost, including for IPv6 binds.
      if (sandbox.hostname === '[::1]') sandbox.hostname = 'localhost';
      if (sandbox.origin === host.origin) {
        const alias = loopbackCrossOriginHostname(sandbox.hostname);
        if (alias) sandbox.hostname = alias;
      }
    }
    sandbox.pathname = `${sandbox.pathname.replace(/\/$/, '')}/mcp-app-sandbox`;
    sandbox.search = '';
    sandbox.hash = '';
    sandbox.searchParams.set('hostOrigin', host.origin);
    if (dataMode) sandbox.searchParams.set('mode', 'data');
    return sandbox.toString();
  } catch {
    return undefined;
  }
}

export function applySandboxCspQuery(
  sandboxUrl: string,
  cspJson: string,
): string {
  if (!cspJson) return sandboxUrl;
  const url = new URL(sandboxUrl);
  url.searchParams.set('csp', cspJson);
  return url.search.length <= MAX_SANDBOX_QUERY_LENGTH
    ? url.toString()
    : sandboxUrl;
}

// Cards grow with their content up to this height, then scroll inside.
const MAX_APP_HEIGHT = 960;
// The built-in card sizes its view to the content, so it gets one page-level
// scroll instead of a nested scroll area inside the transcript.
const MAX_GENERATED_UI_HEIGHT = 4000;

// Standard MCP App style variables resolved from the Web Shell tokens the
// card itself sees, so Apps can match the current theme instead of the
// operating system's color scheme. Secondary text uses the token that keeps
// readable contrast in each theme.
function hostStyleVariables(
  element: Element | null,
  theme: ReturnType<typeof useTheme>,
): Record<string, string> | undefined {
  if (!element || typeof getComputedStyle !== 'function') return undefined;
  const computed = getComputedStyle(element);
  const tokens: Record<string, string> = {
    '--color-background-primary': '--background',
    '--color-background-secondary': '--muted',
    '--color-background-inverse': '--primary',
    '--color-text-primary': '--foreground',
    '--color-text-secondary':
      theme === 'light' ? '--secondary-foreground' : '--muted-foreground',
    '--color-text-inverse': '--primary-foreground',
    '--color-text-danger': '--destructive',
    '--color-border-primary': '--border',
    '--color-border-secondary': '--input',
    '--color-ring-primary': '--ring',
    '--font-sans': '--font-sans',
    '--border-radius-md': '--radius',
  };
  const variables: Record<string, string> = {};
  for (const [name, token] of Object.entries(tokens)) {
    const value = computed.getPropertyValue(token).trim();
    if (value) variables[name] = value;
  }
  return Object.keys(variables).length ? variables : undefined;
}

function mcpAppHostContext(
  maxHeight: number,
  theme: ReturnType<typeof useTheme>,
  locale: string,
  variables?: Record<string, string>,
) {
  return {
    theme,
    locale,
    // Hosts may send any subset of the standard variables.
    ...(variables
      ? {
          styles: {
            variables: variables as Partial<McpUiStyles> as McpUiStyles,
          },
        }
      : {}),
    platform: 'web' as const,
    displayMode: 'inline' as const,
    availableDisplayModes: ['inline' as const],
    containerDimensions: { maxHeight },
  };
}

export function McpAppFrame({
  resource,
  baseUrl,
  host,
  serverName,
  iframeTitle,
  readyOnResourceSent = false,
  header,
  children,
}: {
  resource: FrameResource;
  baseUrl?: string;
  host: 'local' | FrameHost;
  serverName?: string;
  iframeTitle?: string;
  readyOnResourceSent?: boolean;
  header?: (ready: boolean) => ReactNode;
  children?: ReactNode;
}) {
  const { t, language } = useI18n();
  const generated = serverName === undefined;
  const maxHeight = generated ? MAX_GENERATED_UI_HEIGHT : MAX_APP_HEIGHT;
  const theme = useTheme();
  const presetId = usePresetId();
  const { edits, careMode } = useThemePresets();
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  const bridgeRef = useRef<AppBridge | null>(null);
  const mountGenerationRef = useRef(0);
  const resourceRef = useRef(resource);
  resourceRef.current = resource;
  const themeRef = useRef(theme);
  themeRef.current = theme;
  const languageRef = useRef(language);
  languageRef.current = language;
  const [height, setHeight] = useState(260);
  // Hidden until the App initializes, so a sandbox origin that is still
  // unreachable (for example a forwarded port) never shows a browser error page.
  const [appReady, setAppReady] = useState(false);
  const [error, setError] = useState(false);
  const [dataSandbox, setDataSandbox] = useState(false);
  const cspKey = resource.csp ? JSON.stringify(resource.csp) : '';
  const toolArgumentsKey = JSON.stringify(resource.toolArguments);
  const toolResultKey = JSON.stringify(resource.toolResult);
  const sandboxUrl = useMemo(() => {
    if (!baseUrl || typeof window === 'undefined') return undefined;
    const resolved = resolveMcpAppSandboxUrl(
      baseUrl,
      window.location.href,
      dataSandbox,
    );
    if (!resolved) return undefined;
    return applySandboxCspQuery(resolved, cspKey);
  }, [baseUrl, cspKey, dataSandbox]);

  useEffect(() => {
    setError(false);
    setAppReady(false);
    const iframe = iframeRef.current;
    if (!iframe || !sandboxUrl) return;
    const generation = ++mountGenerationRef.current;
    let accepting = true;
    let initialized = false;
    let ready = false;
    const current = resourceRef.current;
    const bridge = new AppBridge(
      null,
      { name: 'qwen-code-web-shell', version: '0.0.1' },
      {
        ...(host === 'local' ? {} : host.capabilities),
        sandbox: {
          ...(current.csp ? { csp: current.csp } : {}),
        },
      },
      {
        hostContext: mcpAppHostContext(
          maxHeight,
          themeRef.current,
          languageRef.current,
          hostStyleVariables(cardRef.current, themeRef.current),
        ),
      },
    );
    bridgeRef.current = bridge;
    const controller = new AbortController();
    const { signal } = controller;
    if (host !== 'local') host.bind(bridge, signal);

    const failInitialization = () => {
      if (
        !accepting ||
        signal.aborted ||
        mountGenerationRef.current !== generation
      )
        return;
      accepting = false;
      clearTimeout(readyTimeout);
      controller.abort();
      iframe.removeAttribute('src');
      bridgeRef.current = null;
      void bridge.close().catch(() => {});
      setError(true);
    };
    let readyTimeout = setTimeout(() => {
      if (!accepting || signal.aborted) return;
      if (new URL(sandboxUrl).searchParams.get('mode') !== 'data') {
        accepting = false;
        setDataSandbox(true);
      } else failInitialization();
    }, 10_000);
    iframe.addEventListener(
      'error',
      () => {
        if (
          !accepting ||
          signal.aborted ||
          mountGenerationRef.current !== generation
        )
          return;
        if (new URL(sandboxUrl).searchParams.get('mode') !== 'data') {
          accepting = false;
          clearTimeout(readyTimeout);
          setDataSandbox(true);
        } else {
          failInitialization();
        }
      },
      { signal },
    );
    bridge.onsandboxready = () => {
      if (!accepting || signal.aborted || ready) return;
      ready = true;
      clearTimeout(readyTimeout);
      if (import.meta.env.MODE !== 'transcript' && readyOnResourceSent) {
        void bridge
          .sendSandboxResourceReady({
            html: current.html,
            ...(current.csp ? { csp: current.csp } : {}),
          })
          .then(() => {
            if (accepting && !signal.aborted) setAppReady(true);
          }, failInitialization);
        return;
      }
      readyTimeout = setTimeout(() => {
        if (!initialized) failInitialization();
      }, 30_000);
      void bridge
        .sendSandboxResourceReady({
          html: current.html,
          ...(current.csp ? { csp: current.csp } : {}),
        })
        .catch(failInitialization);
    };
    bridge.oninitialized = () => {
      if (!accepting || signal.aborted) return;
      initialized = true;
      setAppReady(true);
      clearTimeout(readyTimeout);
      void bridge
        .sendToolInput({ arguments: current.toolArguments })
        .then(() => {
          if (accepting && !signal.aborted)
            return bridge.sendToolResult(current.toolResult);
          return undefined;
        })
        .catch(failInitialization);
    };
    bridge.onsizechange = ({ height: requestedHeight, width }) => {
      if (
        accepting &&
        !signal.aborted &&
        typeof requestedHeight === 'number' &&
        Number.isFinite(requestedHeight) &&
        // While the page reflows the App can briefly lay out at zero width
        // and report a height thousands of pixels tall; ignore that report.
        width !== 0 &&
        (host === 'local' ||
          !host.isVisible ||
          (host.isVisible() && requestedHeight > 0))
      ) {
        setHeight(
          Math.min(maxHeight, Math.max(120, Math.ceil(requestedHeight))),
        );
      }
    };

    void bridge
      .connect(
        new PostMessageTransport(
          iframe.contentWindow ?? undefined,
          iframe.contentWindow!,
        ),
      )
      .then(() => {
        if (accepting && !signal.aborted) iframe.src = sandboxUrl;
      })
      .catch(failInitialization);

    return () => {
      clearTimeout(readyTimeout);
      if (signal.aborted) return;
      controller.abort();
      bridgeRef.current = null;
      const unload = () => {
        // Compare against later effect runs so a superseded teardown
        // does not blank the iframe the next mount already owns.
        // eslint-disable-next-line react-hooks/exhaustive-deps -- live generation, not a stale copy
        if (mountGenerationRef.current === generation) {
          iframe.removeAttribute('src');
        }
        void bridge.close().catch(() => {});
      };
      if (initialized) {
        void bridge
          .teardownResource({}, { timeout: 500 })
          .catch(() => {})
          .finally(unload);
        return;
      }
      unload();
    };
  }, [
    sandboxUrl,
    dataSandbox,
    host,
    resource.html,
    cspKey,
    toolArgumentsKey,
    toolResultKey,
    maxHeight,
    readyOnResourceSent,
  ]);

  useEffect(() => {
    bridgeRef.current?.setHostContext(
      mcpAppHostContext(
        maxHeight,
        theme,
        language,
        hostStyleVariables(cardRef.current, theme),
      ),
    );
  }, [theme, language, maxHeight, presetId, edits, careMode]);

  if (!resource.html || !sandboxUrl) {
    return <div className={styles.fallback}>{resource.fallbackText}</div>;
  }

  return (
    <div ref={cardRef} className={styles.card} data-testid="mcp-app">
      {header?.(appReady && !error)}
      {error ? (
        <div className={styles.fallback}>
          {resource.fallbackText || 'MCP App could not initialize.'}
        </div>
      ) : null}
      {!error && !appReady ? (
        <div className={styles.loading} role="status">
          {t(generated ? 'mcpApp.generatedUi.loading' : 'mcpApp.loading')}
        </div>
      ) : null}
      <iframe
        ref={iframeRef}
        title={
          import.meta.env.MODE !== 'transcript' && iframeTitle
            ? iframeTitle
            : generated
              ? t('mcpApp.generatedUi.title')
              : `${serverName} MCP App`
        }
        className={styles.frame}
        style={{
          height,
          display: error ? 'none' : undefined,
          // Keep loading off-screen in layout terms but out of sight.
          ...(appReady
            ? {}
            : { position: 'absolute', visibility: 'hidden' as const }),
        }}
        sandbox="allow-scripts allow-forms allow-same-origin"
        referrerPolicy="origin"
      />
      {children}
    </div>
  );
}
