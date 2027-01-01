/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useContext, useEffect, useRef, useState } from 'react';
import type {
  DaemonExtensionDetails,
  DaemonExtensionWebUiPanelContent,
  DaemonExtensionWebUiPanelSummary,
} from '@qwen-code/sdk/daemon';
import { Markdown } from '../components/messages/Markdown';
import { Alert, AlertDescription } from '../components/ui/alert';
import { Badge } from '../components/ui/badge';
import { Button } from '../components/ui/button';
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '../components/ui/card';
import { useI18n } from '../i18n';
import { McpAppFrame, type FrameResource } from '../mcp-app/McpAppFrame';
import { McpAppHostContext, McpAppReadOnlyContext } from '../mcpAppHostContext';
import type { WebShellPlugin } from './slot-registry';

const ZERO_NETWORK_CSP: NonNullable<FrameResource['csp']> = {
  connectDomains: [],
  resourceDomains: [],
  frameDomains: [],
  baseUriDomains: [],
};

export interface ExtensionWebUiSandboxProps {
  readonly extensionName: string;
  readonly panel: DaemonExtensionWebUiPanelSummary;
  readonly workspaceCwd?: string;
  readonly sessionId?: string;
  /** Preloaded HTML content; skips calling `loadPanelHtml` when supplied. */
  readonly html?: string;
  readonly loadPanelHtml?: (
    panelId: string,
  ) => Promise<DaemonExtensionWebUiPanelContent>;
  /** Optional explicit sandbox base URL override (defaults to `McpAppHostContext`). */
  readonly sandboxBaseUrl?: string;
}

/**
 * Renders a declarative external extension `webUi` panel strictly inside the
 * existing cross-origin `McpAppFrame` iframe sandbox with `host="local"` and
 * zero external network domains.
 */
export function ExtensionWebUiSandbox({
  extensionName,
  panel,
  workspaceCwd,
  sessionId,
  html: preloadedHtml,
  loadPanelHtml,
  sandboxBaseUrl,
}: ExtensionWebUiSandboxProps) {
  const { t } = useI18n();
  const contextBaseUrl = useContext(McpAppHostContext);
  const readOnly = useContext(McpAppReadOnlyContext);
  const baseUrl = sandboxBaseUrl ?? contextBaseUrl;

  const [loadedHtml, setLoadedHtml] = useState<string | undefined>(
    preloadedHtml,
  );
  const [loading, setLoading] = useState(
    preloadedHtml === undefined && Boolean(loadPanelHtml),
  );
  const [error, setError] = useState<string | null>(null);
  const [retrySeq, setRetrySeq] = useState(0);
  const loadPanelHtmlRef = useRef(loadPanelHtml);
  loadPanelHtmlRef.current = loadPanelHtml;
  const hasLoader = Boolean(loadPanelHtml);

  useEffect(() => {
    if (preloadedHtml !== undefined) {
      setLoadedHtml(preloadedHtml);
      setLoading(false);
      setError(null);
      return;
    }
    const loader = loadPanelHtmlRef.current;
    if (!hasLoader || !loader) {
      setLoadedHtml(undefined);
      setLoading(false);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError(null);
    void loader(panel.id).then(
      (result) => {
        if (cancelled) return;
        setLoadedHtml(result.html);
        setLoading(false);
      },
      (err: unknown) => {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : t('error.unknown'));
        setLoading(false);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [extensionName, hasLoader, panel.id, preloadedHtml, retrySeq, t]);

  if (readOnly || import.meta.env.MODE === 'transcript') {
    return null;
  }

  if (loading) {
    return (
      <div
        className="p-4 text-sm text-muted-foreground"
        data-testid="extension-webui-loading"
      >
        {t('artifact.loading')}
      </div>
    );
  }

  if (error) {
    return (
      <Alert variant="destructive" data-testid="extension-webui-error">
        <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
          <span>{t('artifact.previewFailed', { message: error })}</span>
          {loadPanelHtml && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => setRetrySeq((value) => value + 1)}
            >
              {t('common.retry')}
            </Button>
          )}
        </AlertDescription>
      </Alert>
    );
  }

  if (!loadedHtml || !baseUrl) {
    return null;
  }

  const fallbackText = panel.description
    ? `${panel.title}\n${panel.description}`
    : panel.title;

  return (
    <div
      data-extension-webui-sandbox={`${extensionName}:${panel.id}`}
      data-extension-webui-surface={panel.surface}
    >
      <McpAppFrame
        key={`${extensionName}:${panel.id}:${retrySeq}`}
        baseUrl={baseUrl}
        host="local"
        resource={{
          html: loadedHtml,
          toolArguments: {},
          toolResult: {
            content: [{ type: 'text', text: fallbackText }],
            structuredContent: {
              extensionName,
              panelId: panel.id,
              title: panel.title,
              ...(panel.description ? { description: panel.description } : {}),
              surface: panel.surface,
              ...(workspaceCwd ? { workspaceCwd } : {}),
              ...(sessionId ? { sessionId } : {}),
            },
          },
          fallbackText,
          csp: ZERO_NETWORK_CSP,
        }}
      />
    </div>
  );
}

/**
 * Displays declarative `webUi` Markdown documentation and sandboxed
 * `extension-detail` / `right-panel` panel entries inside
 * `ExtensionsManagerPage`'s detail view.
 */
export function ExtensionDetailWebUiSection({
  extensionName,
  details,
  workspaceCwd,
  loadPanelHtml,
}: {
  readonly extensionName: string;
  readonly details?: DaemonExtensionDetails;
  readonly workspaceCwd?: string;
  readonly loadPanelHtml?: (
    panelId: string,
  ) => Promise<DaemonExtensionWebUiPanelContent>;
}) {
  const { t } = useI18n();
  const [openPanelId, setOpenPanelId] = useState<string | null>(null);
  const markdown = details?.webUiDetailMarkdown;
  const panels = details?.webUiPanels ?? [];

  useEffect(() => {
    setOpenPanelId(null);
  }, [extensionName]);

  if (!markdown && panels.length === 0) return null;

  return (
    <div className="mt-4 space-y-4" data-testid="extension-detail-webui">
      {markdown ? (
        <Card>
          <CardContent className="pt-6">
            <Markdown content={markdown} />
          </CardContent>
        </Card>
      ) : null}
      {panels.length > 0 ? (
        <Card>
          <CardHeader>
            <CardTitle>Web UI ({panels.length})</CardTitle>
          </CardHeader>
          <CardContent className="space-y-3">
            {panels.map((panel) => {
              const isExpanded = openPanelId === panel.id;
              return (
                <div
                  key={panel.id}
                  className="rounded-lg border border-border p-3 space-y-3"
                  data-testid={`extension-webui-panel-${panel.id}`}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <span className="font-medium text-sm">
                          {panel.title}
                        </span>
                        <Badge variant="outline">{panel.surface}</Badge>
                      </div>
                      {panel.description ? (
                        <CardDescription className="mt-0.5">
                          {panel.description}
                        </CardDescription>
                      ) : null}
                    </div>
                    {panel.surface === 'extension-detail' && loadPanelHtml ? (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={() =>
                          setOpenPanelId(isExpanded ? null : panel.id)
                        }
                      >
                        {isExpanded
                          ? t('common.close')
                          : t('turnOutputs.preview')}
                      </Button>
                    ) : null}
                  </div>
                  {isExpanded && panel.surface === 'extension-detail' ? (
                    <ExtensionWebUiSandbox
                      extensionName={extensionName}
                      panel={panel}
                      workspaceCwd={workspaceCwd}
                      loadPanelHtml={loadPanelHtml}
                    />
                  ) : null}
                </div>
              );
            })}
          </CardContent>
        </Card>
      ) : null}
    </div>
  );
}

export interface ExtensionWebUiPluginSource {
  readonly extensionName: string;
  readonly panels: readonly DaemonExtensionWebUiPanelSummary[];
}

export interface CreateExtensionWebUiPluginOptions {
  /** Plugin ID registered in `WebShellSlotRegistry`. Defaults to `'extension-webui-bridge'`. */
  readonly pluginId?: string;
  readonly extensions: readonly ExtensionWebUiPluginSource[];
  readonly loadPanelHtml: (
    extensionName: string,
    panelId: string,
  ) => Promise<DaemonExtensionWebUiPanelContent>;
  readonly sandboxBaseUrl?: string;
}

/**
 * Bridges declarative `qwen-extension.json` `webUi.panels` (`surface: 'right-panel'`)
 * onto `WebShellSlotRegistry`'s `right-panel.tab` and `right-panel.menu.item`
 * slots, executing every external panel strictly inside `ExtensionWebUiSandbox`
 * (`McpAppFrame` iframe sandbox).
 */
export function createExtensionWebUiPlugin(
  options: CreateExtensionWebUiPluginOptions,
): WebShellPlugin {
  const {
    pluginId = 'extension-webui-bridge',
    extensions,
    loadPanelHtml,
    sandboxBaseUrl,
  } = options;

  return {
    id: pluginId,
    setup(api) {
      for (const ext of extensions) {
        for (const panel of ext.panels) {
          if (panel.surface !== 'right-panel') continue;
          const tabKey = `ext:${ext.extensionName}:${panel.id}`;
          api.registerKeyed('right-panel.tab', {
            key: tabKey,
            id: `${pluginId}:${tabKey}`,
            render: ({ workspaceCwd, currentSessionId }) => (
              <ExtensionWebUiSandbox
                extensionName={ext.extensionName}
                panel={panel}
                workspaceCwd={workspaceCwd}
                sessionId={currentSessionId}
                sandboxBaseUrl={sandboxBaseUrl}
                loadPanelHtml={(panelId) =>
                  loadPanelHtml(ext.extensionName, panelId)
                }
              />
            ),
          });
          api.registerList('right-panel.menu.item', {
            id: `${pluginId}:menu:${tabKey}`,
            render: ({ openPluginTab, renderItem }) =>
              renderItem({
                label: panel.title,
                onSelect: () =>
                  openPluginTab({
                    tabKey,
                    title: panel.title,
                  }),
              }),
          });
        }
      }
    },
  };
}
