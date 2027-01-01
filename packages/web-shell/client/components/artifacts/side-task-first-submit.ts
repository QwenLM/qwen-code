/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  useEffect,
  useRef,
  useState,
  type ComponentProps,
  type RefObject,
} from 'react';
import type { ReasoningSelection } from '@qwen-code/sdk/daemon';
import type { DaemonSessionActions } from '@qwen-code/web-shell/daemon-react-sdk';
import type { EditorHandle } from '../../hooks/useComposerCore';
import {
  sameComposerTags,
  sameInputAnnotations,
} from '../../hooks/composer-submission';
import { useI18n } from '../../i18n';
import type { ChatEditor } from '../ChatEditor';

type Submit = ComponentProps<typeof ChatEditor>['onSubmit'];
export interface Choices {
  model?: string;
  effort?: ReasoningSelection;
  mode?: string;
  plan?: boolean;
  workflow?: boolean;
}
export interface SideTaskPendingPayload {
  editOnly?: boolean;
  sessionId: string;
  choices: Choices;
  text: string;
  images: Parameters<Submit>[1];
  files: Parameters<Submit>[2];
  metadata: Parameters<Submit>[4];
}
export interface SideTaskDraftState {
  focus?: () => void;
  discard?: () => void;
  choices?: Choices;
  creating?: Promise<void | { error: unknown }>;
  createError?: unknown;
  reportedError?: unknown;
  preparing?: boolean;
  childUnavailable?: boolean;
  recovered?: SideTaskPendingPayload;
  pending?: SideTaskPendingPayload;
  restore?: SideTaskPendingPayload;
  restoreOwner?: object;
  restoreInstance?: object;
  listeners?: Set<() => void>;
}

export function useSideTaskFirstSubmit(options: {
  draft?: SideTaskDraftState;
  sessionId?: string;
  blocked: boolean;
  actions: DaemonSessionActions;
  editorRef: RefObject<EditorHandle | null>;
  submit: Submit;
  allowedModes: readonly string[];
  setMode: (mode: string, plan: boolean) => Promise<boolean>;
  executionMode: string;
  planMode: boolean;
  reportError: (error: unknown, fallback: string) => void;
}) {
  const { t } = useI18n();
  const latest = useRef(options);
  latest.current = options;
  const [preparing, setPreparing] = useState(false);
  const mounted = useRef(false);
  const instanceToken = useRef<object>({});
  const restoreRef = useRef<
    { draft: SideTaskDraftState; pending: SideTaskPendingPayload } | undefined
  >(undefined);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    return () => {
      const restore = restoreRef.current;
      if (!restore) return;
      restore.draft.restore = restore.pending;
      restore.draft.restoreOwner = instanceToken.current;
      restore.draft.restoreInstance = undefined;
      queueMicrotask(() => {
        if (mounted.current) return;
        if (restore.draft.restore !== restore.pending) return;
        restore.draft.preparing = false;
        for (const listener of restore.draft.listeners ?? []) listener();
      });
    };
  }, []);
  useEffect(() => {
    const { draft, sessionId, actions, editorRef } = options;
    const pending = draft?.pending;
    if (!draft || !editorRef.current) return;
    const editor = editorRef.current;
    const restorePayload = (payload: SideTaskPendingPayload) => {
      const shellCommand = payload.metadata?.shellMode
        ? payload.text.startsWith('!')
          ? payload.text.slice(1)
          : payload.text
        : undefined;
      if (shellCommand !== undefined) {
        editor.editShellCommand(shellCommand, {
          focus: false,
          suppressHistory: true,
        });
      } else {
        editor.setText(payload.text, { focus: false });
      }
      if (payload.images) editor.restoreImages(payload.images);
      if (payload.files) editor.restoreFiles(payload.files);
      if (payload.metadata?.inputAnnotations)
        editor.restoreInputAnnotations?.(payload.metadata.inputAnnotations);
    };
    if (draft.restore && draft.restoreInstance !== instanceToken.current) {
      const restore = draft.restore;
      if (draft.restoreOwner === instanceToken.current) {
        draft.restore = undefined;
        draft.restoreOwner = undefined;
      } else {
        draft.preparing = false;
        const shellCommand = restore.metadata?.shellMode
          ? restore.text.startsWith('!')
            ? restore.text.slice(1)
            : restore.text
          : undefined;
        const renderedText = shellCommand ?? restore.text;
        const currentText = editor.getText();
        if (!currentText) {
          restorePayload(restore);
        } else if (currentText === renderedText) {
          if (shellCommand !== undefined) {
            editor.editShellCommand(shellCommand, {
              focus: false,
              suppressHistory: true,
            });
          }
          if (restore.images && !editor.getImages?.().length)
            editor.restoreImages(restore.images);
          if (restore.files && !editor.getFiles?.().length)
            editor.restoreFiles(restore.files);
          if (restore.metadata?.inputAnnotations)
            editor.restoreInputAnnotations?.(restore.metadata.inputAnnotations);
        } else {
          draft.restore = undefined;
          draft.restoreOwner = undefined;
        }
        if (draft.restore) {
          draft.restoreOwner = undefined;
          draft.restoreInstance = instanceToken.current;
        }
      }
    }
    if (
      !pending ||
      pending.sessionId !== sessionId ||
      (options.blocked && !pending.editOnly)
    )
      return;
    // Claim before any await. Tab remounts and connection updates cannot replay a failed send.
    draft.pending = undefined;
    restoreRef.current = pending.editOnly ? undefined : { draft, pending };
    const { choices, text, images, files, metadata } = pending;
    const current = () =>
      mounted.current &&
      latest.current.draft === draft &&
      latest.current.sessionId === sessionId &&
      !latest.current.blocked;
    restorePayload(pending);
    if (pending.editOnly) return;
    draft.preparing = true;
    const snapshot = <T>(items: readonly T[] | undefined) => [...(items ?? [])];
    const initialImages = snapshot(editor.getImages?.() ?? images);
    const initialFiles = snapshot(editor.getFiles?.() ?? files);
    const initialQuotes = snapshot(editor.getReplyQuotes?.());
    const initialTags = snapshot(editor.getTags?.());
    const initialInlineTags = snapshot(editor.getInlineTags?.());
    const initialAnnotations = snapshot(editor.getInputAnnotations?.());
    const initialShellMode = editor.isShellMode();
    const unchanged = <T>(current: readonly T[] | undefined, initial: T[]) => {
      const items = current ?? [];
      return (
        items.length === initial.length &&
        items.every((item, index) => item === initial[index])
      );
    };
    const expectedText = editor.getText();
    const commit = () => {
      if (
        !mounted.current ||
        latest.current.sessionId !== sessionId ||
        editor.getText() !== expectedText ||
        editor.isShellMode() !== initialShellMode ||
        !unchanged(editor.getImages?.() ?? images, initialImages) ||
        !unchanged(editor.getFiles?.() ?? files, initialFiles) ||
        !unchanged(editor.getReplyQuotes?.(), initialQuotes) ||
        !sameComposerTags(editor.getTags?.() ?? [], initialTags) ||
        !sameComposerTags(editor.getInlineTags?.() ?? [], initialInlineTags) ||
        !sameInputAnnotations(
          editor.getInputAnnotations?.() ?? [],
          initialAnnotations,
        )
      )
        return;
      editor.clearText(
        metadata?.shellMode ? { exitShellMode: true } : undefined,
      );
      editor.clearAttachments?.();
    };
    const prepare = async () => {
      if (choices.model) await actions.setModel(choices.model);
      if (choices.effort && current())
        await actions.setReasoningEffort(choices.effort, {
          persistModelPreference: false,
        });
      if (choices.workflow !== undefined && current())
        await actions.setWorkflowMode(choices.workflow);
      if ((choices.mode || choices.plan !== undefined) && current()) {
        const { allowedModes, setMode, executionMode, planMode } =
          latest.current;
        const mode = choices.mode ?? executionMode;
        if (
          !allowedModes.includes(mode) ||
          !(await setMode(mode, choices.plan ?? planMode))
        )
          throw new Error(t('sideTask.promptFailed'));
      }
      if (current()) {
        restoreRef.current = undefined;
        if (
          latest.current.submit(text, images, files, commit, metadata) !== false
        )
          commit();
      }
    };
    setPreparing(true);
    void prepare()
      .catch((error) => {
        if (!current()) return;
        options.reportError(error, t('sideTask.promptFailed'));
      })
      .finally(() => {
        draft.preparing = false;
        if (mounted.current) restoreRef.current = undefined;
        setPreparing(false);
      });
  }, [options, t]);
  return preparing;
}
