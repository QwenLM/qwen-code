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
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    const { draft, sessionId, actions, editorRef } = options;
    const pending = draft?.pending;
    if (
      !draft ||
      !pending ||
      pending.sessionId !== sessionId ||
      (options.blocked && !pending.editOnly) ||
      !editorRef.current
    )
      return;
    // Claim before any await. Tab remounts and connection updates cannot replay a failed send.
    draft.pending = undefined;
    const { choices, text, images, files, metadata } = pending;
    const current = () =>
      mounted.current &&
      latest.current.draft === draft &&
      latest.current.sessionId === sessionId &&
      !latest.current.blocked;
    const editor = editorRef.current;
    const shellCommand = metadata?.shellMode
      ? text.startsWith('!')
        ? text.slice(1)
        : text
      : undefined;
    if (shellCommand !== undefined) {
      editor.editShellCommand(shellCommand, { focus: false });
    } else {
      editor.setText(text, { focus: false });
    }
    if (images) editor.restoreImages(images);
    if (files) editor.restoreFiles(files);
    if (metadata?.inputAnnotations)
      editor.restoreInputAnnotations?.(metadata.inputAnnotations);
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
      if (
        current() &&
        latest.current.submit(text, images, files, commit, metadata) !== false
      )
        commit();
    };
    setPreparing(true);
    void prepare()
      .catch((error) => {
        if (!current()) return;
        options.reportError(error, t('sideTask.promptFailed'));
      })
      .finally(() => {
        draft.preparing = false;
        setPreparing(false);
      });
  }, [options, t]);
  return preparing;
}
