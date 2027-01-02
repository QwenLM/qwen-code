/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { existsSync } from 'node:fs';
import { atomicWriteFile } from '../utils/atomicFileWrite.js';
import { QWEN_DIR } from '../utils/paths.js';
import {
  AUTO_MEMORY_INDEX_FILENAME,
  getAutoMemoryRoot,
  getMemoryRootTrustedAnchor,
  getTeamAutoMemoryIndexPath,
  getTeamAutoMemoryRoot,
  getUserAutoMemoryIndexPath,
  getUserAutoMemoryRoot,
  TEAM_AUTO_MEMORY_DIRNAME,
  type ProjectMemoryOwner,
} from './paths.js';
import { resolveTrustedMemoryRoot } from './trusted-memory-filesystem.js';
import {
  isImportedMemoryDocument,
  scanAutoMemoryIndexDocumentsFromRoot,
  type AutoMemoryTopicFrontmatterIssue,
  type ScannedAutoMemoryDocument,
  type SkippedAutoMemoryDocument,
} from './scan.js';
import {
  AUTO_MEMORY_TREE_CATEGORIES,
  AUTO_MEMORY_TYPES,
  type AutoMemoryMetadata,
  type AutoMemoryScope,
} from './types.js';
import {
  formatIndexEntry,
  INDEX_ALSO_OPEN,
  INDEX_HOOK_SEPARATOR,
  describeDroppedIndexEntries,
  INDEX_SCAN_CAP_NOTICE_START,
  INDEX_TRUNCATION_NOTICE_START,
  MAX_DROPPED_INDEX_DESCRIPTION_CHARS,
  MAX_NAMED_DROPPED_ENTRIES,
  MAX_INDEX_CHARS,
  MAX_INDEX_LINE_CHARS,
  MAX_INDEX_LINES,
  trimIndexToBudgetWithIndices,
} from './index-budget.js';
import {
  markProjectMemoryIndexPendingLocked,
  readProjectMemoryCursor,
  readProjectMemoryCursorLocked,
  withProjectMemoryCommit,
  writeProjectMemoryCursorLocked,
} from './project-commit.js';

const MAX_INDEX_FIELD_CHARS = 120;
// Reserve a useful hook or the entire description when it is shorter.
const MIN_INDEX_HOOK_CHARS = 24;
const INDEX_LINK_AFFIX_CHARS = '- []()'.length;

// Standalone formatters historically keep the entire sanitized title, even
// for links longer than a line. Disk writers share a stricter display budget.
type TitlePolicy = 'preserve' | 'fit';

/**
 * Shorten an already-sanitized field to `limit`, preferring a word boundary.
 * Only display text may pass through here — never a link target, which stops
 * resolving the moment it is cut.
 */
function truncateIndexField(value: string, limit: number): string {
  if (value.length <= limit) {
    return value;
  }
  let head = value.slice(0, limit - 1);
  // Back off one unit when the cut lands inside a surrogate pair: a lone high
  // surrogate does not survive the write to MEMORY.md (the file carries U+FFFD
  // instead), so the index stops round-tripping and the team rebuild's
  // unchanged-content skip can never fire again.
  const lastUnit = head.charCodeAt(head.length - 1);
  if (lastUnit >= 0xd800 && lastUnit <= 0xdbff) {
    head = head.slice(0, -1);
  }
  // Back off to a word boundary only when the boundary keeps most of the
  // window (the same guard compressFindingSummary applies): an unconditional
  // backoff deletes everything after the last whitespace, collapsing a field
  // whose tail is one long unbroken run — the normal shape of CJK prose,
  // which has no word-separating spaces — to its leading token plus `…`.
  const boundary = head.replace(/\s+\S*$/, '').trimEnd();
  const cut = boundary.length >= limit * 0.6 ? boundary : head;
  return `${cut.trimEnd()}…`;
}

/**
 * Sanitize an attacker-controlled frontmatter field (title/description) before
 * embedding it into the COMMITTED MEMORY.md, which loads verbatim into every
 * collaborator's system prompt. A malicious team-memory file could otherwise
 * smuggle prompt-injection text or markdown that forges new structure into the
 * shared context. Strip control / zero-width / bidi chars, collapse all
 * whitespace (incl. newlines) so the entry can't break out of its one-line list
 * item, defang code/link markdown, and cap length.
 */
function sanitizeIndexField(value: string): string {
  const cleaned = value
    // C0/C1 control chars (CR, LF, TAB, ESC, ...) -> space.
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ')
    // Zero-width + bidi-override chars that can hide or reorder injected text.
    .replace(/[\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, '')
    // Unpaired surrogates, reachable from frontmatter via a YAML `\uD835`
    // escape. They do not survive the write to MEMORY.md (the file carries
    // U+FFFD instead), so the index would stop round-tripping and the team
    // rebuild's unchanged-content skip could never fire again. Pairs are kept.
    .replace(
      /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g,
      '',
    )
    // Defang code spans/fences and markdown links so the field can't forge a
    // fenced "system" block or a clickable link inside the shared doc.
    .replace(/`/g, "'")
    .replace(/\]\(/g, '] (')
    // Notices and the dropped-entry list wrap a field in double quotes, so a
    // quote would close it early and forge entries out of one file's name.
    .replace(/"/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
  return truncateIndexField(cleaned, MAX_INDEX_FIELD_CHARS);
}

// Chars left RAW in a link target: alphanumerics plus the path punctuation
// (`. - _ ~`) that keeps the link resolving to the real file. `/` is checked
// separately so the class needs no slash (sidesteps the regex-literal /
// no-useless-escape ambiguity around a `/` inside `[...]`).
const PATH_TARGET_SAFE = /[A-Za-z0-9._~-]/;
// Printable non-ASCII also stays RAW: a Markdown destination accepts it, and
// encoding it would expand one CJK char to nine — a few ordinary non-ASCII
// paths would then spend the whole index budget and evict every
// other entry. Still encoded: whitespace (a destination may not contain any,
// and `\s` covers the non-ASCII spaces a filename may legally hold), C0/C1
// controls, ASCII punctuation, EVERY invisible format character — the
// zero-width, bidi, soft-hyphen, variation-selector, Mongolian vowel-separator
// and Hangul-filler ranges below, i.e. Unicode's `Cf` ∪
// `Default_Ignorable_Code_Point` ∪ `Bidi_Control` in the BMP — because they
// hide or reorder text that lands verbatim in every collaborator's system
// prompt, and lone surrogates (they do not survive the write). An astral char
// arrives as a pair, so it stays encoded too.
//
// This has to stay a per-code-unit DENYLIST rather than an allowlist built from
// `\p{…}` classes: those need the `u` flag, under which an astral character is
// one code point instead of a surrogate pair, so `\ud800-\udfff` stops firing
// for well-formed pairs and the tag-steganography range U+E0020-U+E007F would
// pass through raw.
const PATH_TARGET_RAW_NON_ASCII =
  // The class matches per code unit on purpose (see above), so the combining
  // marks it excludes are listed as bare code points, not as sequences.
  // eslint-disable-next-line no-control-regex, no-misleading-character-class
  /[^\s\u0000-\u009f\u00ad\u034f\u0600-\u0605\u061c\u06dd\u070f\u0890\u0891\u08e2\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u2069\u206a-\u206f\u3164\ufeff\ufe00-\ufe0f\uffa0\ufff0-\ufffb\ud800-\udfff]/;
const utf8Encoder = new TextEncoder();

/**
 * Percent-encode an attacker-controlled relative PATH so it can sit in the
 * committed MEMORY.md as a Markdown link target `](path)` (and in the
 * "(also: …)" list) while staying BOTH addressable and injection-safe. Git
 * filenames may legally contain newlines, spaces and `()[]` + backticks, so a
 * raw path (`ok.md` + newline + `- SYSTEM: …`) injects a second physical line
 * or closes the `](…)` target early. An earlier fix rewrote those chars to `_`,
 * which defused injection but pointed the link at a file that does NOT exist.
 * Instead, percent-encode every char that is neither addressable-ASCII nor
 * printable non-ASCII: the breakout chars become inert ASCII (newline→`%0A`,
 * `(`→`%28`, `)`→`%29`, space→`%20`, backtick→`%60`, …) so the target is one
 * line with no `](`/`)` breakout, yet `decodeURIComponent` recovers the exact
 * path — the link still resolves to the real file. `/` is kept literal so it
 * stays a usable path.
 * The path is deliberately NOT shortened: a truncated target points at a file
 * that does not exist, and a dead link costs more than a long line. Overall
 * index size stays bounded by the character budget in {@link assembleIndex}.
 */
function encodeIndexPathTarget(value: string): string {
  let out = '';
  for (const ch of value) {
    if (
      ch === '/' ||
      PATH_TARGET_SAFE.test(ch) ||
      PATH_TARGET_RAW_NON_ASCII.test(ch)
    ) {
      out += ch;
      continue;
    }
    for (const byte of utf8Encoder.encode(ch)) {
      out += `%${byte.toString(16).toUpperCase().padStart(2, '0')}`;
    }
  }
  return out;
}

/** Budget display text only. A shortened destination would be a dead link. */
function docIndexLine(
  doc: ScannedAutoMemoryDocument,
  others: ScannedAutoMemoryDocument[] = [],
  titlePolicy: TitlePolicy = 'preserve',
): string {
  const title = sanitizeIndexField(doc.title) || doc.type;
  const target = encodeIndexPathTarget(doc.relativePath);
  const description = sanitizeIndexField(doc.description) || doc.type;
  const titleBudget =
    MAX_INDEX_LINE_CHARS - INDEX_LINK_AFFIX_CHARS - target.length;
  const siblings = others.map((other) => ({
    target: encodeIndexPathTarget(other.relativePath),
    included: false,
  }));
  let suffixLength = 0;
  function includeSiblings(budget: number) {
    for (const sibling of siblings) {
      if (sibling.included) continue;
      const overhead = suffixLength ? ', '.length : INDEX_ALSO_OPEN.length + 1;
      const cost = overhead + sibling.target.length;
      // Skip a long target whole; a shorter one later in the group may fit.
      if (suffixLength + cost <= budget) {
        sibling.included = true;
        suffixLength += cost;
      }
    }
  }

  // Keep any previously visible sibling links before allocating hook space.
  includeSiblings(titleBudget - title.length);
  let label = title;
  if (titlePolicy === 'fit') {
    const budget = titleBudget - suffixLength;
    const hookCost =
      INDEX_HOOK_SEPARATOR.length +
      Math.min(description.length, MIN_INDEX_HOOK_CHARS);
    // Keep a readable label before reserving a hook. An exceptionally long
    // target can still overflow the line on its own.
    let limit = budget > 0 ? budget : doc.type.length;
    if (budget - hookCost >= Math.min(title.length, doc.type.length)) {
      limit = budget - hookCost;
    }
    label = truncateIndexField(title, limit);
  }

  const room =
    titleBudget - label.length - suffixLength - INDEX_HOOK_SEPARATOR.length;
  // Keep a short hook whole, but never cut one below MIN_INDEX_HOOK_CHARS.
  const hook =
    description.length > room && room < MIN_INDEX_HOOK_CHARS
      ? undefined
      : truncateIndexField(description, room);

  // A word-boundary cut can leave room for more links. Reuse only the slack,
  // preserving the chosen label, hook, and all previously admitted siblings.
  if (label.length < title.length && siblings.length) {
    const hookLength =
      hook === undefined ? 0 : INDEX_HOOK_SEPARATOR.length + hook.length;
    includeSiblings(titleBudget - label.length - hookLength);
  }
  const also = siblings
    .filter((s) => s.included)
    .map((s) => s.target)
    .join(', ');
  return formatIndexEntry({
    link: `- [${label}](${target})`,
    description: hook,
    suffix: also ? `${INDEX_ALSO_OPEN}${also})` : '',
  });
}

// The path is the notice's only locator, so it gets the same window an index
// entry's title does; fitSkippedNotice still bounds the notice as a whole.
const MAX_SKIPPED_PATH_CHARS = MAX_INDEX_FIELD_CHARS;
// Must not clip the longest category name the notice tells callers to reuse.
const MAX_SKIPPED_TYPE_CHARS = Math.max(
  ...AUTO_MEMORY_TREE_CATEGORIES.map((category) => category.length),
);
const MAX_WRITER_NOTICE_CHARS = 1024;

function describeSkippedIssue(issue: AutoMemoryTopicFrontmatterIssue): string {
  if (issue.kind === 'frontmatter-missing') return 'missing frontmatter';
  if (issue.kind === 'frontmatter-malformed') return 'malformed frontmatter';
  if (issue.kind === 'type-missing') return 'missing type';
  const rawType = truncateIndexField(
    sanitizeIndexField(issue.rawType),
    MAX_SKIPPED_TYPE_CHARS,
  );
  return issue.isCategory
    ? `invalid type "${rawType}" (category, not type)`
    : `invalid type "${rawType}"`;
}

function describeSkippedInvalidFiles(
  skipped: readonly SkippedAutoMemoryDocument[],
  maxNamed = MAX_NAMED_DROPPED_ENTRIES,
): string {
  if (skipped.length === 0) return '';
  const noun = skipped.length === 1 ? 'topic file' : 'topic files';
  if (maxNamed <= 0) {
    return ` Skipped ${skipped.length} ${noun} with invalid frontmatter. Valid types: ${AUTO_MEMORY_TYPES.join(', ')}.`;
  }
  const items = skipped
    .slice(0, maxNamed)
    .map((entry) => {
      const displayPath = truncateIndexField(
        sanitizeIndexField(entry.relativePath),
        MAX_SKIPPED_PATH_CHARS,
      );
      return `"${displayPath}" (${describeSkippedIssue(entry.issue)})`;
    })
    .join(', ');
  const rest = skipped.length - Math.min(skipped.length, maxNamed);
  return ` Skipped ${skipped.length} ${noun} with invalid frontmatter: ${items}${
    rest > 0 ? `, +${rest} more` : ''
  }. Valid types: ${AUTO_MEMORY_TYPES.join(', ')}.`;
}

function fitSkippedNotice(
  skipped: readonly SkippedAutoMemoryDocument[],
  reservedNoticeChars: number,
): string {
  if (skipped.length === 0) return '';
  for (const maxNamed of [MAX_NAMED_DROPPED_ENTRIES, 1, 0]) {
    const candidate = describeSkippedInvalidFiles(skipped, maxNamed);
    if (reservedNoticeChars + candidate.length <= MAX_WRITER_NOTICE_CHARS) {
      return candidate;
    }
  }
  const noun = skipped.length === 1 ? 'topic file' : 'topic files';
  return ` Skipped ${skipped.length} ${noun} with invalid frontmatter.`;
}

/**
 * Assemble pre-built index lines into the final MEMORY.md body, enforcing the
 * line-count and character caps, and appending a notice when either cap trips
 * or the caller reports topic files omitted by the scan cap or skipped due to
 * invalid frontmatter. Each entry is exactly one line (descriptions are
 * single-line).
 */
interface AssembledIndexResult {
  content: string;
  droppedIndices: readonly number[];
}

function assembleIndexDetailed(
  lines: string[],
  scanNotice = '',
  scanOmitted = 0,
  priorityPrefixLength = 0,
  includeNoticeInBudget = false,
  skipped: readonly SkippedAutoMemoryDocument[] = [],
): AssembledIndexResult {
  const { content, dropped, droppedIndices } = trimIndexToBudgetWithIndices(
    lines,
    priorityPrefixLength,
  );
  if (dropped.length === 0 && !scanNotice && skipped.length === 0) {
    return { content, droppedIndices };
  }
  const reasons: string[] = [];
  if (lines.length > MAX_INDEX_LINES) {
    reasons.push(`${lines.length} entries (limit: ${MAX_INDEX_LINES})`);
  }
  const candidates = lines.slice(0, MAX_INDEX_LINES);
  const charCount = candidates.join('\n').length;
  const ordinaryCharCount = candidates
    .map((line) => line.slice(0, MAX_INDEX_LINE_CHARS))
    .join('\n').length;
  const overlongEntriesCauseOverflow =
    charCount > MAX_INDEX_CHARS && ordinaryCharCount <= MAX_INDEX_CHARS;
  if (charCount > MAX_INDEX_CHARS) {
    reasons.push(
      `${charCount} UTF-16 code units (limit: ${MAX_INDEX_CHARS}) — ${
        overlongEntriesCauseOverflow
          ? 'index entries are too long'
          : 'cumulative index entry length'
      }`,
    );
  }
  const reason = reasons.length > 0 ? ` ${reasons.join('; ')}.` : '';
  const budgetLever =
    reasons.length === 0
      ? ''
      : overlongEntriesCauseOverflow
        ? ' Overlong entries already omit descriptions. Shorten their topic-file paths or frontmatter names, or merge topic files/remove obsolete ones. Editing only the generated index will not survive a rebuild.'
        : charCount > MAX_INDEX_CHARS
          ? ' Shorten topic-file paths or frontmatter names/descriptions, or merge/remove topic files. Editing only the generated index will not survive a rebuild.'
          : ' Merge topic files or remove obsolete ones to reduce the index. Editing only the generated index will not survive a rebuild.';
  const scanLever =
    scanOmitted > 0
      ? ' Merge topic files or remove obsolete ones to reduce the file count.'
      : '';
  const noticeStart =
    reasons.length === 0 && (scanOmitted > 0 || skipped.length > 0)
      ? INDEX_SCAN_CAP_NOTICE_START
      : INDEX_TRUNCATION_NOTICE_START;
  const prefix = `${noticeStart}${reason}`;
  const reservedDropChars = includeNoticeInBudget
    ? MAX_DROPPED_INDEX_DESCRIPTION_CHARS
    : describeDroppedIndexEntries(dropped, lines.length).length;
  const skippedNotice = fitSkippedNotice(
    skipped,
    prefix.length +
      reservedDropChars +
      scanNotice.length +
      budgetLever.length +
      scanLever.length,
  );
  const suffix = `${scanNotice}${skippedNotice}${budgetLever}${scanLever}`;
  const notice = (removed: readonly string[]) =>
    `${prefix}${describeDroppedIndexEntries(removed, lines.length)}${suffix}`;
  if (!includeNoticeInBudget) {
    const formatted = notice(dropped);
    return {
      content: content ? content + formatted : formatted.trimStart(),
      droppedIndices,
    };
  }

  const bounded = trimIndexToBudgetWithIndices(
    lines,
    priorityPrefixLength,
    MAX_INDEX_LINES - 2,
    MAX_INDEX_CHARS -
      prefix.length -
      suffix.length -
      MAX_DROPPED_INDEX_DESCRIPTION_CHARS,
  );
  const formatted = notice(bounded.dropped);
  return {
    content: bounded.content
      ? bounded.content + formatted
      : formatted.trimStart(),
    droppedIndices: bounded.droppedIndices,
  };
}

function assembleIndex(
  lines: string[],
  scanNotice = '',
  scanOmitted = 0,
  priorityPrefixLength = 0,
  includeNoticeInBudget = false,
  skipped: readonly SkippedAutoMemoryDocument[] = [],
): string {
  return assembleIndexDetailed(
    lines,
    scanNotice,
    scanOmitted,
    priorityPrefixLength,
    includeNoticeInBudget,
    skipped,
  ).content;
}

function describeScanOmissions(
  docs: readonly ScannedAutoMemoryDocument[],
  omitted: readonly ScannedAutoMemoryDocument[],
): string {
  if (omitted.length === 0) return '';
  return `${describeDroppedIndexEntries(
    omitted.slice(0, MAX_NAMED_DROPPED_ENTRIES).map((doc) => docIndexLine(doc)),
    docs.length + omitted.length,
    'topic files',
    omitted.length,
  )} Scan limit: ${docs.length} files.`;
}

export interface ManagedAutoMemoryIndexBuildResult {
  content: string;
  indexChars: number;
  omittedPaths: string[];
}

export function buildManagedAutoMemoryIndexDetailed(
  docs: ScannedAutoMemoryDocument[],
  omitted: readonly ScannedAutoMemoryDocument[] = [],
  includeNoticeInBudget = false,
  skipped: readonly SkippedAutoMemoryDocument[] = [],
  titlePolicy: TitlePolicy = 'preserve',
): ManagedAutoMemoryIndexBuildResult {
  const ordered = [...docs].sort(
    (a, b) =>
      Number(isImportedMemoryDocument(a)) - Number(isImportedMemoryDocument(b)),
  );
  const firstImported = ordered.findIndex(isImportedMemoryDocument);
  const assembled = assembleIndexDetailed(
    ordered.map((doc) => docIndexLine(doc, [], titlePolicy)),
    describeScanOmissions(ordered, omitted),
    omitted.length,
    firstImported < 0 ? 0 : firstImported,
    includeNoticeInBudget,
    skipped,
  );
  const omittedPaths = [
    ...assembled.droppedIndices.map((index) => ordered[index]!.relativePath),
    ...omitted.map((doc) => doc.relativePath),
  ];
  return {
    content: assembled.content,
    indexChars: assembled.content.length,
    omittedPaths,
  };
}

export function buildManagedAutoMemoryIndex(
  docs: ScannedAutoMemoryDocument[],
  _metadata?: Pick<
    AutoMemoryMetadata,
    'updatedAt' | 'lastDreamAt' | 'lastDreamSessionId'
  >,
  omitted: readonly ScannedAutoMemoryDocument[] = [],
  includeNoticeInBudget = false,
  skipped: readonly SkippedAutoMemoryDocument[] = [],
  titlePolicy: TitlePolicy = 'preserve',
): string {
  return buildManagedAutoMemoryIndexDetailed(
    docs,
    omitted,
    includeNoticeInBudget,
    skipped,
    titlePolicy,
  ).content;
}

// A character the backwards walk steps over: any Unicode punctuation, the
// fullwidth tilde and the midline ellipsis, which end a sentence the same way,
// the grave accent, and a space, so that marks separated by spaces go as one
// run.
const TRAILING_DESCRIPTION_CHAR_RE = /^[\p{P}\s`～⋯]$/u;

/**
 * Normalize a description for dedup grouping: lowercase, collapse whitespace,
 * strip trailing punctuation with the spaces between the marks. Letters,
 * digits, emoji and other symbols are kept. Conservative (normalized-exact,
 * not fuzzy) so two genuinely different facts are never silently merged.
 */
function normalizeDescription(description: string): string {
  // Walked backwards over code points rather than matched as an end-anchored
  // class run: that shape backtracks quadratically when a long run fails to
  // reach the end, and a code unit at a time would split the marks outside the
  // basic multilingual plane.
  const points = [...description.toLowerCase().replace(/\s+/g, ' ').trim()];
  let last = points[points.length - 1];
  while (last !== undefined && TRAILING_DESCRIPTION_CHAR_RE.test(last)) {
    points.pop();
    last = points[points.length - 1];
  }
  return points.join('');
}

interface TeamIndexGroup {
  primary: ScannedAutoMemoryDocument;
  others: ScannedAutoMemoryDocument[];
}

/**
 * Group team docs that share a (normalized) description. When two people save
 * the same shared fact, collapsing them into one index line — listing the other
 * files via "(also: …)" — keeps the index readable. The topic files themselves
 * are never removed (they remain the source of truth); only the index display
 * collapses, and an "(also: …)" entry that does not fit is dropped whole.
 * Empty descriptions are never grouped. Input is assumed pre-sorted by
 * relativePath, so group order and each group's primary are deterministic.
 */
function groupTeamDocsByDescription(
  docs: ScannedAutoMemoryDocument[],
): TeamIndexGroup[] {
  const groups = new Map<string, ScannedAutoMemoryDocument[]>();
  const order: string[] = [];
  for (const doc of docs) {
    const norm = normalizeDescription(doc.description);
    // Empty descriptions carry no dedup signal — key each uniquely by path.
    const key = norm.length > 0 ? `d:${norm}` : `u:${doc.relativePath}`;
    let members = groups.get(key);
    if (!members) {
      members = [];
      groups.set(key, members);
      order.push(key);
    }
    members.push(doc);
  }
  return order.map((key) => {
    const members = groups.get(key)!;
    return { primary: members[0], others: members.slice(1) };
  });
}

/**
 * Build the team index with cross-author dedup: entries sharing a description
 * collapse into one line. See {@link groupTeamDocsByDescription}.
 */
export function buildTeamAutoMemoryIndex(
  docs: ScannedAutoMemoryDocument[],
  omitted: readonly ScannedAutoMemoryDocument[] = [],
  skipped: readonly SkippedAutoMemoryDocument[] = [],
  titlePolicy: TitlePolicy = 'preserve',
): string {
  return assembleIndex(
    groupTeamDocsByDescription(docs).map(({ primary, others }) =>
      docIndexLine(primary, others, titlePolicy),
    ),
    describeScanOmissions(docs, omitted),
    omitted.length,
    0,
    false,
    skipped,
  );
}

export async function rebuildManagedAutoMemoryIndex(
  projectRoot: string,
  owner?: ProjectMemoryOwner,
): Promise<string> {
  const root = getAutoMemoryRoot(projectRoot, owner);
  return withProjectMemoryCommit(
    root,
    () => rebuildProjectMemoryIndexLocked(root, owner),
    owner,
  );
}

/** Call inside the project commit lock, after publishing any topic changes. */
export async function rebuildProjectMemoryIndexLocked(
  root: string,
  owner?: ProjectMemoryOwner,
): Promise<string> {
  const cursor = await readProjectMemoryCursorLocked(root, owner);
  let content: string;
  try {
    await fs.mkdir(root, { recursive: true });
    await resolveTrustedMemoryRoot(
      root,
      getMemoryRootTrustedAnchor(root, owner),
    );
    const { docs, omitted, skipped } =
      await scanAutoMemoryIndexDocumentsFromRoot(root, 'project', false, owner);
    content = buildManagedAutoMemoryIndex(
      docs,
      undefined,
      omitted,
      true,
      skipped,
      'fit',
    );
    await atomicWriteFile(
      path.join(root, AUTO_MEMORY_INDEX_FILENAME),
      content,
      {
        encoding: 'utf-8',
        noFollow: true,
      },
    );
  } catch (error) {
    if (!cursor?.projectIndexRebuildPending)
      await markProjectMemoryIndexPendingLocked(root, owner);
    throw error;
  }
  if (cursor?.projectIndexRebuildPending) {
    const { projectIndexRebuildPending: _pending, ...repaired } = cursor;
    await writeProjectMemoryCursorLocked(root, repaired);
  }
  return content;
}

export async function recoverProjectMemoryIndex(
  root: string,
  owner?: ProjectMemoryOwner,
): Promise<void> {
  if (!(await readProjectMemoryCursor(root, owner))?.projectIndexRebuildPending)
    return;
  await withProjectMemoryCommit(
    root,
    async () => {
      if (
        (await readProjectMemoryCursor(root, owner))?.projectIndexRebuildPending
      ) {
        await rebuildProjectMemoryIndexLocked(root, owner);
      }
    },
    owner,
  );
}

export async function rebuildAutoMemoryIndexAtRoot(
  root: string,
  scope: AutoMemoryScope,
  owner?: ProjectMemoryOwner,
): Promise<string> {
  if (!existsSync(root)) return '';
  await resolveTrustedMemoryRoot(root, getMemoryRootTrustedAnchor(root, owner));
  // Private roots rank by usage; team roots keep their scan order.
  const { docs, omitted, skipped } = await scanAutoMemoryIndexDocumentsFromRoot(
    root,
    scope,
    false,
    owner,
  );
  const content = buildManagedAutoMemoryIndex(
    docs,
    undefined,
    omitted,
    false,
    skipped,
    'fit',
  );
  await atomicWriteFile(path.join(root, AUTO_MEMORY_INDEX_FILENAME), content, {
    encoding: 'utf-8',
    noFollow: true,
  });
  return content;
}

/**
 * Rebuild the MEMORY.md index for the user-level (cross-project) memory dir.
 * Mirrors {@link rebuildManagedAutoMemoryIndex} but uses the global root
 * and skips metadata (user memory has no per-project state file).
 */
export async function rebuildUserAutoMemoryIndex(): Promise<string> {
  if (!existsSync(getUserAutoMemoryRoot())) return '';
  const { docs, omitted, skipped } = await scanAutoMemoryIndexDocumentsFromRoot(
    getUserAutoMemoryRoot(),
    'user',
  );
  const content = buildManagedAutoMemoryIndex(
    docs,
    undefined,
    omitted,
    false,
    skipped,
    'fit',
  );
  await atomicWriteFile(getUserAutoMemoryIndexPath(), content, {
    encoding: 'utf-8',
    noFollow: true,
  });
  return content;
}

/**
 * Thrown by {@link rebuildTeamAutoMemoryIndex} when the team-memory root (or any
 * parent component) is a symlink that could redirect the committed index OUTSIDE
 * the repository. This is a SECURITY rejection, deliberately distinct from
 * operational IO failures (EACCES/ENOSPC/EPERM): the git-sync gate MUST block on
 * it — never add/commit/push a root that escapes the repo — whereas an
 * operational failure self-corrects on the next rebuild and must not permanently
 * gate legitimate sync.
 */
export class TeamMemoryRootSecurityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TeamMemoryRootSecurityError';
  }
}

/**
 * Rebuild the team (in-repo, git-tracked) MEMORY.md index from the saved memory
 * files. The team index is generated, never hand-edited — this removes the
 * git merge-conflict surface a hand-maintained shared index would have.
 *
 * Returns the index content, or null when the team dir does not exist yet (it
 * is created lazily on first write, not by a read). Unlike the private indexes,
 * docs are ordered by path (not mtime) so the committed file is deterministic
 * across machines and does not churn after a git checkout.
 */
export async function rebuildTeamAutoMemoryIndex(
  projectRoot: string,
): Promise<string | null> {
  const teamRoot = getTeamAutoMemoryRoot(projectRoot);
  if (!existsSync(teamRoot)) {
    return null;
  }
  // Refuse to write through a symlinked team root. A committed
  // `.qwen/team-memory -> /elsewhere` symlink would otherwise redirect the
  // generated index — and the scanned topic files — OUTSIDE the repo with no
  // tool approval. `noFollow` below only guards the MEMORY.md leaf; the
  // directory symlink it cannot catch is rejected here.
  const rootStat = await fs.lstat(teamRoot);
  if (rootStat.isSymbolicLink()) {
    throw new TeamMemoryRootSecurityError(
      `Refusing to write team memory index: ${teamRoot} is a symlink, which ` +
        `could redirect the committed index outside the repository.`,
    );
  }
  // lstat only inspects the LEAF: a symlinked PARENT (e.g. `.qwen -> /tmp/out`)
  // makes lstat(teamRoot) report a normal dir while every scan/write lands
  // outside the repo. realpath-resolve the whole chain and require it to equal
  // the literal in-repo location (repoRoot/.qwen/team-memory), so a symlink in
  // ANY component is rejected, not just the final one.
  const repoRoot = path.dirname(path.dirname(teamRoot));
  const expectedRoot = path.join(
    await fs.realpath(repoRoot),
    QWEN_DIR,
    TEAM_AUTO_MEMORY_DIRNAME,
  );
  const resolvedRoot = await fs.realpath(teamRoot);
  if (resolvedRoot !== expectedRoot) {
    throw new TeamMemoryRootSecurityError(
      `Refusing to write team memory index: ${teamRoot} resolves to ` +
        `${resolvedRoot}, outside the repository — a parent-directory symlink ` +
        `may be redirecting it.`,
    );
  }
  const { docs, omitted, skipped } = await scanAutoMemoryIndexDocumentsFromRoot(
    teamRoot,
    'team',
  );
  // Code-unit comparison, NOT localeCompare: the index is committed and pushed,
  // so its ordering must be byte-identical across machines/locales — otherwise
  // two collaborators churn MEMORY.md back and forth and the ff-only sync wedges.
  const ordered = [...docs].sort((a, b) =>
    a.relativePath < b.relativePath
      ? -1
      : a.relativePath > b.relativePath
        ? 1
        : 0,
  );
  const content = buildTeamAutoMemoryIndex(ordered, omitted, skipped, 'fit');
  const indexPath = getTeamAutoMemoryIndexPath(projectRoot);
  // Skip a byte-identical rewrite: regenerating MEMORY.md every run would churn
  // its mtime and produce no-op commits that ping-pong between collaborators.
  const existing = await fs.readFile(indexPath, 'utf-8').catch(() => null);
  if (existing === content) {
    return content;
  }
  // noFollow: never follow a symlink at MEMORY.md itself — replace the link with
  // the regular index instead of writing through it to an attacker path.
  await atomicWriteFile(indexPath, content, {
    encoding: 'utf-8',
    noFollow: true,
  });
  return content;
}
