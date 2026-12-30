/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useState } from 'react';
import { XIcon } from 'lucide-react';
import type { WebShellComposerTag } from '../../customization';
import { useI18n } from '../../i18n';
import { selectionLabels } from '../../i18n/web-preview-selection';
import { randomUUID } from '../../utils/random-uuid';
import { Button } from '../ui/button';
import { Textarea } from '../ui/textarea';
import {
  formatPickedElementForComposer,
  type PickedElementPayload,
} from './preview-bridge';

export const MAX_SELECTION = 10;

export type AddPreviewSelection = (
  tags: WebShellComposerTag[],
  request: string,
) => boolean;

export function previewElementTag(element: PickedElementPayload, url: string) {
  const name =
    element.accessibleName || element.textPreview || element.selector;
  return {
    id: `preview:${randomUUID()}`,
    label: `<${element.tagName}> ${name}`.replace(/\s+/g, ' ').slice(0, 80),
    value: element.selector,
    serialized: formatPickedElementForComposer(element, url),
    removable: true,
  };
}

export function WebPreviewSelection({
  items,
  onRemove,
  onAdd,
}: {
  items: Array<ReturnType<typeof previewElementTag>>;
  onRemove: (id: string) => void;
  onAdd?: (request: string) => void;
}) {
  const { language } = useI18n();
  const text = selectionLabels[language];
  const [request, setRequest] = useState('');
  return (
    <section
      data-web-shell-preview-selection
      aria-label={text.selected}
      className="max-h-[42%] shrink-0 space-y-2 overflow-auto rounded-lg border border-border bg-muted/40 p-2 text-xs"
    >
      <div aria-live="polite" className="font-medium">
        {text.selected} · {items.length}/{MAX_SELECTION}
      </div>
      {items.map(({ id, label, value, serialized }) => (
        <div
          key={id}
          className="flex items-start gap-1 rounded-md border border-border bg-background p-1"
        >
          <details className="min-w-0 flex-1">
            <summary className="cursor-pointer truncate rounded px-1 py-1.5 font-medium focus-visible:ring-2 focus-visible:ring-ring">
              {label}{' '}
              <span className="font-mono text-muted-foreground">{value}</span>
            </summary>
            <pre
              dir="auto"
              className="max-h-32 overflow-auto whitespace-pre-wrap p-1 [overflow-wrap:anywhere]"
            >
              {serialized}
            </pre>
          </details>
          <Button
            type="button"
            size="icon-sm"
            variant="ghost"
            aria-label={`${text.remove} ${label}`}
            onClick={() => onRemove(id)}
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
        value={request}
        onChange={(event) => setRequest(event.target.value)}
      />
      <div className="flex justify-end">
        <Button
          type="button"
          size="sm"
          disabled={!onAdd}
          onClick={() => onAdd?.(request.trim())}
        >
          {text.add}
        </Button>
      </div>
    </section>
  );
}
