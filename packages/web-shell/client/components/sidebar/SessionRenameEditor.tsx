/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useRef, useState } from 'react';
import { Loader2Icon, SparklesIcon } from 'lucide-react';
import { useI18n } from '../../i18n';
import {
  describeSessionTitleSuggestionFailure,
  type SessionTitleSuggestionHandler,
} from './sessionTitleSuggestion';
import styles from './WebShellSidebar.module.css';

export interface SessionRenameEditorProps {
  label: string;
  /** Restores an in-progress draft after the row moves or remounts. */
  initialName?: string;
  /** Records the draft outside the editor so a remount cannot lose it. */
  onDraftChange?: (displayName: string) => void;
  onCommit: (displayName: string) => void;
  onCancel: () => void;
  onSuggestTitle?: SessionTitleSuggestionHandler;
  onSuggestError?: (err: unknown, fallbackMessage: string) => void;
}

/**
 * Keeps the draft local to the input. Lifting it into WebShellSidebar made
 * every keystroke rebuild the whole (fully expanded) session list, because
 * the row renderer depends on the sidebar's editing state.
 */
export function SessionRenameEditor({
  label,
  initialName,
  onDraftChange,
  onCommit,
  onCancel,
  onSuggestTitle,
  onSuggestError,
}: SessionRenameEditorProps) {
  const { t } = useI18n();
  const [name, setName] = useState(initialName ?? label);
  const [suggesting, setSuggesting] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const abortRef = useRef<AbortController | null>(null);
  const rafRef = useRef<number | null>(null);

  const cancelPendingFocus = () => {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
  };

  const cancelSuggest = () => {
    cancelPendingFocus();
    const active = abortRef.current;
    if (active) {
      abortRef.current = null;
      active.abort();
    }
    setSuggesting(false);
  };

  useEffect(
    () => () => {
      cancelPendingFocus();
      abortRef.current?.abort();
      abortRef.current = null;
    },
    [],
  );

  const handleSuggest = async () => {
    if (!onSuggestTitle || suggesting) return;
    cancelPendingFocus();
    // Keep focus inside the input so disabling the button cannot drop focus
    // to document.body and trigger the form's blur-to-cancel handler.
    inputRef.current?.focus();
    const controller = new AbortController();
    abortRef.current = controller;
    setSuggesting(true);
    try {
      const result = await onSuggestTitle(controller.signal);
      if (controller.signal.aborted || abortRef.current !== controller) return;
      abortRef.current = null;
      setSuggesting(false);
      const suggested = result.title?.trim() ?? '';
      if (suggested) {
        const next = suggested.slice(0, 256);
        setName(next);
        onDraftChange?.(next);
        rafRef.current = requestAnimationFrame(() => {
          rafRef.current = null;
          inputRef.current?.focus();
          inputRef.current?.select();
        });
      } else if (result.reason !== 'aborted') {
        onSuggestError?.(
          null,
          describeSessionTitleSuggestionFailure(result.reason, t),
        );
      }
    } catch (err) {
      if (controller.signal.aborted || abortRef.current !== controller) return;
      abortRef.current = null;
      setSuggesting(false);
      onSuggestError?.(err, t('sidebar.renameAiSuggestFailed'));
    }
  };

  const suggestLabel = suggesting
    ? t('sidebar.renameAiSuggesting')
    : t('sidebar.renameAiSuggest');

  return (
    <form
      className={styles.renameForm}
      onClick={(event) => event.stopPropagation()}
      onKeyDown={(event) => event.stopPropagation()}
      onDoubleClick={(event) => event.stopPropagation()}
      onBlur={(event) => {
        if (
          event.relatedTarget instanceof Node &&
          event.currentTarget.contains(event.relatedTarget)
        ) {
          return;
        }
        cancelSuggest();
        onCancel();
      }}
      onSubmit={(event) => {
        event.preventDefault();
        cancelSuggest();
        onCommit(name);
      }}
    >
      <input
        ref={inputRef}
        autoFocus
        aria-label={`${t('sidebar.rename')}: ${label}`}
        className={
          onSuggestTitle
            ? `${styles.renameInput} ${styles.renameInputWithAction}`
            : styles.renameInput
        }
        maxLength={256}
        value={name}
        onChange={(event) => {
          if (abortRef.current) cancelSuggest();
          setName(event.target.value);
          onDraftChange?.(event.target.value);
        }}
        onKeyDown={(event) => {
          if (event.key === 'Escape') {
            event.preventDefault();
            cancelSuggest();
            onCancel();
          }
        }}
      />
      {onSuggestTitle && (
        <button
          type="button"
          className={styles.renameAiButton}
          disabled={suggesting}
          aria-busy={suggesting || undefined}
          aria-label={suggestLabel}
          title={suggestLabel}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => void handleSuggest()}
        >
          {suggesting ? (
            <Loader2Icon
              size={13}
              aria-hidden="true"
              className={styles.renameAiSpinner}
            />
          ) : (
            <SparklesIcon size={13} aria-hidden="true" />
          )}
        </button>
      )}
    </form>
  );
}
