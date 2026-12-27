/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useMemo } from 'react';
import {
  capEscapedText,
  MAX_TOOL_PAYLOAD_LENGTH,
} from '../messages/toolFormatting';
import { fencedCodeBlock } from '../messages/ToolGroup';
import { Markdown } from '../messages/Markdown';
import styles from './tool-call-content.module.css';

/**
 * Valid JSON renders as a code block, an explicit language renders as that
 * code; anything else stays plain text.
 *
 * Kept free of daemon value imports so the managed host can reuse the same
 * presentation without crossing the chat-core/managed-host boundary.
 */
export function ToolCallDetail({
  text,
  limit = MAX_TOOL_PAYLOAD_LENGTH,
  language,
}: {
  text: string;
  limit?: number;
  language?: string;
}) {
  const json = useMemo(() => {
    if (language !== undefined) return undefined;
    try {
      JSON.parse(text);
      return text;
    } catch {
      return undefined;
    }
  }, [text, language]);
  const displayed = capEscapedText(json ?? text, limit);
  const fenceLanguage = language ?? (json !== undefined ? 'json' : undefined);
  return fenceLanguage !== undefined ? (
    <div className={styles.json}>
      <Markdown content={fencedCodeBlock(fenceLanguage, displayed)} />
    </div>
  ) : (
    <pre className={styles.detailBody}>{displayed}</pre>
  );
}
