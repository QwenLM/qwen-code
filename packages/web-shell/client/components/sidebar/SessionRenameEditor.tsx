/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useRef, useState } from 'react';
import { Loader2Icon, SparklesIcon } from 'lucide-react';
import { useI18n } from '../../i18n';
import {
  useSessionTitleSuggestion,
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
  const inputRef = useRef<HTMLInputElement>(null);
  const { suggesting, cancelSuggest, handleSuggest, suggestLabel } =
    useSessionTitleSuggestion({
      onSuggestTitle,
      inputRef,
      t,
      onAccept: (next) => {
        setName(next);
        onDraftChange?.(next);
      },
      onError: onSuggestError,
    });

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
          cancelSuggest();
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
