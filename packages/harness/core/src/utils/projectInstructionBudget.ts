/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export const PROJECT_INSTRUCTION_LIMITS = {
  agentsMd: { fileBytes: 24 * 1024, totalBytes: 32 * 1024 },
  rules: { fileBytes: 8 * 1024, totalBytes: 16 * 1024 },
} as const;

export type ProjectInstructionKind = keyof typeof PROJECT_INSTRUCTION_LIMITS;
export type ProjectInstructionBytes = Record<ProjectInstructionKind, number>;

export const PROJECT_INSTRUCTION_TOTAL_BYTES: Readonly<ProjectInstructionBytes> = {
  agentsMd: PROJECT_INSTRUCTION_LIMITS.agentsMd.totalBytes,
  rules: PROJECT_INSTRUCTION_LIMITS.rules.totalBytes,
};

export const PROJECT_INSTRUCTION_BYTES = Symbol('projectInstructionBytes');
const PROJECT_RULE_ROOTS = Symbol('projectRuleRoots');

type ProjectInstructionByteMarker = {
  [PROJECT_INSTRUCTION_BYTES]?: ProjectInstructionBytes;
  [PROJECT_RULE_ROOTS]?: readonly string[];
};

export function markProjectInstructionBytes<T extends object>(
  value: T,
  bytes?: ProjectInstructionBytes,
): T {
  return bytes && (bytes.agentsMd > 0 || bytes.rules > 0)
    ? Object.assign(value, { [PROJECT_INSTRUCTION_BYTES]: bytes })
    : value;
}

export function getProjectInstructionBytes(
  value?: object,
): ProjectInstructionBytes | undefined {
  const marked = value as ProjectInstructionByteMarker | undefined;
  return marked?.[PROJECT_INSTRUCTION_BYTES];
}

export function markProjectRuleRoots<T extends object>(
  value: T,
  roots: readonly string[] | undefined,
): T {
  return roots ? Object.assign(value, { [PROJECT_RULE_ROOTS]: roots }) : value;
}

export function getProjectRuleRoots(value?: object): readonly string[] | undefined {
  return (value as ProjectInstructionByteMarker | undefined)?.[PROJECT_RULE_ROOTS];
}

export function formatInstructionReadHint(
  filePath: string,
  hasContent: boolean,
): string {
  const status = hasContent ? 'was truncated' : 'was omitted';
  return `The instruction file ${JSON.stringify(filePath)} ${status} by the automatic instruction budget. Use Read with offset and limit if you need more.`;
}

export function truncateInstructionContent(
  content: string,
  remainingBytes: number,
): string {
  if (remainingBytes <= 0) {
    return '';
  }
  if (Buffer.byteLength(content, 'utf8') <= remainingBytes) {
    return content;
  }

  const bytes = Buffer.from(content, 'utf8');
  let end = remainingBytes;
  // Exclude the entire code point if the budget ends inside it.
  while ((bytes[end] & 0xc0) === 0x80) {
    end--;
  }
  return bytes.subarray(0, end).toString('utf8');
}
