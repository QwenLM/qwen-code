/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useRef, type RefObject } from 'react';
import { computePrependSkillTransaction } from '../components/composer/prependSkillInvocation';
import type { EditorHandle } from './useComposerCore';

interface SkillOwner {
  scope: string;
  sessionId?: string;
  client: object;
}

export function useSkillPrefill(
  editorRef: RefObject<EditorHandle | null>,
  { scope, sessionId, client }: SkillOwner,
  chatActive: boolean,
  blocked: boolean,
) {
  const pendingSkill = useRef<(SkillOwner & { name: string }) | null>(null);
  useEffect(() => {
    const pending = pendingSkill.current;
    if (!pending) return;
    pendingSkill.current = null;
    const editor = editorRef.current;
    if (
      !chatActive ||
      !editor ||
      blocked ||
      pending.sessionId !== sessionId ||
      pending.scope !== scope ||
      pending.client !== client
    ) {
      return;
    }
    const spec = computePrependSkillTransaction(
      editor.getText(),
      `/${pending.name}`,
    );
    if (spec) {
      editor.insertText(spec.changes.insert, {
        position: 'start',
        suppressSessionSuggestion: true,
      });
    }
    editor.focus();
  }, [blocked, chatActive, client, editorRef, scope, sessionId]);

  return (name: string) => {
    pendingSkill.current = { name, scope, sessionId, client };
  };
}
