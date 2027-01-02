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
import { parseReplyQuotesFromMessage } from '../../utils/reply-quote';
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
interface ChoiceProgress {
  model?: Promise<unknown>;
  modelDone?: boolean;
  effort?: Promise<unknown>;
  effortDone?: boolean;
  workflow?: Promise<unknown>;
  workflowDone?: boolean;
  mode?: Promise<boolean>;
  modeDone?: boolean;
}
export interface SideTaskPendingPayload {
  editOnly?: boolean;
  sessionId: string;
  choices: Choices;
  text: string;
  images: Parameters<Submit>[1];
  files: Parameters<Submit>[2];
  metadata: Parameters<Submit>[4];
  choiceProgress?: ChoiceProgress;
}
function hasChoiceSelection(choices: Choices): boolean {
  return Boolean(
    choices.model ||
      choices.effort ||
      choices.workflow !== undefined ||
      choices.mode ||
      choices.plan !== undefined,
  );
}
export interface SideTaskDraftState {
  focus?: () => void;
  discard?: () => void;
  choices?: Choices;
  creating?: Promise<void | { error: unknown }>;
  createError?: unknown;
  reportedError?: unknown;
  preparing?: boolean;
  preparingOwner?: object;
  childUnavailable?: boolean;
  recovered?: SideTaskPendingPayload;
  pending?: SideTaskPendingPayload;
  restore?: SideTaskPendingPayload;
  restoreOwner?: object;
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
    const token = instanceToken.current;
    return () => {
      const restore = restoreRef.current;
      if (!restore) return;
      restore.draft.restore = restore.pending;
      restore.draft.restoreOwner = token;
      queueMicrotask(() => {
        if (mounted.current) return;
        const owned = restore.draft.preparingOwner === token;
        if (owned) {
          restore.draft.preparing = false;
          restore.draft.preparingOwner = undefined;
        }
        if (owned || restore.draft.restore === restore.pending)
          for (const listener of restore.draft.listeners ?? []) listener();
      });
    };
  }, []);
  useEffect(() => {
    const { draft, sessionId, actions, editorRef } = options;
    const pending = draft?.pending;
    if (!draft || !editorRef.current) return;
    const editor = editorRef.current;
    const current = () =>
      mounted.current &&
      latest.current.draft === draft &&
      latest.current.sessionId === sessionId &&
      !latest.current.blocked;
    const applyChoices = async (
      choices: Choices,
      progress: ChoiceProgress,
    ): Promise<boolean> => {
      if (!current()) return false;
      if (choices.model && !progress.modelDone) {
        const request = (progress.model ??= actions.setModel(choices.model));
        try {
          await request;
        } catch (error) {
          delete progress.model;
          throw error;
        }
        progress.modelDone = true;
      }
      if (!current()) return false;
      if (choices.effort && !progress.effortDone) {
        const effort = choices.effort;
        const request = (progress.effort ??= actions.setReasoningEffort(
          effort,
          { persistModelPreference: false },
        ));
        try {
          await request;
        } catch (error) {
          delete progress.effort;
          throw error;
        }
        progress.effortDone = true;
      }
      if (!current()) return false;
      if (choices.workflow !== undefined && !progress.workflowDone) {
        const workflow = choices.workflow;
        const request = (progress.workflow ??=
          actions.setWorkflowMode(workflow));
        try {
          await request;
        } catch (error) {
          delete progress.workflow;
          throw error;
        }
        progress.workflowDone = true;
      }
      if (!current()) return false;
      if ((choices.mode || choices.plan !== undefined) && !progress.modeDone) {
        const { allowedModes, setMode, executionMode, planMode } =
          latest.current;
        const mode = choices.mode ?? executionMode;
        if (!allowedModes.includes(mode))
          throw new Error(t('sideTask.promptFailed'));
        const request = (progress.mode ??= setMode(
          mode,
          choices.plan ?? planMode,
        ));
        let applied: boolean;
        try {
          applied = await request;
        } catch (error) {
          delete progress.mode;
          throw error;
        }
        if (!applied) {
          delete progress.mode;
          throw new Error(t('sideTask.promptFailed'));
        }
        progress.modeDone = true;
      }
      return current();
    };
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
    if (draft.restore && !options.blocked) {
      const restore = draft.restore;
      const sameInstance = draft.restoreOwner === instanceToken.current;
      draft.restore = undefined;
      draft.restoreOwner = undefined;
      if (!sameInstance) {
        draft.preparing = false;
        const shellCommand = restore.metadata?.shellMode
          ? restore.text.startsWith('!')
            ? restore.text.slice(1)
            : restore.text
          : undefined;
        const parsedRestore = parseReplyQuotesFromMessage(restore.text);
        const renderedText = shellCommand ?? parsedRestore.body;
        const currentText = editor.getText();
        const currentImages = editor.getImages?.() ?? [];
        const currentFiles = editor.getFiles?.() ?? [];
        const hasContent =
          currentText.length > 0 ||
          currentImages.length > 0 ||
          currentFiles.length > 0;
        let payloadApplied = false;
        if (!hasContent) {
          restorePayload(restore);
          payloadApplied = true;
        } else if (currentText === renderedText) {
          payloadApplied = true;
          if (
            shellCommand !== undefined &&
            !editor.isShellMode() &&
            !editor.hasAttachments() &&
            !editor.getTags?.().length &&
            !editor.getReplyQuotes?.().length
          ) {
            editor.editShellCommand(shellCommand, {
              focus: false,
              suppressHistory: true,
            });
          }
          const missingImages = (restore.images ?? []).filter(
            (item) =>
              !currentImages.some(
                (current) =>
                  current.media_type === item.media_type &&
                  current.data === item.data,
              ),
          );
          if (missingImages.length) editor.restoreImages(missingImages);
          const missingFiles = (restore.files ?? []).filter(
            (item) =>
              !currentFiles.some(
                (current) =>
                  current.media_type === item.media_type &&
                  current.name === item.name &&
                  current.text === item.text &&
                  current.attachmentId === item.attachmentId &&
                  current.size === item.size,
              ),
          );
          if (missingFiles.length) editor.restoreFiles(missingFiles);
          if (restore.metadata?.inputAnnotations) {
            const quoteOffset =
              shellCommand === undefined && parsedRestore.quotes.length > 0
                ? parsedRestore.bodyStartOffset
                : 0;
            const annotations =
              quoteOffset > 0
                ? restore.metadata.inputAnnotations
                    .filter((annotation) => annotation.start >= quoteOffset)
                    .map((annotation) => ({
                      ...annotation,
                      start: annotation.start - quoteOffset,
                      end: annotation.end - quoteOffset,
                    }))
                : restore.metadata.inputAnnotations;
            editor.restoreInputAnnotations?.(annotations);
          }
        }
        if (
          payloadApplied &&
          restore.choices &&
          hasChoiceSelection(restore.choices)
        ) {
          const choices = restore.choices;
          const progress = (restore.choiceProgress ??= {});
          const token = instanceToken.current;
          draft.preparing = true;
          draft.preparingOwner = token;
          restoreRef.current = { draft, pending: restore };
          setPreparing(true);
          const finish = () => {
            if (!mounted.current) return;
            restoreRef.current = undefined;
            if (draft.preparingOwner === token) {
              draft.preparing = false;
              draft.preparingOwner = undefined;
            }
            setPreparing(false);
          };
          const suspend = () => {
            if (!mounted.current) return;
            restoreRef.current = undefined;
            if (draft.preparingOwner === token) {
              draft.preparing = false;
              draft.preparingOwner = undefined;
            }
            draft.restore = restore;
            draft.restoreOwner = undefined;
            setPreparing(false);
            for (const listener of draft.listeners ?? []) listener();
          };
          void applyChoices(choices, progress).then(
            (completed) => {
              if (!mounted.current) return;
              if (!completed) {
                if (
                  latest.current.draft === draft &&
                  latest.current.sessionId === sessionId
                )
                  suspend();
                else finish();
                return;
              }
              finish();
            },
            (error) => {
              if (!mounted.current) return;
              if (
                !current() &&
                latest.current.draft === draft &&
                latest.current.sessionId === sessionId
              ) {
                suspend();
                return;
              }
              if (current())
                options.reportError(error, t('sideTask.promptFailed'));
              finish();
            },
          );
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
    restorePayload(pending);
    if (pending.editOnly) return;
    draft.preparing = true;
    draft.preparingOwner = instanceToken.current;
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
      const progress = (pending.choiceProgress ??= {});
      if (!(await applyChoices(choices, progress))) return;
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
        if (draft.preparingOwner !== instanceToken.current) return;
        draft.preparing = false;
        draft.preparingOwner = undefined;
        if (mounted.current) restoreRef.current = undefined;
        setPreparing(false);
      });
  }, [options, t]);
  return preparing;
}
