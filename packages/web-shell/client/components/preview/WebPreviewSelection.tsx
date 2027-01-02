/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useId, useRef } from 'react';
import { XIcon } from 'lucide-react';
import type { WebShellComposerTag } from '../../customization';
import { useI18n } from '../../i18n';
import { selectionLabels } from '../../i18n/web-preview-selection';
import { randomUUID } from '../../utils/random-uuid';
import {
  MAX_PREVIEW_SELECTION_TAGS,
  previewSelectionMetadata,
  type PreviewSelectionAddReason,
} from '../../utils/preview-selection-tag';
import { Button } from '../ui/button';
import { Textarea } from '../ui/textarea';
import {
  formatPickedElementForComposer,
  type PickedElementPayload,
} from './preview-bridge';

export const MAX_SELECTION = MAX_PREVIEW_SELECTION_TAGS;

export type AddPreviewSelection = (
  tags: WebShellComposerTag[],
  request: string,
) => true | false | PreviewSelectionAddReason;

export function previewElementTag(element: PickedElementPayload, url: string) {
  const name = (element.accessibleName || element.textPreview).trim();
  const tagName = `<${element.tagName}>`;
  return {
    id: `preview:${randomUUID()}`,
    kind: 'preview-selection' as const,
    label: (name ? `${tagName} ${name}` : tagName)
      .replace(/\s+/g, ' ')
      .slice(0, 80),
    value: element.selector,
    metadata: previewSelectionMetadata(url),
    serialized: formatPickedElementForComposer(element, url),
    removable: true,
  };
}

export function WebPreviewSelection({
  items,
  request,
  onRequestChange,
  onRemove,
  onAdd,
  error,
  errorKey,
}: {
  items: Array<ReturnType<typeof previewElementTag>>;
  request: string;
  onRequestChange: (value: string) => void;
  onRemove: (id: string) => void;
  onAdd?: (request: string) => void;
  error?: string;
  errorKey?: number;
}) {
  const { language } = useI18n();
  const text = selectionLabels[language];
  const errorId = useId();
  const removeButtonsRef = useRef<Array<HTMLButtonElement | null>>([]);
  const pendingFocusIndexRef = useRef<number | null>(null);
  useEffect(() => {
    const index = pendingFocusIndexRef.current;
    if (index === null) return;
    pendingFocusIndexRef.current = null;
    const buttons = removeButtonsRef.current.slice(0, items.length);
    buttons[Math.min(index, buttons.length - 1)]?.focus();
  }, [items.length]);
  return (
    <section
      data-web-shell-preview-selection
      aria-label={text.selected}
      className="max-h-[42%] shrink-0 space-y-2 overflow-auto rounded-lg border border-border bg-muted/40 p-2 text-xs"
    >
      <div aria-live="polite" className="font-medium">
        {text.selected} · {items.length}/{MAX_SELECTION}
      </div>
      {items.map(({ id, label, value, serialized }, index) => (
        <div
          key={id}
          className="flex items-start gap-1 rounded-md border border-border bg-background p-1"
        >
          <details className="min-w-0 flex-1">
            <summary className="cursor-pointer truncate rounded px-1 py-1.5 font-medium focus-visible:ring-2 focus-visible:ring-ring">
              <bdi dir="auto">{label}</bdi>{' '}
              <bdi dir="ltr" className="font-mono text-muted-foreground">
                {value}
              </bdi>
            </summary>
            <pre
              dir="auto"
              className="max-h-32 overflow-auto whitespace-pre-wrap p-1 [overflow-wrap:anywhere]"
            >
              {serialized}
            </pre>
          </details>
          <Button
            ref={(button) => {
              removeButtonsRef.current[index] = button;
            }}
            type="button"
            size="icon-sm"
            variant="ghost"
            aria-label={`${text.remove} ${label} ${value}`}
            onClick={() => {
              pendingFocusIndexRef.current = index;
              onRemove(id);
            }}
          >
            <XIcon />
          </Button>
        </div>
      ))}
      <Textarea
        rows={2}
        className="max-h-28 min-h-12 resize-none"
        aria-label={text.request}
        placeholder={text.request}
        data-web-preview-draft={request ? 'true' : 'false'}
        value={request}
        onChange={(event) => onRequestChange(event.target.value)}
      />
      {error && (
        <p
          key={errorKey}
          id={errorId}
          role="alert"
          className="text-destructive"
        >
          {error}
        </p>
      )}
      <div className="flex justify-end">
        <Button
          type="button"
          size="sm"
          disabled={!onAdd}
          aria-describedby={error ? errorId : undefined}
          onClick={() => onAdd?.(request.trim())}
        >
          {text.add}
        </Button>
      </div>
    </section>
  );
}
