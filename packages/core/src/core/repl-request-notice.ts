/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Content } from '@google/genai';
import type { CodeModeSession } from '../code-mode/session.js';
import { appendRequestOnlyText } from '../memory/request-context.js';
import { wrapSystemReminder } from './environmentContext.js';

export function createReplRequestNotice(
  repl: CodeModeSession | undefined,
  onDispatched: (() => void) | undefined,
) {
  const resumedRepl = repl?.resumeNoticePending ? repl : undefined;
  const replNotice = (pendingCompaction: boolean) => {
    if (resumedRepl) {
      return wrapSystemReminder(
        'Conversation history was restored. The JavaScript REPL is fresh; bindings from earlier exec calls are unavailable. Recreate the bindings you need.',
      );
    }
    const names = repl?.getCompactedBindingNames(pendingCompaction);
    return names
      ? wrapSystemReminder(
          `JavaScript REPL bindings still available after compaction: ${names}.`,
        )
      : '';
  };
  const withReplNotice = (contents: Content[], pendingCompaction = false) => {
    const notice = replNotice(pendingCompaction);
    return notice ? appendRequestOnlyText(contents, notice) : contents;
  };
  const onModelRequestDispatched = resumedRepl
    ? () => {
        resumedRepl.resumeNoticePending = false;
        onDispatched?.();
      }
    : onDispatched;

  return { withReplNotice, onModelRequestDispatched };
}
