/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { useContext } from 'react';
import { useI18n } from '../i18n';
import { McpAppFrame, type FrameResource } from '../mcp-app/McpAppFrame';
import { McpAppReadOnlyContext } from '../mcpAppHostContext';

interface GeneratedUiView {
  scopeId: string;
  result: FrameResource['toolResult'];
}

interface SurfaceProps {
  /** Supplied by the authorized page, never by the generated document. */
  host: { scopeId: string; baseUrl: string; appHtml: string } | null;
  analysis:
    | { status: 'ready'; view: GeneratedUiView }
    | { status: 'unavailable'; view?: GeneratedUiView };
}

export function GeneratedUiSurface({ host, analysis }: SurfaceProps) {
  const { t } = useI18n();
  const readOnly = useContext(McpAppReadOnlyContext);
  if (readOnly || import.meta.env.MODE === 'transcript' || !host?.scopeId) {
    return null;
  }
  const view = analysis.view;
  const result = view?.scopeId === host.scopeId ? view.result : undefined;
  const { title, summary, documentId, cardId } =
    result?.structuredContent ?? {};
  const readable = typeof title === 'string' && typeof summary === 'string';
  return (
    <>
      {analysis.status === 'unavailable' && (
        <p role="status" className="text-sm text-muted-foreground">
          {t(
            readable
              ? 'mcpApp.generatedUi.previousResult'
              : 'mcpApp.generatedUi.modelUnavailable',
          )}
        </p>
      )}
      {result && readable && (
        <McpAppFrame
          key={JSON.stringify([host.scopeId, documentId, cardId])}
          baseUrl={host.baseUrl}
          host="local"
          resource={{
            html: result._meta?.['qwen/generated-ui'] ? host.appHtml : '',
            toolArguments: {},
            toolResult: result,
            fallbackText: `${title}\n${summary}`,
            csp: {
              connectDomains: [],
              resourceDomains: [],
              frameDomains: [],
              baseUriDomains: [],
            },
          }}
        />
      )}
    </>
  );
}
