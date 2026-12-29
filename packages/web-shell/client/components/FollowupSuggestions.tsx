/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { LucideIcon } from 'lucide-react';
import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  type ReactNode,
  type RefObject,
} from 'react';
import { flushSync } from 'react-dom';
import { useI18n } from '../i18n';
import { followupKey } from '../daemon/useDaemonFollowupSuggestion';
import type { EditorHandle } from '../hooks/useComposerCore';
import {
  FollowupButton,
  FollowupSuggestionList,
  type FollowupSuggestionListEntry,
} from './FollowupSuggestionList';

export { FollowupButton };

export interface FollowupSuggestionsProps {
  readonly icon?: LucideIcon;
  readonly suggestions:
    | readonly string[]
    | readonly { label: string; prompt: string }[];
  readonly disabled?: boolean;
  readonly showSendControls?: boolean;
  readonly onDismiss?: () => void;
  readonly onDismissItem?: (text: string) => void;
  readonly groupSource?: string | readonly string[];
  readonly primaryHidden?: boolean;
  readonly onSelect: (label: string, edited?: string) => boolean | void;
}

export const FollowupSuggestions = memo(function FollowupSuggestions({
  suggestions,
  icon,
  disabled = false,
  showSendControls = false,
  groupSource,
  primaryHidden = false,
  onDismiss,
  onDismissItem,
  onSelect,
}: FollowupSuggestionsProps) {
  const { t } = useI18n();
  const firingRef = useRef(false);

  useEffect(() => {
    firingRef.current = false;
  }, [suggestions]);

  const items = useMemo(() => {
    const seen = new Set<string>();
    const out: FollowupSuggestionListEntry[] = [];
    for (const item of suggestions) {
      const text = typeof item === 'string' ? item : item.label;
      const key = followupKey(text);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      const prompt = typeof item === 'string' ? item : item.prompt;
      out.push({
        key,
        text,
        prompt,
        editorSource:
          typeof item === 'string' ? (groupSource ?? suggestions) : prompt,
      });
    }
    return out;
  }, [suggestions, groupSource]);

  function select(label: string, edited?: string) {
    if (disabled || firingRef.current) return false;
    firingRef.current = true;
    try {
      return (
        (edited === undefined ? onSelect(label) : onSelect(label, edited)) !==
        false
      );
    } finally {
      queueMicrotask(() => {
        firingRef.current = false;
      });
    }
  }

  if (items.length === 0) return null;

  return (
    <div
      className="mt-3 w-full min-w-0"
      data-web-shell-followup-chips
      role="group"
      aria-label={t('chat.followupSuggestions')}
    >
      <FollowupSuggestionList
        icon={icon}
        items={items}
        source={groupSource ?? suggestions}
        collapsible={typeof suggestions[0] === 'string' && !primaryHidden}
        showSendControls={showSendControls}
        disabled={disabled}
        onDismiss={onDismiss}
        onDismissItem={
          primaryHidden || items.length > 1 ? onDismissItem : undefined
        }
        onSelect={select}
      />
    </div>
  );
});

export function useFillFollowup(
  editorRef: RefObject<EditorHandle | null>,
  expand?: () => void,
) {
  return useCallback(
    (text: string) => {
      const editor = editorRef.current;
      if (!editor || editor.isShellMode()) return false;
      const draft = editor.getText();
      // The submit path also treats command prefixes in prompt mode specially.
      if (/^\s*[!/]/.test(draft)) return false;
      // The hidden textarea must be visible before insertText focuses it.
      if (expand) flushSync(expand);
      if (draft === text || draft.endsWith('\n' + text)) {
        editor.focus();
        return true;
      }
      const prefix = draft && !draft.endsWith('\n') ? '\n' : '';
      editor.insertText(prefix + text, { position: 'end' });
      return true;
    },
    [editorRef, expand],
  );
}

export interface UseFollowupTranscriptTailOptions {
  readonly leadingTail?: ReactNode;
  readonly leadingTailKey?: string;
  readonly suggestions: readonly string[] | undefined;
  readonly hidden?: boolean;
  readonly disabled?: boolean;
  readonly onDismiss?: () => void;
  readonly onDismissItem?: (text: string) => void;
  readonly groupSource?: string | readonly string[];
  readonly primaryHidden?: boolean;
  readonly onFill: (text: string) => boolean;
  readonly onCommitFollowup: () => void;
}

/**
 * Builds the transcript `tailContent` / `tailKey` pair that renders the
 * follow-up list beneath the latest turn (after any leading tail such as live
 * agent runs). The result is memoized so unrelated host re-renders do not
 * invalidate the transcript list.
 */
export function useFollowupTranscriptTail({
  leadingTail,
  leadingTailKey = 'followup-suggestions',
  suggestions,
  hidden = false,
  disabled = false,
  groupSource,
  primaryHidden = false,
  onDismiss,
  onDismissItem,
  onFill,
  onCommitFollowup,
}: UseFollowupTranscriptTailOptions): {
  tailContent: ReactNode | undefined;
  tailKey: string;
} {
  const hasFollowups = !hidden && (suggestions?.length ?? 0) > 0;
  const onSelect = useCallback(
    (text: string) => {
      if (onFill(text)) onCommitFollowup();
    },
    [onFill, onCommitFollowup],
  );
  const effectiveDisabled = hasFollowups && disabled;
  const tailContent = useMemo(() => {
    if (!hasFollowups) return leadingTail ?? undefined;
    return (
      <>
        {leadingTail}
        <FollowupSuggestions
          suggestions={suggestions ?? []}
          groupSource={groupSource}
          primaryHidden={primaryHidden}
          disabled={effectiveDisabled}
          onDismiss={onDismiss}
          onDismissItem={onDismissItem}
          onSelect={onSelect}
        />
      </>
    );
  }, [
    leadingTail,
    hasFollowups,
    groupSource,
    primaryHidden,
    suggestions,
    effectiveDisabled,
    onSelect,
    onDismiss,
    onDismissItem,
  ]);
  return { tailContent, tailKey: leadingTailKey };
}
