/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export function isSafeModelHistoryName(name: string): boolean {
  if (name.length === 0 || name.length > 128) return false;
  for (const ch of name) {
    const code = ch.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f || ch === '<' || ch === '>') return false;
  }
  return (
    !name.includes('//') &&
    !name.includes('@') &&
    !/^(?:https?|ftp|file|wss?|ssh|git|webdav|gopher|ldap|s3|smb|nfs|data|urn|mailto|tel)(?:[+.-][a-z0-9.-]+)*:/i.test(
      name,
    ) &&
    !/^[a-z][a-z0-9.-]*\+[a-z0-9+.-]*:/i.test(name) &&
    !/^[a-z][a-z0-9+.-]*:[^:]*\//i.test(name) &&
    !/^[a-z][a-z0-9+.-]*:[a-z][a-z0-9+.-]*:/i.test(name) &&
    !/(?:^|[:/])localhost(?:$|[:/])/i.test(name) &&
    !/^\d{1,3}(?:\.\d{1,3}){1,3}(?:[/:]|$)/.test(name) &&
    !/(?:^|[^\d])\d{1,3}(?:\.\d{1,3}){3}(?:[^\d]|$)/.test(name) &&
    !/^[0-9a-f]*:[0-9a-f:]*:[0-9a-f]*$/i.test(name) &&
    !/(?:^|[^a-z0-9-])[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}(?:$|[^a-z0-9-])/i.test(
      name,
    )
  );
}
