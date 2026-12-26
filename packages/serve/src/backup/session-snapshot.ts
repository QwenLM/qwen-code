/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

const sessionPath =
  /^projects\/[A-Za-z0-9-]{1,255}\/chats\/(?:archive\/)?([0-9a-fA-F-]{32,36})\.jsonl$/;

export function isSessionBackupPath(path: string): boolean {
  return (
    sessionPath.test(path) &&
    !/^projects\/(con|prn|aux|nul|com[1-9]|lpt[1-9])\//i.test(path)
  );
}

export function sessionValidator(path: string) {
  const sessionId = sessionPath.exec(path)?.[1];
  if (!sessionId) throw new Error('Invalid session path');
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  const parts: Buffer[] = [];
  let length = 0;
  return (data: Buffer) => {
    for (let start = 0; start < data.length; ) {
      const newline = data.indexOf(10, start);
      const part = data.subarray(start, newline < 0 ? data.length : newline);
      length += part.length;
      if (length > 8 * 1024 * 1024) throw new Error('Oversized session record');
      if (newline < 0) {
        parts.push(part);
        return;
      }
      const line = parts.length
        ? Buffer.concat([...parts, part], length)
        : part;
      parts.length = 0;
      length = 0;
      let record: Record<string, unknown> | null;
      try {
        const text = decoder.decode(line);
        if (!/\S/.test(text)) {
          start = newline + 1;
          continue;
        }
        record = JSON.parse(text);
      } catch {
        throw new Error('Invalid session record');
      }
      if (
        record?.['sessionId'] !== sessionId ||
        typeof record['uuid'] !== 'string' ||
        !record['uuid'] ||
        (record['parentUuid'] !== null &&
          typeof record['parentUuid'] !== 'string') ||
        typeof record['timestamp'] !== 'string' ||
        !Number.isFinite(Date.parse(record['timestamp'])) ||
        typeof record['cwd'] !== 'string' ||
        (record['version'] !== undefined &&
          typeof record['version'] !== 'string') ||
        typeof record['type'] !== 'string' ||
        !['user', 'assistant', 'tool_result', 'system'].includes(record['type'])
      ) {
        throw new Error('Invalid session record');
      }
      start = newline + 1;
    }
  };
}
