/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { WebPreviewPanel } from './WebPreviewPanel';
import type { AddPreviewSelection } from './WebPreviewSelection';
import type { PreviewSources } from './web-preview-services';
import type { WebPreviewState } from './web-preview';
import type { ArtifactPanelTab } from '../artifacts/ArtifactPanel';

export type WebPreviewPanelAdapterCallbacks = {
  previewSources?: PreviewSources;
  onWebPreviewChange?: (tabId: string, state: WebPreviewState) => void;
  onAddPreviewSelection?: AddPreviewSelection;
  onInsertWebDiagnostics?: (text: string) => void;
};

export function WebPreviewPanelAdapter({
  tabs,
  activeId,
  previewSources,
  onWebPreviewChange,
  onAddPreviewSelection,
  onInsertWebDiagnostics,
}: WebPreviewPanelAdapterCallbacks & {
  tabs: readonly ArtifactPanelTab[];
  activeId?: string;
}) {
  return (
    <>
      {tabs
        .filter((tab) => tab.kind === 'web_preview')
        .map((tab) => (
          <div key={tab.id} className="h-full" hidden={tab.id !== activeId}>
            <WebPreviewPanel
              active={tab.id === activeId}
              state={tab}
              previewSources={tab.id === activeId ? previewSources : undefined}
              onChange={(state) => onWebPreviewChange?.(tab.id, state)}
              onAddSelection={onAddPreviewSelection}
              onInsertContext={onInsertWebDiagnostics}
            />
          </div>
        ))}
    </>
  );
}
