/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useRef } from 'react';
import type { PromptFile, PromptImage } from '../../adapters/promptTypes';
import type {
  ComposerSubmitCommit,
  ComposerSubmitMetadata,
} from '../../hooks/useComposerCore';
import { useI18n } from '../../i18n';
import { SLASH_COMMAND_PATTERN } from '../../utils/slash-command-action';
import { hasComposerSubmissionAttachments } from '../composer/composer-compression-strip-policy';
import type { ManagedAgentProvider } from './managed-agent-provider';
import type { useManagedContextCompression } from './use-managed-context-compression';
import type { useManagedSkills } from './use-managed-skills';

export function useManagedCompressCommand({
  provider,
  clientId,
  sessionId,
  active,
  compression,
  skills,
  isSelected,
  hasPending,
  hasAttachments,
  notify,
}: {
  provider: ManagedAgentProvider;
  clientId: string;
  sessionId: string | undefined;
  active: boolean | undefined;
  compression: ReturnType<typeof useManagedContextCompression>;
  skills: ReturnType<typeof useManagedSkills>;
  isSelected: () => boolean;
  hasPending: () => boolean;
  hasAttachments: () => boolean;
  notify: (tone: 'error', message: string) => void;
}) {
  const { t, language } = useI18n();
  const latest = useRef({ active, compression });
  latest.current = { active, compression };
  const skillCheck = useRef<
    | {
        controller: AbortController;
        submittedText: string;
        attachments: boolean;
        metadata?: ComposerSubmitMetadata;
      }
    | undefined
  >(undefined);
  useEffect(
    () => () => {
      skillCheck.current?.controller.abort();
      skillCheck.current = undefined;
    },
    [provider, clientId, sessionId],
  );
  function notifyCompressionError() {
    notify(
      'error',
      t(
        latest.current.active
          ? 'managed.compression.busy'
          : 'contextUsage.compressUnavailable',
      ),
    );
  }

  const commands =
    compression.supported &&
    (!skills.supported || skills.loaded) &&
    !skills.skills.some(({ name }) => name.toLowerCase() === 'compress')
      ? [
          {
            name: 'compress',
            description: t('contextUsage.compress'),
            source: 'builtin-command' as const,
            displayCategory: 'system' as const,
          },
        ]
      : [];

  function canResume(metadata?: ComposerSubmitMetadata) {
    return (
      isSelected() && !hasPending() && metadata?.isCurrentDraft?.() !== false
    );
  }

  function hasInputAttachments(
    images?: PromptImage[],
    files?: PromptFile[],
    metadata?: ComposerSubmitMetadata,
  ) {
    return Boolean(
      hasComposerSubmissionAttachments(images, files, metadata) ||
        metadata?.draftTags?.length ||
        metadata?.draftReplyQuotes?.length ||
        metadata?.draftInputAnnotations?.length ||
        metadata?.assetReference ||
        hasAttachments(),
    );
  }

  function handle(
    submittedText: string,
    disabled: boolean,
    commit?: ComposerSubmitCommit,
    images?: PromptImage[],
    files?: PromptFile[],
    metadata?: ComposerSubmitMetadata,
  ) {
    if (!sessionId || metadata?.shellMode || hasPending()) return;
    // Tags and reply quotes can prefix the wire text before it reaches us.
    const text = (metadata?.draftText ?? submittedText).trim();
    const command = SLASH_COMMAND_PATTERN.exec(text)?.[1]?.toLowerCase();
    if (command !== 'compress') return;
    if (!isSelected()) return true;
    if (compression.isBlocked()) {
      notifyCompressionError();
      return true;
    }
    const attachments = hasInputAttachments(images, files, metadata);
    const pending = skillCheck.current;
    if (pending) {
      const sameDraft = pending.metadata?.isCurrentDraft
        ? pending.metadata.isCurrentDraft() !== false
        : pending.submittedText === text && pending.attachments === attachments;
      if (sameDraft) return true;
      pending.controller.abort();
      skillCheck.current = undefined;
    }
    if (skills.skills.some(({ name }) => name.toLowerCase() === command))
      return;
    return dispatch(sessionId);

    async function dispatch(target: string) {
      if (provider.skills && !skills.loaded) {
        // Paste and history recall can bypass the lazy slash menu entirely.
        const check = new AbortController();
        const current = {
          controller: check,
          submittedText: text,
          attachments,
          metadata,
        };
        skillCheck.current = current;
        try {
          const result = await provider.skills.list(target, {
            clientId,
            signal: check.signal,
          });
          if (check.signal.aborted || !canResume(metadata)) return true;
          if (latest.current.compression.isBlocked()) {
            notifyCompressionError();
            return true;
          }
          if (result.skills.some(({ name }) => name.toLowerCase() === command))
            return false;
        } catch {
          if (!check.signal.aborted && metadata?.isCurrentDraft?.() !== false)
            notify('error', t('managed.creationSkillsUnavailable'));
          return true;
        } finally {
          if (skillCheck.current === current) skillCheck.current = undefined;
        }
      }
      const current = latest.current;
      if (hasInputAttachments(images, files, metadata)) {
        notify('error', t('composerCompression.attachmentsUnsupported'));
      } else if (text.length > '/compress'.length) {
        notify(
          'error',
          {
            en: 'Managed sessions do not support custom instructions for /compress. Use /compress by itself.',
            'zh-CN':
              '托管会话的 /compress 不支持自定义指令。请单独输入 /compress。',
            'zh-TW':
              '受管會話的 /compress 不支援自訂指令。請單獨輸入 /compress。',
            ru: 'В управляемом сеансе /compress не принимает инструкции. Введите только /compress.',
            ar: 'لا تدعم الجلسات المُدارة تعليمات مخصصة مع ‎/compress. أدخل ‎/compress وحده.',
            ja: '管理セッションの /compress はカスタム指示に対応していません。/compress のみを入力してください。',
          }[language],
        );
      } else if (!current.compression.controls?.canCompress || disabled) {
        notifyCompressionError();
      } else {
        const outcome = await current.compression.controls.compress();
        if (
          (outcome === 'compressed' || outcome === 'noop') &&
          isSelected() &&
          metadata?.isCurrentDraft?.() !== false
        )
          commit?.();
      }
      return true;
    }
  }

  return { commands, handle, canResume };
}
