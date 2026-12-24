/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export const PR_REVIEW_GUIDE_PROMPT_MAX_BYTES = 28_000;
export const PR_REVIEW_GUIDE_MAX_STOPS = 12;
export const PR_REVIEW_GUIDE_MAX_CHANGES_PER_STOP = 6;
export const PR_REVIEW_GUIDE_MAX_QUESTIONS_PER_STOP = 4;
export const PR_REVIEW_GUIDE_SUMMARY_MAX_CHARS = 1_200;
export const PR_REVIEW_GUIDE_TITLE_MAX_CHARS = 140;
export const PR_REVIEW_GUIDE_STOP_SUMMARY_MAX_CHARS = 800;
export const PR_REVIEW_GUIDE_ITEM_MAX_CHARS = 240;
export const PR_REVIEW_GUIDE_LOOK_CLOSELY_MAX_CHARS = 500;
export const PR_REVIEW_GUIDE_REASON_MAX_CHARS = 80;
export const PR_REVIEW_GUIDE_PATCH_PER_FILE_MAX_BYTES = 3_600;
export const PR_REVIEW_GUIDE_BODY_MAX_CHARS = 2_000;

export type PrReviewGuideFileStatus =
  | 'added'
  | 'modified'
  | 'removed'
  | 'renamed'
  | 'copied'
  | 'changed';

export type PrReviewGuideLookCloselyKind =
  | 'risk'
  | 'tradeoff'
  | 'contract'
  | 'product'
  | 'accessibility';

export interface PrReviewGuideLookClosely {
  kind: PrReviewGuideLookCloselyKind;
  note: string;
}

export interface PrReviewGuideFileRef {
  path: string;
  previousPath?: string;
  status: PrReviewGuideFileStatus;
  additions: number;
  deletions: number;
  note?: string;
}

export interface PrReviewGuideStop {
  id: string;
  title: string;
  summary: string;
  files: PrReviewGuideFileRef[];
  changes: string[];
  lookClosely?: PrReviewGuideLookClosely;
  questions?: string[];
}

export interface PrReviewGuideMechanicalFile {
  path: string;
  previousPath?: string;
  status: PrReviewGuideFileStatus;
  additions: number;
  deletions: number;
  reason: string;
}

export interface PrReviewGuide {
  headSha: string;
  baseSha?: string;
  generatedAt: string;
  model?: string;
  summary: string;
  stops: PrReviewGuideStop[];
  mechanicalFiles: PrReviewGuideMechanicalFile[];
  totalFiles: number;
  filesTruncated?: boolean;
}

export interface PrReviewGuideInputFile {
  path: string;
  previousPath?: string;
  status: PrReviewGuideFileStatus;
  additions: number;
  deletions: number;
  patch?: string;
}

export interface PrReviewGuideInput {
  number: number;
  title: string;
  body: string;
  author?: string;
  baseRefName?: string;
  headRefName?: string;
  headSha: string;
  baseSha?: string;
  files: readonly PrReviewGuideInputFile[];
  totalFiles?: number;
  filesTruncated?: boolean;
}

const VALID_FILE_STATUSES = new Set<PrReviewGuideFileStatus>([
  'added',
  'modified',
  'removed',
  'renamed',
  'copied',
  'changed',
]);

const VALID_LOOK_CLOSELY_KINDS = new Set<PrReviewGuideLookCloselyKind>([
  'risk',
  'tradeoff',
  'contract',
  'product',
  'accessibility',
]);

const LOCKFILE_BASENAMES = new Set([
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'bun.lock',
  'bun.lockb',
  'cargo.lock',
  'gemfile.lock',
  'poetry.lock',
  'go.sum',
  'composer.lock',
  'uv.lock',
  'podfile.lock',
  'gradle.lockfile',
  'flake.lock',
  'npm-shrinkwrap.json',
]);

export function normalizePrFileStatus(value: unknown): PrReviewGuideFileStatus {
  if (
    typeof value === 'string' &&
    VALID_FILE_STATUSES.has(value as PrReviewGuideFileStatus)
  ) {
    return value as PrReviewGuideFileStatus;
  }
  return 'modified';
}

function normalizePathSlashes(rawPath: string): string {
  return rawPath.replace(/\\/g, '/').trim();
}

function stripLeadingDiffPrefix(rawPath: string): string {
  const normalized = normalizePathSlashes(rawPath);
  if (normalized.startsWith('./')) return normalized.slice(2);
  if (normalized.startsWith('a/') || normalized.startsWith('b/')) {
    return normalized.slice(2);
  }
  return normalized;
}

function nonNegativeInt(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : 0;
}

function stripDisallowedControlChars(
  value: string,
  preserveLineBreaks: boolean,
): string {
  let out = '';
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    const keep =
      code > 0x1f && code !== 0x7f
        ? true
        : code === 0x09 ||
          (preserveLineBreaks && (code === 0x0a || code === 0x0d));
    if (keep) out += value[i];
  }
  return out;
}

function replaceInlineSeparators(value: string): string {
  let out = '';
  for (const char of value) {
    const code = char.codePointAt(0)!;
    const isBreakOrSeparator =
      code === 0x0a ||
      code === 0x0d ||
      code === 0x0b ||
      code === 0x0c ||
      (code >= 0x1c && code <= 0x1f) ||
      code === 0x85;
    out += isBreakOrSeparator ? ' ' : char;
  }
  return out;
}

function cleanInlineText(value: unknown, maxChars: number): string {
  if (typeof value !== 'string') return '';
  // Convert line breaks and separator controls to spaces before stripping
  // control characters so inline text never glues adjacent words together.
  const collapsed = stripDisallowedControlChars(
    replaceInlineSeparators(value),
    false,
  )
    .replace(/\s+/g, ' ')
    .trim();
  if (collapsed.length <= maxChars) return collapsed;
  return `${collapsed.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
}

function cleanMultilineText(value: unknown, maxChars: number): string {
  if (typeof value !== 'string') return '';
  const sanitized = stripDisallowedControlChars(
    value.replace(/\r\n?/g, '\n'),
    true,
  ).trim();
  if (sanitized.length <= maxChars) return sanitized;
  return `${sanitized.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
}

export function truncateUtf8Bytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return '';
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;

  let bytes = 0;
  let endIndex = 0;
  for (let i = 0; i < text.length; ) {
    const codePoint = text.codePointAt(i)!;
    const step = codePoint > 0xffff ? 2 : 1;
    const charBytes =
      codePoint <= 0x7f
        ? 1
        : codePoint <= 0x7ff
          ? 2
          : codePoint <= 0xffff
            ? 3
            : 4;
    if (bytes + charBytes > maxBytes) break;
    bytes += charBytes;
    i += step;
    endIndex = i;
  }
  return text.slice(0, endIndex);
}

/**
 * Deterministically classify files that reviewers normally collapse rather than
 * tour step-by-step: lockfiles, snapshots, generated/minified assets, and
 * zero-diff renames.
 */
export function classifyMechanicalPrFile(
  file: Pick<
    PrReviewGuideInputFile,
    'path' | 'status' | 'additions' | 'deletions'
  >,
): string | undefined {
  const normalized = normalizePathSlashes(file.path).toLowerCase();
  const segments = normalized.split('/').filter(Boolean);
  const base = segments[segments.length - 1] ?? '';

  if (LOCKFILE_BASENAMES.has(base)) {
    return 'lockfile';
  }
  if (
    base.endsWith('.snap') ||
    segments.includes('__snapshots__') ||
    segments.includes('snapshots')
  ) {
    return 'snapshot';
  }
  if (
    base.includes('.generated.') ||
    base.includes('.gen.') ||
    base.endsWith('.pb.go') ||
    base.endsWith('.pb.ts') ||
    base.endsWith('.g.dart') ||
    base.endsWith('.min.js') ||
    base.endsWith('.min.css') ||
    base.endsWith('.js.map') ||
    base.endsWith('.css.map') ||
    base.endsWith('.d.ts.map') ||
    segments.includes('generated') ||
    segments.includes('dist')
  ) {
    return 'generated';
  }
  if (
    file.status === 'renamed' &&
    nonNegativeInt(file.additions) === 0 &&
    nonNegativeInt(file.deletions) === 0
  ) {
    return 'rename_only';
  }
  return undefined;
}

function patchPriorityScore(filePath: string): number {
  const lower = normalizePathSlashes(filePath).toLowerCase();
  const base = lower.split('/').pop() ?? '';
  if (
    lower.includes('.test.') ||
    lower.includes('.spec.') ||
    lower.includes('/__tests__/') ||
    lower.startsWith('test/') ||
    lower.startsWith('tests/')
  ) {
    return 2;
  }
  if (
    base.endsWith('.md') ||
    base.endsWith('.mdx') ||
    base.endsWith('.txt') ||
    lower.startsWith('docs/')
  ) {
    return 3;
  }
  if (
    base.endsWith('.json') ||
    base.endsWith('.yaml') ||
    base.endsWith('.yml') ||
    base.endsWith('.toml')
  ) {
    return 1;
  }
  return 0;
}

function deduplicateInputFiles(
  files: readonly PrReviewGuideInputFile[],
): PrReviewGuideInputFile[] {
  const seen = new Set<string>();
  const out: PrReviewGuideInputFile[] = [];
  for (const raw of files) {
    const path = normalizePathSlashes(raw.path);
    if (!path || seen.has(path)) continue;
    seen.add(path);
    const previousPath =
      typeof raw.previousPath === 'string' && raw.previousPath.trim()
        ? normalizePathSlashes(raw.previousPath)
        : undefined;
    out.push({
      path,
      ...(previousPath && previousPath !== path ? { previousPath } : {}),
      status: normalizePrFileStatus(raw.status),
      additions: nonNegativeInt(raw.additions),
      deletions: nonNegativeInt(raw.deletions),
      ...(typeof raw.patch === 'string' && raw.patch.trim().length > 0
        ? { patch: raw.patch }
        : {}),
    });
  }
  return out;
}

const GUIDE_PROMPT_INSTRUCTIONS = [
  'You are preparing a concise, structured Pull Request Review Guide for a code reviewer.',
  'Return ONLY one valid JSON object matching this exact shape (no prose or markdown outside the JSON):',
  '{',
  '  "summary": "1-3 concise sentences explaining the overall change and review focus",',
  '  "stops": [',
  '    {',
  '      "id": "kebab-case-slug",',
  '      "title": "Short ordered stop title",',
  '      "summary": "Why this stop matters and what changed",',
  '      "files": [{ "path": "exact/path/from/list", "note": "Optional brief per-file role" }],',
  '      "changes": ["Concrete key change bullet (1-6 short items)"],',
  '      "lookClosely": { "kind": "risk|tradeoff|contract|product|accessibility", "note": "Optional high-signal review point" },',
  '      "questions": ["Optional sharp review question (0-4 items)"]',
  '    }',
  '  ],',
  '  "mechanicalFiles": [{ "path": "exact/path/from/list", "reason": "lockfile|snapshot|generated|rename_only" }]',
  '}',
  '',
  'Rules:',
  '- Order stops in the best human reading order (contracts/core logic before wiring/UI/tests).',
  '- Every non-mechanical changed file from the list MUST appear in exactly one stop.',
  '- Put lockfiles, snapshots, generated files, and pure renames in mechanicalFiles; do not duplicate any path across stops and mechanicalFiles.',
  '- Only cite file paths that appear verbatim in the Changed Files list below. Never invent paths.',
  '- Keep summaries, changes, and lookClosely notes concise and scannable on mobile screens.',
  '- Omit lookClosely when a stop has no notable risk, tradeoff, contract, product, or accessibility decision.',
  '- Match the language of the PR title/description for prose while keeping file paths and identifiers verbatim.',
].join('\n');

/**
 * Build a strictly UTF-8 byte-bounded prompt for workspace stateless generation
 * (always within `GENERATION_MAX_PROMPT_BYTES = 32 KiB`).
 */
export function buildPrReviewGuidePrompt(
  input: PrReviewGuideInput,
  options?: { maxPromptBytes?: number },
): string {
  const maxBytes = Math.max(
    4_096,
    Math.min(
      PR_REVIEW_GUIDE_PROMPT_MAX_BYTES,
      options?.maxPromptBytes ?? PR_REVIEW_GUIDE_PROMPT_MAX_BYTES,
    ),
  );
  const files = deduplicateInputFiles(input.files);
  const totalFiles = Math.max(files.length, nonNegativeInt(input.totalFiles));

  const headerLines = [
    GUIDE_PROMPT_INSTRUCTIONS,
    '',
    '## Pull Request',
    `PR: #${input.number} — ${cleanInlineText(input.title, 200) || `PR #${input.number}`}`,
    ...(input.author ? [`Author: @${cleanInlineText(input.author, 80)}`] : []),
    ...(input.baseRefName || input.headRefName
      ? [
          `Branches: ${cleanInlineText(input.headRefName ?? '', 120)} -> ${cleanInlineText(input.baseRefName ?? '', 120)}`,
        ]
      : []),
    `Head SHA: ${cleanInlineText(input.headSha, 64)}`,
    `Changed files: ${totalFiles}${input.filesTruncated || totalFiles > files.length ? ` (showing first ${files.length})` : ''}`,
  ];
  const body = cleanMultilineText(input.body, PR_REVIEW_GUIDE_BODY_MAX_CHARS);
  if (body) {
    headerLines.push('', '### PR Description', body);
  }

  const headerText = `${headerLines.join('\n')}\n\n## Changed Files\n`;
  let prompt = headerText;
  let remainingBytes = maxBytes - Buffer.byteLength(prompt, 'utf8');

  const nonMechanical: PrReviewGuideInputFile[] = [];
  const mechanical: Array<{ file: PrReviewGuideInputFile; reason: string }> =
    [];
  for (const file of files) {
    const reason = classifyMechanicalPrFile(file);
    if (reason) {
      mechanical.push({ file, reason });
    } else {
      nonMechanical.push(file);
    }
  }

  // Reserve a small cushion for the patches header and truncation notice so the
  // file inventory cannot crowd out the closing lines or breach the cap.
  const orderedInventory = [
    ...nonMechanical.map((file) => ({ file, reason: undefined })),
    ...mechanical,
  ];
  let omittedInventoryCount = 0;
  for (let i = 0; i < orderedInventory.length; i += 1) {
    const { file, reason } = orderedInventory[i]!;
    const renamePart = file.previousPath ? ` (from ${file.previousPath})` : '';
    const mechPart = reason ? ` [mechanical:${reason}]` : '';
    const line = `- ${file.path}${renamePart} [${file.status}] (+${file.additions}/-${file.deletions})${mechPart}\n`;
    const lineBytes = Buffer.byteLength(line, 'utf8');
    if (lineBytes + 128 > remainingBytes) {
      omittedInventoryCount = orderedInventory.length - i;
      break;
    }
    prompt += line;
    remainingBytes -= lineBytes;
  }
  if (omittedInventoryCount > 0) {
    const note = `- ... (${omittedInventoryCount} additional files omitted from prompt due to size budget)\n`;
    const noteBytes = Buffer.byteLength(note, 'utf8');
    if (noteBytes <= remainingBytes) {
      prompt += note;
      remainingBytes -= noteBytes;
    }
  }

  const patchCandidates = [...nonMechanical]
    .filter((file) => Boolean(file.patch))
    .sort(
      (a, b) =>
        patchPriorityScore(a.path) - patchPriorityScore(b.path) ||
        b.additions + b.deletions - (a.additions + a.deletions) ||
        a.path.localeCompare(b.path),
    );

  if (patchCandidates.length > 0 && remainingBytes > 512) {
    const sectionHeader = '\n## Diff Excerpts (Non-Mechanical Files)\n';
    const sectionHeaderBytes = Buffer.byteLength(sectionHeader, 'utf8');
    if (sectionHeaderBytes < remainingBytes) {
      prompt += sectionHeader;
      remainingBytes -= sectionHeaderBytes;

      let omittedPatchCount = 0;
      for (let i = 0; i < patchCandidates.length; i += 1) {
        const file = patchCandidates[i]!;
        const fileHeader = `\n### ${file.path} (+${file.additions}/-${file.deletions})\n\`\`\`diff\n`;
        const fileFooter = '\n```\n';
        const overhead =
          Buffer.byteLength(fileHeader, 'utf8') +
          Buffer.byteLength(fileFooter, 'utf8');
        const reserveForTail = 96;
        const availableForPatch = Math.min(
          PR_REVIEW_GUIDE_PATCH_PER_FILE_MAX_BYTES,
          remainingBytes - overhead - reserveForTail,
        );
        if (availableForPatch < 200) {
          omittedPatchCount = patchCandidates.length - i;
          break;
        }
        const rawPatch = file.patch!.replace(/\r\n?/g, '\n').trim();
        let excerpt = rawPatch;
        if (Buffer.byteLength(rawPatch, 'utf8') > availableForPatch) {
          const suffix = '\n... (patch truncated)';
          const trimmed = truncateUtf8Bytes(
            rawPatch,
            Math.max(64, availableForPatch - Buffer.byteLength(suffix, 'utf8')),
          );
          excerpt = `${trimmed.trimEnd()}${suffix}`;
        }
        const block = `${fileHeader}${excerpt}${fileFooter}`;
        const blockBytes = Buffer.byteLength(block, 'utf8');
        if (blockBytes > remainingBytes) {
          omittedPatchCount = patchCandidates.length - i;
          break;
        }
        prompt += block;
        remainingBytes -= blockBytes;
      }

      if (omittedPatchCount > 0) {
        const omittedLine = `\n(${omittedPatchCount} remaining file patches omitted due to prompt byte budget.)\n`;
        if (Buffer.byteLength(omittedLine, 'utf8') <= remainingBytes) {
          prompt += omittedLine;
        }
      }
    }
  }

  return truncateUtf8Bytes(prompt, maxBytes);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Extract the first top-level JSON object from model output, tolerating
 * optional markdown code fences or brief leading/trailing chatter.
 */
export function extractJsonObjectFromModelText(
  rawText: string,
): Record<string, unknown> | null {
  const trimmed = rawText.trim();
  if (!trimmed) return null;

  const fenceMatch = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  const candidates = fenceMatch?.[1]
    ? [fenceMatch[1].trim(), trimmed]
    : [trimmed];

  for (const candidate of candidates) {
    try {
      const parsed: unknown = JSON.parse(candidate);
      if (isPlainObject(parsed)) return parsed;
    } catch {
      // Fall through to balanced-brace extraction.
    }

    let searchFrom = 0;
    while (searchFrom < candidate.length) {
      const start = candidate.indexOf('{', searchFrom);
      if (start === -1) break;
      let depth = 0;
      let inString = false;
      let escaped = false;
      let closedAt = -1;
      for (let i = start; i < candidate.length; i += 1) {
        const ch = candidate[i]!;
        if (inString) {
          if (escaped) {
            escaped = false;
          } else if (ch === '\\') {
            escaped = true;
          } else if (ch === '"') {
            inString = false;
          }
          continue;
        }
        if (ch === '"') {
          inString = true;
        } else if (ch === '{') {
          depth += 1;
        } else if (ch === '}') {
          depth -= 1;
          if (depth === 0) {
            closedAt = i;
            break;
          }
        }
      }
      if (closedAt === -1) break;
      const slice = candidate.slice(start, closedAt + 1);
      try {
        const parsed: unknown = JSON.parse(slice);
        if (isPlainObject(parsed)) return parsed;
      } catch {
        // Continue scanning from the next opening brace if this pair was prose.
      }
      searchFrom = start + 1;
    }
  }
  return null;
}

function makeSlug(raw: string, fallback: string): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return cleaned || fallback;
}

function allocateUniqueStopId(
  preferred: string,
  used: Set<string>,
  fallbackIndex: number,
): string {
  const base = makeSlug(preferred, `stop-${fallbackIndex}`);
  if (!used.has(base)) {
    used.add(base);
    return base;
  }
  for (let suffix = 2; suffix < 1000; suffix += 1) {
    const candidate = `${base}-${suffix}`;
    if (!used.has(candidate)) {
      used.add(candidate);
      return candidate;
    }
  }
  const fallback = `stop-${fallbackIndex}-${used.size + 1}`;
  used.add(fallback);
  return fallback;
}

function normalizeStringList(
  raw: unknown,
  maxItems: number,
  maxChars: number,
): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (out.length >= maxItems) break;
    const text = cleanInlineText(item, maxChars);
    if (!text) continue;
    const dedupKey = text.toLowerCase();
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);
    out.push(text);
  }
  return out;
}

function normalizeLookClosely(
  raw: unknown,
): PrReviewGuideLookClosely | undefined {
  if (typeof raw === 'string') {
    const note = cleanInlineText(raw, PR_REVIEW_GUIDE_LOOK_CLOSELY_MAX_CHARS);
    return note ? { kind: 'risk', note } : undefined;
  }
  if (!isPlainObject(raw)) return undefined;
  const note = cleanInlineText(
    raw['note'] ?? raw['text'] ?? raw['summary'],
    PR_REVIEW_GUIDE_LOOK_CLOSELY_MAX_CHARS,
  );
  if (!note) return undefined;
  const rawKind =
    typeof raw['kind'] === 'string' ? raw['kind'].trim().toLowerCase() : '';
  const kind: PrReviewGuideLookCloselyKind = VALID_LOOK_CLOSELY_KINDS.has(
    rawKind as PrReviewGuideLookCloselyKind,
  )
    ? (rawKind as PrReviewGuideLookCloselyKind)
    : 'risk';
  return { kind, note };
}

function toFileRef(
  file: PrReviewGuideInputFile,
  note?: string,
): PrReviewGuideFileRef {
  return {
    path: file.path,
    ...(file.previousPath ? { previousPath: file.previousPath } : {}),
    status: file.status,
    additions: file.additions,
    deletions: file.deletions,
    ...(note ? { note } : {}),
  };
}

function toMechanicalFile(
  file: PrReviewGuideInputFile,
  reason: string,
): PrReviewGuideMechanicalFile {
  return {
    path: file.path,
    ...(file.previousPath ? { previousPath: file.previousPath } : {}),
    status: file.status,
    additions: file.additions,
    deletions: file.deletions,
    reason:
      cleanInlineText(reason, PR_REVIEW_GUIDE_REASON_MAX_CHARS) || 'mechanical',
  };
}

/**
 * Validate and normalize model output against the authoritative GitHub PR file
 * inventory:
 * - Drops hallucinated file paths and overwrites counts/status from GitHub.
 * - Deduplicates paths globally across all stops and mechanicalFiles.
 * - Clips all arrays and string lengths to strict UI-safe bounds.
 * - Guarantees 100% changed-file coverage by routing any omitted mechanical
 *   files to `mechanicalFiles` and any omitted non-mechanical files to a
 *   trailing fallback stop.
 *
 * Returns `null` when the model response is unparseable or lacks any recognizable
 * guide structure so callers fail explicitly instead of caching broken data.
 */
export function normalizePrReviewGuide(
  rawModelOutput: unknown,
  input: PrReviewGuideInput,
  options?: { generatedAt?: string; model?: string },
): PrReviewGuide | null {
  const parsed =
    typeof rawModelOutput === 'string'
      ? extractJsonObjectFromModelText(rawModelOutput)
      : isPlainObject(rawModelOutput)
        ? rawModelOutput
        : null;
  if (!parsed) return null;

  const hasSummary =
    typeof parsed['summary'] === 'string' && parsed['summary'].trim() !== '';
  const hasStopsArray = Array.isArray(parsed['stops']);
  const hasMechanicalArray = Array.isArray(parsed['mechanicalFiles']);
  if (!hasSummary && !hasStopsArray && !hasMechanicalArray) {
    return null;
  }

  const authoritativeFiles = deduplicateInputFiles(input.files);
  const exactMap = new Map<string, PrReviewGuideInputFile>();
  const strippedMap = new Map<string, PrReviewGuideInputFile | null>();
  for (const file of authoritativeFiles) {
    exactMap.set(file.path, file);
    const stripped = stripLeadingDiffPrefix(file.path);
    if (!strippedMap.has(stripped)) {
      strippedMap.set(stripped, file);
    } else if (strippedMap.get(stripped)?.path !== file.path) {
      strippedMap.set(stripped, null);
    }
  }

  const resolveAuthoritativeFile = (
    rawPath: unknown,
  ): PrReviewGuideInputFile | undefined => {
    if (typeof rawPath !== 'string') return undefined;
    const normalized = normalizePathSlashes(rawPath);
    if (!normalized) return undefined;
    const direct = exactMap.get(normalized);
    if (direct) return direct;
    const stripped = stripLeadingDiffPrefix(normalized);
    return strippedMap.get(stripped) ?? undefined;
  };

  const seenPaths = new Set<string>();
  const usedStopIds = new Set<string>();
  const stops: PrReviewGuideStop[] = [];

  if (Array.isArray(parsed['stops'])) {
    for (const rawStop of parsed['stops']) {
      if (stops.length >= PR_REVIEW_GUIDE_MAX_STOPS) break;
      if (!isPlainObject(rawStop)) continue;

      const rawFiles = Array.isArray(rawStop['files']) ? rawStop['files'] : [];
      const stopFiles: PrReviewGuideFileRef[] = [];
      for (const entry of rawFiles) {
        let candidatePath: unknown;
        let note: string | undefined;
        if (typeof entry === 'string') {
          candidatePath = entry;
        } else if (isPlainObject(entry)) {
          candidatePath = entry['path'] ?? entry['filename'];
          const cleaned = cleanInlineText(
            entry['note'],
            PR_REVIEW_GUIDE_ITEM_MAX_CHARS,
          );
          if (cleaned) note = cleaned;
        }
        const authFile = resolveAuthoritativeFile(candidatePath);
        if (!authFile || seenPaths.has(authFile.path)) continue;
        // Deterministic mechanical files never belong in the main tour; leave
        // them unseen so the mechanical loop / coverage fallback folds them.
        if (classifyMechanicalPrFile(authFile)) continue;
        seenPaths.add(authFile.path);
        stopFiles.push(toFileRef(authFile, note));
      }

      // Drop empty stops (hallucinated or duplicate-only paths) so every stop
      // anchors to at least one real changed file.
      if (stopFiles.length === 0) continue;

      const stopIndex = stops.length + 1;
      const title =
        cleanInlineText(rawStop['title'], PR_REVIEW_GUIDE_TITLE_MAX_CHARS) ||
        stopFiles[0]!.path ||
        `Review stop ${stopIndex}`;
      const id = allocateUniqueStopId(
        typeof rawStop['id'] === 'string' ? rawStop['id'] : title,
        usedStopIds,
        stopIndex,
      );
      const summary = cleanInlineText(
        rawStop['summary'],
        PR_REVIEW_GUIDE_STOP_SUMMARY_MAX_CHARS,
      );
      const changes = normalizeStringList(
        rawStop['changes'],
        PR_REVIEW_GUIDE_MAX_CHANGES_PER_STOP,
        PR_REVIEW_GUIDE_ITEM_MAX_CHARS,
      );
      const lookClosely = normalizeLookClosely(
        rawStop['lookClosely'] ?? rawStop['attention'],
      );
      const questions = normalizeStringList(
        rawStop['questions'],
        PR_REVIEW_GUIDE_MAX_QUESTIONS_PER_STOP,
        PR_REVIEW_GUIDE_ITEM_MAX_CHARS,
      );

      stops.push({
        id,
        title,
        summary,
        files: stopFiles,
        changes,
        ...(lookClosely ? { lookClosely } : {}),
        ...(questions.length > 0 ? { questions } : {}),
      });
    }
  }

  const mechanicalFiles: PrReviewGuideMechanicalFile[] = [];
  if (Array.isArray(parsed['mechanicalFiles'])) {
    for (const entry of parsed['mechanicalFiles']) {
      const candidatePath =
        typeof entry === 'string'
          ? entry
          : isPlainObject(entry)
            ? (entry['path'] ?? entry['filename'])
            : undefined;
      const authFile = resolveAuthoritativeFile(candidatePath);
      if (!authFile || seenPaths.has(authFile.path)) continue;
      // Only deterministic mechanical classes may be folded out of the main
      // tour; a model claiming a regular source file is "mechanical" must not
      // hide it under the collapsed section (it falls through to the trailing
      // coverage stop below instead).
      const deterministicReason = classifyMechanicalPrFile(authFile);
      if (!deterministicReason) continue;
      seenPaths.add(authFile.path);
      mechanicalFiles.push(toMechanicalFile(authFile, deterministicReason));
    }
  }

  // 100% changed-file coverage fallback: classify any remaining real files so
  // nothing from the authoritative PR file list is silently dropped.
  const uncoveredNonMechanical: PrReviewGuideInputFile[] = [];
  for (const file of authoritativeFiles) {
    if (seenPaths.has(file.path)) continue;
    seenPaths.add(file.path);
    const deterministicReason = classifyMechanicalPrFile(file);
    if (deterministicReason) {
      mechanicalFiles.push(toMechanicalFile(file, deterministicReason));
    } else {
      uncoveredNonMechanical.push(file);
    }
  }

  if (uncoveredNonMechanical.length > 0) {
    stops.push({
      id: allocateUniqueStopId('other-changes', usedStopIds, stops.length + 1),
      title: 'Other changed files',
      summary: 'Changed files not grouped into earlier stops.',
      files: uncoveredNonMechanical.map((file) => toFileRef(file)),
      changes: [],
    });
  }

  const totalFiles = Math.max(
    authoritativeFiles.length,
    nonNegativeInt(input.totalFiles),
  );
  const filesTruncated =
    input.filesTruncated === true || totalFiles > authoritativeFiles.length;
  const fallbackSummary = cleanInlineText(
    input.title
      ? `${input.title} (${totalFiles} changed ${totalFiles === 1 ? 'file' : 'files'}).`
      : `Pull request #${input.number} (${totalFiles} changed ${totalFiles === 1 ? 'file' : 'files'}).`,
    PR_REVIEW_GUIDE_SUMMARY_MAX_CHARS,
  );
  const summary =
    cleanInlineText(parsed['summary'], PR_REVIEW_GUIDE_SUMMARY_MAX_CHARS) ||
    fallbackSummary;

  const model =
    typeof options?.model === 'string' && options.model.trim()
      ? cleanInlineText(options.model, 120)
      : undefined;
  const baseSha =
    typeof input.baseSha === 'string' && input.baseSha.trim()
      ? cleanInlineText(input.baseSha, 64)
      : undefined;

  return {
    headSha: cleanInlineText(input.headSha, 64),
    ...(baseSha ? { baseSha } : {}),
    generatedAt: options?.generatedAt ?? new Date().toISOString(),
    ...(model ? { model } : {}),
    summary,
    stops,
    mechanicalFiles,
    totalFiles,
    ...(filesTruncated ? { filesTruncated: true } : {}),
  };
}
