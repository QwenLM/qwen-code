/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { codeModeFields } from './tool-call-source.js';
import { safeHeadEnd } from './toolResultDisplayCompaction.js';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import {
  readFileHandleBytes,
  type DescriptorFileReadSource,
  type FileReadSource,
} from './file-read-source.js';
import type { ReadTextFileResponse } from '../services/fileSystemService.js';
import path from 'node:path';
import type { Part, PartListUnion } from '@google/genai';
import mime from 'mime/lite';
import { isUtf8CompatibleEncoding } from './encoding.js';
import { loadIconvLite } from './load-iconv-lite.js';
import { ToolErrorType } from './tool-error-type.js';
import { BINARY_EXTENSIONS } from './ignorePatterns.js';
import type { Config } from '../config/config.js';
import { createDebugLogger } from './debugLogger.js';
import { getErrorMessage, isAbortError, isNodeError } from './errors.js';
import type { InputModalities } from '../core/contentGenerator.js';
import type * as OmniModule from '../omni/index.js';
import type { OmniTokenEstimate } from '../omni/estimation.js';
import { detectEncodingFromBuffer } from './systemEncoding.js';
import {
  base64ByteLength,
  readFileWithinBase64Limit,
  type ReadFileMediaLimits,
} from './inline-media.js';
import type { PDFRenderedImage } from './pdf.js';
import {
  buildLargePDFGuidance,
  buildPDFTextTooLargeGuidance,
  estimatePDFTextOutputTokens,
  extractPDFText,
  getPDFPageCount,
  isPdftotextAvailable,
  parsePDFPageRange,
  PDF_MAX_PAGES_PER_READ,
  PDF_TEXT_EXTRACTION_UNAVAILABLE_MESSAGE,
  PDF_TEXT_RESULT_MAX_TOKENS,
  renderPDFPagesToImages,
  shouldRequirePDFPageRange,
} from './pdf.js';
import { VISION_BRIDGE_MAX_IMAGES } from './vision-bridge-constants.js';
import type { VisionBridgePdfContinuation } from '../services/visionBridge/vision-bridge-service.js';
import {
  extensionForMimeType,
  looksLikeText,
  sniffFileKind,
} from './binary-content.js';
import {
  formatNotebookWithMetadata,
  readNotebookWithMetadata,
} from './notebook.js';
import {
  readTextRange,
  readTextContentRangeFromHandle,
  type ReadTextRangeResult,
  detectLineEndingFromContent,
} from './read-text-range.js';
import {
  DEFAULT_RANGE_READ_BYTES,
  TEXT_RANGE_FAST_PATH_MAX_SIZE,
} from './text-range-constants.js';
import {
  boundedSize,
  fitsVisualBudget,
  IMAGE_MAX_SOURCE_BYTES,
  ImageViewError,
  orientedSize,
  renderImageOverview,
  renderImageBufferOverview,
} from './image-view.js';
import { PIPELINE_IMAGE_MIME_TYPES } from './request-tokenizer/supportedImageFormats.js';

const debugLogger = createDebugLogger('FILE_UTILS');
const CANONICAL_IMAGE_MIME_TYPES = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
]);
// Magic-matched canonical images may be valid even when their image extension
// differs. GIF is intentionally excluded because the canonical overview path
// cannot render it and must not forward it under a mismatched image MIME.
const CANONICAL_IMAGE_EXTENSIONS = new Set(
  [...CANONICAL_IMAGE_MIME_TYPES].map((mimeType) =>
    extensionForMimeType(mimeType),
  ),
);
// Every entry must have a magic signature in sniffFileKind (binary-content.ts)
// AND a MIME_EXTENSIONS entry (same file) mapping the mime to the exact
// extension string the magic branch returns; missing either classifies every
// valid image of that format as 'binary'.
// Other image MIME types intentionally retain extension-only behavior until
// their magic signatures and safe rendering paths are added here.
const SNIFFABLE_IMAGE_MIME_TYPES = new Set([
  'image/gif',
  'image/jpeg',
  'image/png',
  'image/webp',
]);
const IMAGE_SNIFF_BYTES = 8192;

// Image MIME types a model endpoint can safely consume as-is. Anything else
// (image/heic, image/tiff, ...) must never be forwarded verbatim: providers
// reject the unknown media during request validation, and the resulting 400
// aborts the whole session instead of surfacing a recoverable result (#9291).
// Derived from PIPELINE_IMAGE_MIME_TYPES in
// request-tokenizer/supportedImageFormats.ts so the read-path gate and the
// contract advertised to users cannot drift apart.
const PROVIDER_SAFE_IMAGE_MIME_TYPES = new Set<string>(
  PIPELINE_IMAGE_MIME_TYPES,
);

// Default values for encoding and separator format
export const DEFAULT_ENCODING: BufferEncoding = 'utf-8';

// Upper bounds on the on-disk size of PDFs we will hand to pdftotext.
// The 10MB inline-data cap is bypassed for this path, so keep explicit
// ceilings before spawning poppler. Full reads are tighter because they
// are the path that triggered context overflows; page-range reads get a
// larger ceiling so legitimate large documents can still be sampled.
const PDF_FULL_TEXT_EXTRACTION_MAX_MB = 100;
const PDF_PAGED_TEXT_EXTRACTION_MAX_MB = 512;

// --- Unicode BOM detection & decoding helpers --------------------------------

export type UnicodeEncoding =
  | 'utf8'
  | 'utf16le'
  | 'utf16be'
  | 'utf32le'
  | 'utf32be';

export interface BOMInfo {
  encoding: UnicodeEncoding;
  bomLength: number;
}

/**
 * Detect a Unicode BOM (Byte Order Mark) if present.
 * Reads up to the first 4 bytes and returns encoding + BOM length, else null.
 */
export function detectBOM(buf: Buffer): BOMInfo | null {
  if (buf.length >= 4) {
    // UTF-32 LE: FF FE 00 00
    if (
      buf[0] === 0xff &&
      buf[1] === 0xfe &&
      buf[2] === 0x00 &&
      buf[3] === 0x00
    ) {
      return { encoding: 'utf32le', bomLength: 4 };
    }
    // UTF-32 BE: 00 00 FE FF
    if (
      buf[0] === 0x00 &&
      buf[1] === 0x00 &&
      buf[2] === 0xfe &&
      buf[3] === 0xff
    ) {
      return { encoding: 'utf32be', bomLength: 4 };
    }
  }
  if (buf.length >= 3) {
    // UTF-8: EF BB BF
    if (buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
      return { encoding: 'utf8', bomLength: 3 };
    }
  }
  if (buf.length >= 2) {
    // UTF-16 LE: FF FE  (but not UTF-32 LE already matched above)
    if (
      buf[0] === 0xff &&
      buf[1] === 0xfe &&
      (buf.length < 4 || buf[2] !== 0x00 || buf[3] !== 0x00)
    ) {
      return { encoding: 'utf16le', bomLength: 2 };
    }
    // UTF-16 BE: FE FF
    if (buf[0] === 0xfe && buf[1] === 0xff) {
      return { encoding: 'utf16be', bomLength: 2 };
    }
  }
  return null;
}

/**
 * Convert a UTF-16 BE buffer to a JS string by swapping to LE then using Node's decoder.
 * (Node has 'utf16le' but not 'utf16be'.)
 */
function decodeUTF16BE(buf: Buffer): string {
  if (buf.length === 0) return '';
  const swapped = Buffer.from(buf); // swap16 mutates in place, so copy
  swapped.swap16();
  return swapped.toString('utf16le');
}

/**
 * Decode a UTF-32 buffer (LE or BE) into a JS string.
 * Invalid code points are replaced with U+FFFD, partial trailing bytes are ignored.
 */
function decodeUTF32(buf: Buffer, littleEndian: boolean): string {
  if (buf.length < 4) return '';
  const usable = buf.length - (buf.length % 4);
  let out = '';
  for (let i = 0; i < usable; i += 4) {
    const cp = littleEndian
      ? (buf[i] |
          (buf[i + 1] << 8) |
          (buf[i + 2] << 16) |
          (buf[i + 3] << 24)) >>>
        0
      : (buf[i + 3] |
          (buf[i + 2] << 8) |
          (buf[i + 1] << 16) |
          (buf[i] << 24)) >>>
        0;
    // Valid planes: 0x0000..0x10FFFF excluding surrogates
    if (cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff)) {
      out += String.fromCodePoint(cp);
    } else {
      out += '\uFFFD';
    }
  }
  return out;
}

/**
 * Check whether a buffer is valid UTF-8 by attempting a strict decode.
 * If any invalid byte sequence is encountered, TextDecoder with `fatal: true` throws.
 */
export function isValidUtf8(buffer: Buffer): boolean {
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(buffer);
    return true;
  } catch {
    return false;
  }
}

/**
 * Result of reading a file with encoding detection.
 */
export interface FileReadResult {
  /** Decoded text content of the file (BOM stripped if present). */
  content: string;
  /** Detected encoding name (e.g. 'utf-8', 'gb18030', 'utf-16le'). */
  encoding: string;
  /**
   * Whether the file had a Unicode BOM (UTF-8, UTF-16 LE/BE, or UTF-32 LE/BE).
   * When true, the same BOM should be re-written on save to preserve the file's
   * original byte-order mark.
   */
  bom: boolean;
}

export async function decodeBufferWithEncodingInfoAsync(
  full: Buffer,
): Promise<FileReadResult> {
  if (full.length === 0) {
    return { content: '', encoding: 'utf-8', bom: false };
  }

  const bomInfo = detectBOM(full);
  if (bomInfo) {
    return {
      content: decodeBOMBuffer(full, bomInfo),
      encoding: bomEncodingToName(bomInfo.encoding),
      // Mark bom: true for all Unicode BOM variants (UTF-8/16/32) so that
      // the BOM is re-written on save and the file's original format is preserved.
      bom: true,
    };
  }

  // No BOM — check if it's valid UTF-8 first (fast path for the common case)
  if (isValidUtf8(full)) {
    return { content: full.toString('utf8'), encoding: 'utf-8', bom: false };
  }

  // Not valid UTF-8 — try chardet statistical detection
  const detected = detectEncodingFromBuffer(full);
  if (detected && !isUtf8CompatibleEncoding(detected)) {
    try {
      const iconvLite = await loadIconvLite();
      if (iconvLite.encodingExists(detected)) {
        return {
          content: iconvLite.decode(full, detected),
          encoding: detected,
          bom: false,
        };
      }
    } catch (e) {
      debugLogger.warn(
        `Failed to decode buffer as ${detected}: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  }

  // Final fallback: UTF-8 with replacement characters
  return { content: full.toString('utf8'), encoding: 'utf-8', bom: false };
}

/**
 * Internal helper: decode a buffer given a BOMInfo.
 * Returns the decoded string for each supported BOM encoding.
 */
export function decodeBOMBuffer(buf: Buffer, bomInfo: BOMInfo): string {
  const content = buf.subarray(bomInfo.bomLength);
  switch (bomInfo.encoding) {
    case 'utf8':
      return content.toString('utf8');
    case 'utf16le':
      return content.toString('utf16le');
    case 'utf16be':
      return decodeUTF16BE(content);
    case 'utf32le':
      return decodeUTF32(content, true);
    case 'utf32be':
      return decodeUTF32(content, false);
    default:
      // Defensive fallback; should be unreachable
      return content.toString('utf8');
  }
}

/**
 * Map a BOMInfo encoding to a canonical encoding name string.
 */
export function bomEncodingToName(bomEncoding: UnicodeEncoding): string {
  switch (bomEncoding) {
    case 'utf8':
      return 'utf-8';
    case 'utf16le':
      return 'utf-16le';
    case 'utf16be':
      return 'utf-16be';
    case 'utf32le':
      return 'utf-32le';
    case 'utf32be':
      return 'utf-32be';
    default:
      return 'utf-8';
  }
}

/**
 * Read a file as text, honoring BOM encodings (UTF‑8/16/32) and stripping the BOM.
 * For files without BOM, validates UTF-8 first. If invalid UTF-8, uses chardet
 * to detect encoding (e.g. GBK, Big5, Shift_JIS) and iconv-lite to decode.
 * Falls back to utf8 when detection fails.
 *
 * Returns both the decoded content and the detected encoding/BOM information
 * in a single I/O pass, avoiding redundant file reads.
 */
export async function readFileWithEncodingInfo(
  filePath: string,
  signal?: AbortSignal,
): Promise<FileReadResult> {
  // Read the file once; detect BOM and decode from the single buffer.
  const full = await fs.promises.readFile(
    filePath,
    signal === undefined ? undefined : { signal },
  );
  return await decodeBufferWithEncodingInfoAsync(full);
}

/**
 * Read a file as text, honoring BOM encodings (UTF‑8/16/32) and stripping the BOM.
 * For files without BOM, validates UTF-8 first. If invalid UTF-8, uses chardet
 * to detect encoding (e.g. GBK, Big5, Shift_JIS) and iconv-lite to decode.
 * Falls back to utf8 when detection fails.
 */
export async function readFileWithEncoding(
  filePath: string,
  signal?: AbortSignal,
): Promise<string> {
  const result = await readFileWithEncodingInfo(filePath, signal);
  return result.content;
}

export async function countFileLines(filePath: string): Promise<number> {
  const result = await readFileWithEncodingInfo(filePath);
  return result.content.split('\n').length;
}

export async function readFileWithLineAndLimit(params: {
  path: string;
  limit: number;
  line?: number;
  maxOutputBytes?: number;
  signal?: AbortSignal;
  stats?: import('node:fs').Stats;
}): Promise<ReadTextRangeResult> {
  const { path: filePath, limit, line, maxOutputBytes, signal } = params;
  const stats = params.stats ?? (await fs.promises.stat(filePath));
  if (
    (line !== undefined && line > 0) ||
    Number.isFinite(limit) ||
    maxOutputBytes !== undefined
  ) {
    return readTextRange({
      path: filePath,
      offset: line || 0,
      limit,
      maxOutputBytes: normalizeRangeReadByteLimit(maxOutputBytes),
      stats,
      ...(signal !== undefined ? { signal } : {}),
    });
  }

  signal?.throwIfAborted();

  const { content, encoding, bom } = await readFileWithEncodingInfo(
    filePath,
    signal,
  );
  signal?.throwIfAborted();
  const lines = content.split('\n');
  const originalLineCount = lines.length;
  const startLine = line || 0;
  // Ensure endLine does not exceed originalLineCount
  const endLine = Math.min(startLine + limit, originalLineCount);
  // Ensure selectedLines doesn't try to slice beyond array bounds if startLine is too high
  const actualStartLine = Math.min(startLine, originalLineCount);
  const selectedLines = lines.slice(actualStartLine, endLine);

  const joined = selectedLines.join('\n');
  return {
    content: joined,
    bom,
    encoding,
    originalLineCount,
    originalLineCountExact: true,
    truncatedByBytes: false,
    lineEnding: detectLineEndingFromContent(joined),
  };
}

/**
 * Detect the encoding of a file by reading a sample from its beginning.
 * Returns the encoding name (e.g. 'utf-8', 'gbk', 'shift_jis').
 * Uses BOM detection first, then UTF-8 validation, then chardet as fallback.
 *
 * Accepts an already-open handle so a caller that has pinned an inode can be
 * told the encoding of *that* inode rather than of whatever the path resolves
 * to now. A supplied handle is borrowed: reads go through explicit positions so
 * the caller's file position is untouched, and it is never closed here.
 */
export async function detectFileEncoding(
  source: string | fs.promises.FileHandle,
): Promise<string> {
  let opened: fs.promises.FileHandle | null = null;
  try {
    const fh =
      typeof source === 'string'
        ? (opened = await fs.promises.open(source, 'r'))
        : source;
    const stats = await fh.stat();
    if (stats.size === 0) return 'utf-8';

    // Read a sample (up to 8KB) for detection
    const sampleSize = Math.min(8192, stats.size);
    const buf = Buffer.alloc(sampleSize);
    const { bytesRead } = await fh.read(buf, 0, sampleSize, 0);
    if (bytesRead === 0) return 'utf-8';
    const sample = buf.subarray(0, bytesRead);

    // 1. Check for BOM
    const bom = detectBOM(sample);
    if (bom) return bomEncodingToName(bom.encoding);

    // 2. Validate UTF-8
    if (isValidUtf8(sample)) return 'utf-8';

    // 3. Use chardet for detection
    const detected = detectEncodingFromBuffer(sample);
    if (detected && !isUtf8CompatibleEncoding(detected)) {
      return detected;
    }

    return 'utf-8';
  } catch (error) {
    if (typeof source !== 'string') throw error;
    // If file can't be read, default to UTF-8
    return 'utf-8';
  } finally {
    // Only what we opened. A borrowed handle outlives this call.
    if (opened) {
      try {
        await opened.close();
      } catch {
        // Ignore close errors
      }
    }
  }
}

/**
 * Looks up the specific MIME type for a file path.
 * @param filePath Path to the file.
 * @returns The specific MIME type string (e.g., 'text/python', 'application/javascript') or undefined if not found or ambiguous.
 */
export function getSpecificMimeType(filePath: string): string | undefined {
  const lookedUpMime = mime.getType(filePath);
  return typeof lookedUpMime === 'string' ? lookedUpMime : undefined;
}

/**
 * Checks if a path is within a given root directory.
 * @param pathToCheck The absolute path to check.
 * @param rootDirectory The absolute root directory.
 * @returns True if the path is within the root directory, false otherwise.
 */
export function isWithinRoot(
  pathToCheck: string,
  rootDirectory: string,
): boolean {
  const normalizedPathToCheck = path.resolve(pathToCheck);
  const normalizedRootDirectory = path.resolve(rootDirectory);

  // Ensure the rootDirectory path ends with a separator for correct startsWith comparison,
  // unless it's the root path itself (e.g., '/' or 'C:\').
  const rootWithSeparator =
    normalizedRootDirectory === path.sep ||
    normalizedRootDirectory.endsWith(path.sep)
      ? normalizedRootDirectory
      : normalizedRootDirectory + path.sep;

  return (
    normalizedPathToCheck === normalizedRootDirectory ||
    normalizedPathToCheck.startsWith(rootWithSeparator)
  );
}

/**
 * Heuristic: determine if a file is likely binary.
 * Now BOM-aware: if a Unicode BOM is detected, we treat it as text.
 * For non-BOM files, retain the existing null-byte and non-printable ratio checks.
 */
export async function isBinaryFile(
  filePath: string,
  source?: DescriptorFileReadSource,
  signal?: AbortSignal,
): Promise<boolean> {
  if (source) {
    return isBinarySample(
      await readFileHandleBytes(
        source.fileHandle,
        Math.min(4096, source.stats.size),
        signal,
      ),
    );
  }
  let fh: fs.promises.FileHandle | null = null;
  try {
    fh = await fs.promises.open(filePath, 'r');
    const stats = await fh.stat();
    const fileSize = stats.size;
    if (fileSize === 0) return false; // empty is not binary

    // Sample up to 4KB from the head (previous behavior)
    const sampleSize = Math.min(4096, fileSize);
    const buf = Buffer.alloc(sampleSize);
    const { bytesRead } = await fh.read(buf, 0, sampleSize, 0);
    if (bytesRead === 0) return false;

    return isBinarySample(buf.subarray(0, bytesRead));
  } catch (error) {
    debugLogger.warn(
      `Failed to check if file is binary: ${filePath}`,
      error instanceof Error ? error.message : String(error),
    );
    return false;
  } finally {
    if (fh) {
      try {
        await fh.close();
      } catch (closeError) {
        debugLogger.warn(
          `Failed to close file handle for: ${filePath}`,
          closeError instanceof Error ? closeError.message : String(closeError),
        );
      }
    }
  }
}

function isBinarySample(bytes: Buffer): boolean {
  if (bytes.length === 0 || detectBOM(bytes.subarray(0, 4))) return false;
  let nonPrintableCount = 0;
  for (const byte of bytes) {
    if (byte === 0) return true;
    if (byte < 9 || (byte > 13 && byte < 32)) nonPrintableCount++;
  }
  return nonPrintableCount / bytes.length > 0.3;
}

export type FileType =
  | 'text'
  | 'image'
  | 'pdf'
  | 'audio'
  | 'video'
  | 'binary'
  | 'svg'
  | 'notebook';

/**
 * `application/*` mime types that the `mime/lite` registry actually
 * returns for some extension and that name an unambiguously text
 * payload. Trusting these in {@link detectFileType} lets files
 * bearing them skip the content-based `isBinaryFile` heuristic —
 * that 4 KB sample can produce false positives on UTF-16 / UTF-32
 * without BOM and on encrypted / DRM-protected file systems where
 * the OS surfaces encrypted bytes to `fs.open()` reads (the Windows
 * scenario in issue #3964).
 *
 * Scope rule: every entry must be a value `mime/lite` actually emits
 * from `getType()` for some file extension. `application/x-sh`,
 * `application/x-perl`, `application/x-yaml`, `application/x-tex`,
 * `application/x-sql`, `application/graphql`, etc. are real mime
 * names that show up in HTTP `Content-Type` contexts but are not in
 * the lite registry, so listing them here would be dead code that
 * silently activates if the registry is later expanded. The shells /
 * tex / sql / graphql extensions reach the text fallback through
 * {@link KNOWN_TEXT_EXTENSIONS} below instead.
 *
 * Anything not in this set still falls through to the content check.
 * Mimes ending in `+xml` / `+json` are accepted via suffix match
 * rather than enumeration, since structured-data formats keep
 * extending those families.
 */
const KNOWN_TEXT_APPLICATION_MIMES: ReadonlySet<string> = new Set([
  'application/javascript',
  'application/ecmascript',
  'application/node',
  'application/json',
  'application/xml',
  'application/toml',
]);

/**
 * Source-code, config, and markup extensions that `mime/lite` either
 * does not register or registers ambiguously, but which are
 * unambiguously text in practice. Trusting the extension here means
 * a file like `Trigger.kt` or `analysis.py` on an encrypted file
 * system whose raw bytes look binary to `isBinaryFile`'s 4 KB
 * sample is still classified as text — the fix for the Windows
 * scenario in issue #3964.
 *
 * Scope: only languages and config formats commonly encountered in
 * codebases that have been reported in the field, plus a few core
 * markup / build formats. Anything more obscure still falls through
 * to the content sampler — the goal is "do not lie about a known
 * source-code extension", not "be exhaustive".
 *
 * Maintenance note: `path.extname()` returns `''` for dotfiles
 * (`.gitignore`, `.editorconfig`), so this set cannot cover those.
 * They go through the content sampler, which handles them fine on
 * non-encrypted file systems. Adding a separate basename allowlist
 * is a possible future extension if needed.
 */
const KNOWN_TEXT_EXTENSIONS: ReadonlySet<string> = new Set([
  // C / C++
  '.c',
  '.cc',
  '.cpp',
  '.cxx',
  '.h',
  '.hh',
  '.hpp',
  '.hxx',
  '.inl',
  '.tpp',
  // Python
  '.py',
  '.pyi',
  '.pyw',
  '.pyx',
  // Rust
  '.rs',
  // Go
  '.go',
  // JVM
  '.gradle',
  '.groovy',
  '.java',
  '.kt',
  '.kts',
  '.sc',
  '.scala',
  // .NET
  '.cs',
  '.fs',
  '.fsi',
  '.fsx',
  '.vb',
  // Apple platforms
  '.m',
  '.mm',
  '.swift',
  // Functional
  '.cljc',
  '.cljs',
  '.clj',
  '.edn',
  '.erl',
  '.ex',
  '.exs',
  '.hrl',
  '.hs',
  '.lhs',
  '.ml',
  '.mli',
  // Web frontend (`.tsx` is handled by the early-return at the top
  // of detectFileType alongside `.ts` / `.mts` / `.cts` to keep all
  // TypeScript-family extensions in one place).
  '.astro',
  '.jsx',
  '.svelte',
  '.vue',
  // Scripting
  '.bash',
  '.dart',
  '.fish',
  '.lua',
  '.php',
  '.pl',
  '.pm',
  '.ps1',
  '.r',
  '.rb',
  '.sh',
  '.zsh',
  // Newer / niche source languages
  '.cr',
  '.nim',
  '.sol',
  '.zig',
  // Schema / IDL / queries
  '.gql',
  '.graphql',
  '.proto',
  '.sql',
  '.thrift',
  // Markup / typesetting
  '.adoc',
  '.bib',
  '.org',
  '.rst',
  '.tex',
  // Config / build
  '.cfg',
  '.cmake',
  '.conf',
  '.containerfile',
  '.dockerfile',
  '.hcl',
  '.ini',
  '.mk',
  '.nomad',
  '.properties',
  '.tf',
  '.tfvars',
  '.toml',
]);

/**
 * Basename-only fallback for files whose name carries no extension
 * but is unambiguously text (build / config / lockfile conventions).
 * `path.extname('Dockerfile')` / `path.extname('Makefile')` /
 * `path.extname('go.mod')` return `''` (or just `'.mod'` for go.mod —
 * not enough to disambiguate from binary `.mod` payloads), so the
 * extension-only `KNOWN_TEXT_EXTENSIONS` check above misses them and
 * an encrypted-volume read whose 4 KB sample looks binary would
 * misclassify these as binary.
 */
const KNOWN_TEXT_BASENAMES: ReadonlySet<string> = new Set([
  'Dockerfile',
  'Containerfile',
  'Makefile',
  'GNUmakefile',
  'Jenkinsfile',
  'Vagrantfile',
  'Rakefile',
  'Gemfile',
  'Procfile',
  'BUILD',
  'WORKSPACE',
  'CMakeLists.txt', // also caught by .txt but pin explicitly
  'go.mod',
  'go.sum',
  'go.work',
  'Cargo.lock',
  'Pipfile',
  'Pipfile.lock',
  'poetry.lock',
  'package-lock.json',
  'yarn.lock',
  'pnpm-lock.yaml',
  'requirements.txt',
  '.gitignore',
  '.gitattributes',
  '.dockerignore',
  '.npmignore',
  '.editorconfig',
  '.env',
  '.bashrc',
  '.zshrc',
  '.profile',
  'LICENSE',
  'COPYING',
  'AUTHORS',
  'CHANGELOG',
  'README',
  'NOTICE',
]);

/**
 * Decide whether a mime registry entry is a text payload that the
 * Edit / WriteFile tools can safely mutate as text. Used by {@link
 * detectFileType} to avoid running `isBinaryFile` content sampling
 * on files whose extension is registered as text — the sampling
 * misclassifies UTF-16 without BOM, encrypted / DRM-protected
 * volumes, and other plain-text payloads whose first 4 KB happen to
 * include nulls / non-printables.
 *
 * Tradeoff: returning `true` short-circuits `isBinaryFile` entirely,
 * including the safety net it provides for *corrupted* text files
 * (e.g. a binary blob accidentally saved with a `.txt` / `.md`
 * extension via `cat blob.dat > notes.md`). After this fix the
 * corrupted-text case is misclassified as text and Edit will see
 * garbled string content from `readTextFile`; the corresponding
 * `0 occurrences` failure on Edit's `old_string` match is the
 * fallback for that population. The encrypted-FS population (issue
 * #3964) is the one we are *trying* to serve here, and the
 * extension-declared mime is the strongest signal we have for it.
 */
function isTextMime(lookedUpMimeType: string): boolean {
  if (lookedUpMimeType.startsWith('text/')) {
    return true;
  }
  if (lookedUpMimeType.endsWith('+xml') || lookedUpMimeType.endsWith('+json')) {
    return true;
  }
  return KNOWN_TEXT_APPLICATION_MIMES.has(lookedUpMimeType);
}

/**
 * Media containers whose MIME type `mime/lite` does not carry in its default
 * "standard" database (the mappings below live only in the non-default
 * "other" set), so `mime.getType()` returns null and — without this
 * override — {@link detectFileType} falls through to the content sampler and
 * misclassifies a real video/audio file as binary. Scope rule: only list
 * extensions whose bytes the omni recognizer can also sniff-confirm
 * (Matroska/EBML, RIFF/AVI, FLAC, ADTS AAC), so a lie-by-extension still
 * falls back to the legacy path instead of entering media delivery.
 */
const MIME_LITE_MISSING_MEDIA_TYPES: ReadonlyMap<string, string> = new Map([
  ['.m4v', 'video/x-m4v'],
  ['.mkv', 'video/x-matroska'],
  ['.avi', 'video/x-msvideo'],
  ['.flac', 'audio/x-flac'],
  ['.aac', 'audio/x-aac'],
]);

async function classifyImageContent(
  filePath: string,
  mimeType: string,
  source?: DescriptorFileReadSource,
  signal?: AbortSignal,
): Promise<FileType> {
  if (!SNIFFABLE_IMAGE_MIME_TYPES.has(mimeType)) return 'image';
  if (source) {
    if (source.stats.size > IMAGE_MAX_SOURCE_BYTES) return 'image';
    return classifyImageSample(
      await readFileHandleBytes(
        source.fileHandle,
        Math.min(IMAGE_SNIFF_BYTES, source.stats.size),
        signal,
      ),
      filePath,
      mimeType,
    );
  }

  let handle: fs.promises.FileHandle | undefined;
  try {
    handle = await fs.promises.open(
      filePath,
      (fs.constants?.O_RDONLY ?? 0) | (fs.constants?.O_NONBLOCK ?? 0),
    );
    // Above the image source limit the read is rejected as an oversized image;
    // sniffing anyway would reclassify zero-filled/text payloads and route them
    // past the 100 MB gate.
    if ((await handle.stat()).size > IMAGE_MAX_SOURCE_BYTES) return 'image';
    const sample = Buffer.alloc(IMAGE_SNIFF_BYTES);
    const { bytesRead } = await handle.read(sample, 0, sample.length, 0);
    const bytes = sample.subarray(0, bytesRead);
    return classifyImageSample(bytes, filePath, mimeType);
  } catch (error) {
    debugLogger.debug(
      `Unable to sniff image content for ${filePath}; preserving extension classification`,
      error instanceof Error ? error.message : String(error),
    );
    return 'image';
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

function classifyImageSample(
  bytes: Buffer,
  filePath: string,
  mimeType: string,
): FileType {
  if (bytes.length === 0) return 'image';
  const sniffed = sniffFileKind(bytes, mimeType, '', `file://${filePath}`);
  const result: FileType = sniffed.magicMatched
    ? sniffed.extension === extensionForMimeType(mimeType) ||
      CANONICAL_IMAGE_EXTENSIONS.has(sniffed.extension)
      ? 'image'
      : 'binary'
    : bytes.length < 3 || !(detectBOM(bytes) || looksLikeText(bytes))
      ? 'binary'
      : 'text';
  if (result !== 'image') {
    debugLogger.debug(
      `classifyImageContent: ${filePath} -> ${result} (mime ${mimeType})`,
    );
  }
  return result;
}

/**
 * Detects the type of file based on extension and content.
 * @param filePath Path to the file.
 * @returns Promise that resolves to a FileType string.
 */
export async function detectFileType(
  filePath: string,
  source?: FileReadSource,
  signal?: AbortSignal,
): Promise<FileType> {
  const ext = path.extname(filePath).toLowerCase();
  const contentPath = source?.kind === 'path' ? source.path : filePath;
  const descriptor = source?.kind === 'descriptor' ? source : undefined;

  // The mimetype for various TypeScript extensions (ts, mts, cts, tsx) can be
  // MPEG transport stream (a video format), but we want to assume these are
  // TypeScript files instead. `.tsx` is currently absent from the mime/lite
  // registry but listed here defensively: if a future registry update mapped
  // it to `video/mp2t` (mirroring `.ts`), the `startsWith('video/')` guard
  // below would fire before reaching the text fallback.
  if (['.ts', '.mts', '.cts', '.tsx'].includes(ext)) {
    return 'text';
  }

  if (ext === '.svg') {
    return 'svg';
  }

  if (ext === '.ipynb') {
    return 'notebook';
  }

  // Returns null if not found, or the mime type string. `mime/lite` omits a
  // few media containers (see MIME_LITE_MISSING_MEDIA_TYPES), so fall back to
  // that override before giving up — otherwise a real video falls through to
  // the content sampler and is misclassified as binary.
  const lookedUpMimeType =
    mime.getType(filePath) ?? MIME_LITE_MISSING_MEDIA_TYPES.get(ext) ?? null;
  if (lookedUpMimeType) {
    if (lookedUpMimeType.startsWith('image/')) {
      return classifyImageContent(
        contentPath,
        lookedUpMimeType,
        descriptor,
        signal,
      );
    }
    if (lookedUpMimeType.startsWith('audio/')) {
      return 'audio';
    }
    if (lookedUpMimeType.startsWith('video/')) {
      return 'video';
    }
    if (lookedUpMimeType === 'application/pdf') {
      return 'pdf';
    }
    // Trust the registry for declared text payloads. Skipping the
    // `isBinaryFile` content sampler below avoids false positives
    // on UTF-16 / UTF-32 without BOM and on encrypted file systems
    // (issue #3964 Windows scenario): when the extension already
    // declares a text mime, the bytes are text even if the first
    // 4 KB look binary on a raw read.
    if (isTextMime(lookedUpMimeType)) {
      // Log the classification path so future #3964-class
      // troubleshooting can tell mime-trust apart from extension
      // override and the content-sample fallback below — without
      // having to re-derive which fast-path fired by reading the
      // code. Cheap at debug level; off by default.
      debugLogger.debug(
        `detectFileType: ${filePath} → text (mime-trust: ${lookedUpMimeType})`,
      );
      return 'text';
    }
  }

  // Stricter binary check for common non-text extensions before content check
  // These are often not well-covered by mime-types or might be misidentified.
  if (BINARY_EXTENSIONS.includes(ext)) {
    return 'binary';
  }

  // Curated source-code / config / markup extensions. The `mime/lite`
  // registry omits most languages (`.py`, `.kt`, `.cpp`, `.go`, ...);
  // without this set, an encrypted-volume read whose 4 KB sample
  // looks binary would misclassify these as binary even though the
  // extension is unambiguously text. Issue #3964 reproduced exactly
  // this on `.c` / `.cpp` / `.h` files.
  if (KNOWN_TEXT_EXTENSIONS.has(ext)) {
    debugLogger.debug(
      `detectFileType: ${filePath} → text (extension-override, mime ${lookedUpMimeType ?? 'null'})`,
    );
    return 'text';
  }
  // Basename-only allowlist for extensionless build / config / lockfiles
  // (Dockerfile, Makefile, Jenkinsfile, go.mod, package-lock.json, ...)
  // that the extension check above misses. See KNOWN_TEXT_BASENAMES
  // for the full list.
  if (KNOWN_TEXT_BASENAMES.has(path.basename(filePath))) {
    debugLogger.debug(
      `detectFileType: ${filePath} → text (basename-override, mime ${lookedUpMimeType ?? 'null'})`,
    );
    return 'text';
  }

  // Fall back to content-based check if mime type wasn't conclusive for image/pdf
  // and it's not a known binary or known text extension.
  if (await isBinaryFile(contentPath, descriptor, signal)) {
    return 'binary';
  }

  return 'text';
}

export interface ProcessedFileReadResult {
  codeModeData?: import('../tools/tools.js').ToolResult['codeModeData'];
  // string for text; a single Part for image / native-PDF / unreadable binary;
  // an array of image Parts when a PDF is rendered page-by-page (vision
  // fallback / bridge transcription).
  llmContent: PartListUnion;
  returnDisplay: string;
  error?: string; // Optional error message for the LLM if file processing failed
  errorType?: ToolErrorType; // Structured error type
  emptyTextRange?: true;
  originalLineCount?: number; // For text files, the total number of lines in the original file
  originalLineCountExact?: boolean; // False when a large range read stopped before EOF
  isTruncated?: boolean; // Indicates if displayed content was truncated
  nextLineOffset?: number;
  linesShown?: [number, number]; // For text files [startLine, endLine] (1-based for display)
  /**
   * The Stats taken at the start of the read pipeline, before the
   * actual content read. Surfaced so the FileReadCache can record
   * a fingerprint that matches the bytes the model actually
   * received — a post-read re-stat would describe a possibly-
   * mutated file rather than the file the read returned.
   */
  stats?: import('node:fs').Stats;
  /**
   * Structured context for a PDF rendered specifically for a text-only
   * model's vision bridge. Callers must either replace the image parts with a
   * transcription or restore `fallback`; raw candidate images must never be
   * forwarded to the primary model.
   */
  pdfVisionBridgeCandidate?: PDFVisionBridgeCandidate;
  /** User-only disclosure attached after a prepared PDF candidate runs. */
  pdfVisionBridgeNotice?: string;
  /**
   * Raw-resource token estimate for omni-delivered media (the single
   * storage location for the estimate — design doc §6.4). Absent for
   * non-omni reads; `status: 'unavailable'` when required metadata was
   * missing. No consumer reads it yet — surfaces (context accounting,
   * telemetry) land with the S4 limits slice.
   */
  tokenEstimate?: OmniTokenEstimate;
}

export interface PDFVisionBridgeFallback {
  llmContent: string;
  returnDisplay: string;
  error: string;
  errorType: ToolErrorType;
}

export interface PDFVisionBridgeCandidate {
  reason: 'text_extraction_failed' | 'single_page_text_overflow';
  displayName: string;
  renderedRange: { firstPage: number; lastPage: number };
  continuation?: VisionBridgePdfContinuation;
  fallback: PDFVisionBridgeFallback;
}

/**
 * Whether a {@link ProcessedFileReadResult} may be cached for prior-read
 * enforcement: the payload must be plain text (not an image / PDF `Part`)
 * and carry a known line count. Shared by `read-file.ts` and
 * `readManyFiles.ts` so both read paths derive `cacheable` identically and
 * agree on what Edit / WriteFile may later mutate.
 */
export function isCacheableReadResult(
  result: ProcessedFileReadResult,
): boolean {
  return (
    typeof result.llmContent === 'string' &&
    result.originalLineCount !== undefined
  );
}

export interface ProcessSingleFileContentOptions {
  offset?: number;
  limit?: number;
  pages?: string;
  /**
   * When true, keep an image inline for a text-only model instead of replacing
   * it with an "unsupported" note. Vision Bridge callers set this only after
   * confirming that another model can interpret the image.
   */
  preserveUnsupportedImage?: boolean;
  /**
   * Prepare PDF page images for `read_file` to transcribe through the vision
   * bridge. Unlike `preserveUnsupportedImage`, this never changes how ordinary
   * image files are handled.
   */
  preparePdfForVisionBridge?: boolean;
  signal?: AbortSignal;
  mediaLimits?: ReadFileMediaLimits;
  /**
   * Large full-PDF text fallback returns a tool error by default. `@`-attached
   * PDFs use `reference` so the model gets guidance without a failed read.
   */
  largePdfBehavior?: 'error' | 'reference';
  displayPath?: string;
  readSource?: FileReadSource;
  textFileHandle?: FileHandle;
  textFileStats?: import('node:fs').Stats;
  textFileMaxScanBytes?: number;
  /** Combined budget for display text and JSON-encoded raw lines. */
  codeModeTextBudget?: number;
  /** Reuse a classification already performed by a validated caller. */
  fileType?: FileType;
}

/**
 * For media file types, returns the corresponding modality key.
 * Returns undefined for non-media types (text, binary, svg, notebook) which are always supported.
 */
function mediaModalityKey(
  fileType: FileType,
): keyof InputModalities | undefined {
  if (
    fileType === 'image' ||
    fileType === 'pdf' ||
    fileType === 'audio' ||
    fileType === 'video'
  ) {
    return fileType;
  }
  return undefined;
}

/**
 * Build the same unsupported-modality message used by the converter,
 * so the LLM sees a consistent hint regardless of where the check fires.
 * Note: PDF is handled separately in the switch (pdftotext fallback) and
 * never reaches this function.
 */
function unsupportedModalityMessage(
  modality: string,
  displayName: string,
): string {
  const hint = `This model does not support ${modality} input. The read_file tool cannot process this type of file either. To handle this file, try using skills if applicable, or any tools installed at system wide, or let the user know you cannot process this type of file.`;
  return `[Unsupported ${modality} file: "${displayName}". ${hint}]`;
}

/**
 * The sandbox-mode PDF refusal owned by the read path. `read_file` refuses
 * PDFs whenever a tool execution sandbox is configured; surfaces that guide
 * the model about persisted PDFs (web_fetch's binary note and declaration)
 * derive their wording from here so guidance cannot drift from the refusal.
 */
export function pdfSandboxRefusalMessage(config: Config): string | undefined {
  return config.getShellExecutionSandbox?.()
    ? 'PDF processing is unavailable in this sandbox mode. Use a PDF utility through the sandboxed Shell tool.'
    : undefined;
}

/**
 * Reads and processes a single file, handling text, images, PDFs, and notebooks.
 * @param filePath Absolute path to the file.
 * @param config Config instance for truncation settings.
 * @param options Optional read behavior controls.
 * @returns ProcessedFileReadResult object.
 */
export async function processSingleFileContent(
  filePath: string,
  config: Config,
  options?: ProcessSingleFileContentOptions,
): Promise<ProcessedFileReadResult>;
export async function processSingleFileContent(
  filePath: string,
  config: Config,
  offset?: number,
  limit?: number,
  pages?: string,
): Promise<ProcessedFileReadResult>;
export async function processSingleFileContent(
  filePath: string,
  config: Config,
  optionsOrOffset?: ProcessSingleFileContentOptions | number,
  legacyLimit?: number,
  legacyPages?: string,
): Promise<ProcessedFileReadResult> {
  const options =
    typeof optionsOrOffset === 'object' && optionsOrOffset !== null
      ? optionsOrOffset
      : {
          offset: optionsOrOffset,
          limit: legacyLimit,
          pages: legacyPages,
        };
  const {
    offset,
    limit,
    pages,
    preserveUnsupportedImage = false,
    preparePdfForVisionBridge = false,
    signal,
    mediaLimits,
    largePdfBehavior = 'error',
    displayPath = filePath,
  } = options;
  const rootDirectory = config.getTargetDir();
  const source = options.readSource;
  const descriptor = source?.kind === 'descriptor' ? source : undefined;
  const contentPath = source?.kind === 'path' ? source.path : filePath;
  const pdfSource = descriptor?.fileHandle ?? contentPath;
  let contentBytes: Promise<Buffer> | undefined;
  const readBytes = () =>
    (contentBytes ??= descriptor
      ? readFileHandleBytes(
          descriptor.fileHandle,
          descriptor.stats.size,
          signal,
        )
      : fs.promises.readFile(contentPath, signal ? { signal } : undefined));
  const readMediaBytes = async () => {
    if (!mediaLimits) return readBytes();
    if (!descriptor) {
      return readFileWithinBase64Limit(
        contentPath,
        mediaLimits.maxInlineMediaBase64Bytes,
        signal,
      );
    }
    if (
      base64ByteLength(descriptor.stats.size) >
      mediaLimits.maxInlineMediaBase64Bytes
    ) {
      return undefined;
    }
    return readBytes();
  };
  const relativePathForDisplay = (
    path.isAbsolute(displayPath)
      ? path.relative(rootDirectory, displayPath)
      : displayPath
  ).replace(/\\/g, '/');
  const mediaTooLarge = (
    message = "File exceeds the inline media byte limit. For PDFs, use 'pages' with a narrower range; otherwise use a smaller file.",
  ): ProcessedFileReadResult => ({
    llmContent: message,
    returnDisplay: message,
    error: message,
    errorType: ToolErrorType.FILE_TOO_LARGE,
  });
  try {
    signal?.throwIfAborted();
    let stats: import('node:fs').Stats;
    try {
      // Async stat doubles as the existence check — ENOENT is handled below
      // and surfaces the same FILE_NOT_FOUND error type as the old explicit
      // existsSync gate, with one fewer sync syscall on the hot path.
      stats =
        descriptor?.stats ??
        options.textFileStats ??
        (await fs.promises.stat(contentPath));
    } catch (error: unknown) {
      if (isNodeError(error) && error.code === 'ENOENT') {
        return getFileReadErrorResult(error, displayPath, rootDirectory);
      }
      throw error;
    }
    if (stats.isDirectory()) {
      return {
        llmContent:
          'Could not read file because the provided path is a directory, not a file.',
        returnDisplay: 'Path is a directory.',
        error: `Path is a directory, not a file: ${displayPath}`,
        errorType: ToolErrorType.TARGET_IS_DIRECTORY,
      };
    }

    // Reject FIFOs, sockets, /dev/* devices — stats.size is 0 or
    // meaningless for these, so the size gate below would wave them
    // through, and handing `/dev/zero` to pdftotext would make it stream
    // until the timeout fires. Symlinks to regular files are fine:
    // fs.stat follows them, so `isFile()` here is true.
    if (!stats.isFile()) {
      return {
        llmContent: `Cannot read file: ${path.basename(filePath)} is not a regular file (e.g. device, socket, or pipe).`,
        returnDisplay: 'Not a regular file.',
        error: `Not a regular file: ${displayPath}`,
        errorType: ToolErrorType.READ_CONTENT_FAILURE,
      };
    }

    const mediaMimeType =
      mime.getType(filePath) ??
      MIME_LITE_MISSING_MEDIA_TYPES.get(path.extname(filePath).toLowerCase()) ??
      'application/octet-stream';
    // Bridge callers (`preserveUnsupportedImage`) contract for the raw bytes so
    // a vision model can transcribe them; content sniffing must not reroute
    // text-looking image files to the text path and break that handoff (#9291).
    const bridgePreservesImage =
      preserveUnsupportedImage &&
      mediaMimeType.startsWith('image/') &&
      SNIFFABLE_IMAGE_MIME_TYPES.has(mediaMimeType);
    const fileType = options.textFileHandle
      ? 'text'
      : (options.fileType ??
        (bridgePreservesImage
          ? 'image'
          : await detectFileType(filePath, source, signal)));
    if (fileType === 'pdf') {
      const message = pdfSandboxRefusalMessage(config);
      if (message) {
        return {
          llmContent: message,
          returnDisplay: message,
          error: message,
          errorType: ToolErrorType.READ_CONTENT_FAILURE,
        };
      }
    }
    const shouldRenderImageOverview =
      fileType === 'image' && CANONICAL_IMAGE_MIME_TYPES.has(mediaMimeType);
    const displayName = path.basename(displayPath);
    // An empty effective view is authoritative; only legacy mocks fall back.
    const modalities: InputModalities =
      typeof config.getEffectiveInputModalities === 'function'
        ? config.getEffectiveInputModalities()
        : (config.getContentGeneratorConfig?.()?.modalities ?? {});

    // Vision-capable main model, explicit read (not `@`-reference): when text
    // extraction overflows or fails, render pages to images for the model
    // itself. Deliberately keyed on `modalities.image` (not `!modalities.pdf`)
    // so an image+pdf model's dense `pages` read can still be rescued; the
    // native whole-PDF base64 branch runs earlier and is unaffected.
    const willRenderPdfImages =
      fileType === 'pdf' &&
      !!modalities.image &&
      largePdfBehavior !== 'reference';
    // Text-only main model on a bridge-capable path: prepare bounded PDF page
    // images for the caller to transcribe. `preserveUnsupportedImage` also
    // keeps ordinary images available to a bridge-capable caller, while
    // `preparePdfForVisionBridge` changes PDF handling only.
    const renderForBridge =
      fileType === 'pdf' &&
      !modalities.image &&
      !modalities.pdf &&
      (preserveUnsupportedImage || preparePdfForVisionBridge);

    const fileSizeInMB = stats.size / (1024 * 1024);
    const normalizedPages = pages?.trim();
    let pageRange:
      | NonNullable<ReturnType<typeof parsePDFPageRange>>
      | undefined;
    let pdfPageCount: number | null | undefined;
    if (fileType === 'pdf' && normalizedPages !== undefined) {
      const invalidPagesDisplay = `Invalid PDF pages parameter: ${relativePathForDisplay}`;
      const invalidPagesResult = (message: string) => ({
        llmContent: message,
        returnDisplay: invalidPagesDisplay,
        error: message,
        errorType: ToolErrorType.INVALID_TOOL_PARAMS,
      });
      const parsedPageRange = parsePDFPageRange(normalizedPages);
      if (!parsedPageRange) {
        return invalidPagesResult(
          `Invalid pages parameter: '${normalizedPages}'. Use formats like '5' or '1-10'.`,
        );
      }
      if (parsedPageRange.lastPage === Infinity) {
        return invalidPagesResult(
          `Open-ended page ranges (e.g. '3-') are not supported; specify an explicit end page within the ${PDF_MAX_PAGES_PER_READ}-page limit (e.g. '3-22').`,
        );
      }
      if (
        parsedPageRange.lastPage - parsedPageRange.firstPage + 1 >
        PDF_MAX_PAGES_PER_READ
      ) {
        return invalidPagesResult(
          `Pages range exceeds maximum of ${PDF_MAX_PAGES_PER_READ} pages per request.`,
        );
      }
      pageRange = parsedPageRange;
    }

    // The 10MB cap exists for inline-data paths (base64 images / audio /
    // video / PDFs), where the encoded payload must fit in the model's
    // data-URI budget. PDF text extraction streams through pdftotext, so
    // explicit page reads can bypass the inline-data cap but not the
    // pdftotext-specific ceilings above. Use 9.9MB to leave margin for
    // base64 encoding overhead (#1880).
    const willExtractPdfText =
      fileType === 'pdf' && (pageRange !== undefined || !modalities.pdf);
    if (
      !pageRange &&
      willExtractPdfText &&
      fileSizeInMB > PDF_FULL_TEXT_EXTRACTION_MAX_MB
    ) {
      return {
        llmContent: `PDF file is too large for full text extraction: ${fileSizeInMB.toFixed(2)}MB exceeds the ${PDF_FULL_TEXT_EXTRACTION_MAX_MB}MB limit. Use the 'pages' parameter to read a narrower range, or split the document into smaller files before retrying.`,
        returnDisplay: `PDF file too large (${fileSizeInMB.toFixed(2)}MB > ${PDF_FULL_TEXT_EXTRACTION_MAX_MB}MB).`,
        error: `PDF exceeds extraction size limit: ${displayPath} (${fileSizeInMB.toFixed(2)}MB)`,
        errorType: ToolErrorType.FILE_TOO_LARGE,
        stats,
      };
    }
    if (pageRange && fileSizeInMB > PDF_PAGED_TEXT_EXTRACTION_MAX_MB) {
      return {
        llmContent: `PDF file is too large for page-range text extraction: ${fileSizeInMB.toFixed(2)}MB exceeds the ${PDF_PAGED_TEXT_EXTRACTION_MAX_MB}MB limit. Split the document into smaller files before retrying.`,
        returnDisplay: `PDF file too large (${fileSizeInMB.toFixed(2)}MB > ${PDF_PAGED_TEXT_EXTRACTION_MAX_MB}MB).`,
        error: `PDF exceeds page-range extraction size limit: ${displayPath} (${fileSizeInMB.toFixed(2)}MB)`,
        errorType: ToolErrorType.FILE_TOO_LARGE,
        stats,
      };
    }
    if (willExtractPdfText && !pageRange) {
      pdfPageCount = await getPDFPageCount(pdfSource, signal);
      signal?.throwIfAborted();
      const requirement = shouldRequirePDFPageRange(pdfPageCount, stats.size);
      // A vision render can hold up to PDF_MAX_PAGES_PER_READ pages, so only
      // require an explicit range past that ceiling; the text path keeps the
      // tighter full-text limit. Below the ceiling we fall through and let the
      // switch try text first, rendering only on overflow/failure.
      const rangeRequired = willRenderPdfImages
        ? requirement.effectivePageCount > PDF_MAX_PAGES_PER_READ
        : requirement.required;
      debugLogger.debug(
        `PDF full-text fallback gate: file=${relativePathForDisplay}, sizeMB=${fileSizeInMB.toFixed(2)}, pageCount=${pdfPageCount ?? 'unknown'}, required=${requirement.required}, rangeRequired=${rangeRequired}, effectivePageCount=${requirement.effectivePageCount}, hadPdfInfo=${requirement.hadPdfInfo}, behavior=${largePdfBehavior}`,
      );
      if (rangeRequired) {
        const textAvailable =
          largePdfBehavior !== 'error' ||
          (await isPdftotextAvailable(descriptor?.fileHandle, signal));
        signal?.throwIfAborted();
        if (largePdfBehavior === 'error' && !textAvailable) {
          return {
            llmContent: `[Cannot extract text from PDF: "${displayName}". ${PDF_TEXT_EXTRACTION_UNAVAILABLE_MESSAGE}]`,
            returnDisplay: `Failed to read pdf: ${relativePathForDisplay}`,
            error: PDF_TEXT_EXTRACTION_UNAVAILABLE_MESSAGE,
            errorType: ToolErrorType.READ_CONTENT_FAILURE,
            stats,
          };
        }
        const guidance = buildLargePDFGuidance(displayName, requirement);
        const returnDisplay =
          largePdfBehavior === 'reference'
            ? `Referenced large PDF: ${relativePathForDisplay}`
            : `PDF requires page range: ${relativePathForDisplay}`;
        return {
          llmContent: guidance,
          returnDisplay,
          ...(largePdfBehavior === 'error'
            ? {
                error: guidance,
                errorType: ToolErrorType.FILE_TOO_LARGE,
              }
            : {}),
          stats,
        };
      }
    }
    // Omni experiment: when active, local media files (image/audio/video)
    // are delivered via the DashScope upload channel instead of inline
    // base64, with a 1 GiB per-file ceiling replacing the 10MB inline cap
    // below. Content is uploaded AS-IS (no resize/transcode — degradation
    // is the job of omni policies, which must disclose). Dynamic import
    // keeps the omni module (which reaches into the provider layer) out of
    // the utility layer's dependency graph. Gated per-modality on the same
    // `modalities` config the converter uses, so the omni path never
    // swallows a file the vision bridge would otherwise transcribe
    // (bridge only activates when modalities.image is false).
    let omniModule: typeof OmniModule | undefined;
    if (
      ((fileType === 'video' && modalities.video) ||
        (fileType === 'audio' && modalities.audio) ||
        (fileType === 'image' && modalities.image)) &&
      // Cheap gate BEFORE the dynamic import: the import itself touches
      // the filesystem (vitest SSR transforms), which breaks mock-fs
      // suites and wastes a module load for every non-omni user.
      config.isOmniEnabled?.()
    ) {
      if (descriptor) {
        throw new Error(
          'Descriptor-bound file reads cannot use Omni pathname delivery.',
        );
      }
      const omni = await config.loadOmniMediaReader();
      if (omni.isOmniDeliveryActive(config)) {
        // Cheap content pre-sniff decides omni-vs-legacy BEFORE committing
        // to the fail-closed pipeline: formats the recognizer does not
        // support (bmp/tiff/heic images, exotic containers) must keep the
        // baseline inline behavior instead of hard-failing, and a file
        // whose bytes sniff as a DIFFERENT modality than its extension
        // suggests also falls back (the legacy path sends it inline under
        // its extension-derived type, exactly as before omni).
        const sniffedModality = await omni.sniffFileModality(contentPath);
        if (sniffedModality === fileType) {
          omniModule = omni;
        }
      }
    }

    // 100 MB source cap protects the overview DECODER, so it only applies
    // when the overview will actually decode — i.e. when omni is not taking
    // this file. The omni path uploads original bytes without decoding and
    // enforces its own maxUploadFileBytes ceiling (1 GiB default);
    // gating it here too would reject a 150 MB PNG while delivering a
    // 500 MB GIF, purely on whether the format has an overview renderer.
    if (
      shouldRenderImageOverview &&
      omniModule === undefined &&
      stats.size > IMAGE_MAX_SOURCE_BYTES
    ) {
      return {
        llmContent: 'Image file exceeds the 100 MB source limit.',
        returnDisplay: 'Image file exceeds the 100 MB source limit.',
        error: `Image file exceeds the 100 MB source limit: ${displayPath}`,
        errorType: ToolErrorType.FILE_TOO_LARGE,
      };
    }

    if (
      fileSizeInMB > 9.9 &&
      !willExtractPdfText &&
      fileType !== 'text' &&
      !shouldRenderImageOverview &&
      omniModule === undefined
    ) {
      return {
        llmContent: 'File size exceeds the 10MB limit.',
        returnDisplay: 'File size exceeds the 10MB limit.',
        error: `File size exceeds the 10MB limit: ${displayPath} (${fileSizeInMB.toFixed(2)}MB)`,
        errorType: ToolErrorType.FILE_TOO_LARGE,
      };
    }

    // Check modality support for media files using the resolved config
    // (same source of truth the converter uses at API-call time).
    // PDF is handled specially below (fallback to pdftotext), so skip the
    // early rejection for it here.
    const modality = mediaModalityKey(fileType);
    if (modality && modality !== 'pdf') {
      if (!modalities[modality]) {
        // On the interactive @-resolution path, the caller can keep image parts
        // inline so the vision bridge can transcribe them downstream for a
        // text-only model. Other media (audio/video) are always skipped.
        const bridgeWillHandleImage =
          modality === 'image' && preserveUnsupportedImage;
        if (!bridgeWillHandleImage) {
          const message = unsupportedModalityMessage(modality, displayName);
          debugLogger.warn(
            `Model '${config.getModel()}' does not support ${modality} input. ` +
              `Skipping file: ${relativePathForDisplay}`,
          );
          return {
            llmContent: message,
            returnDisplay: `Skipped ${fileType} file: ${relativePathForDisplay} (model doesn't support ${modality} input)`,
          };
        }
        debugLogger.debug(
          `Preserving unsupported image for vision bridge: ${relativePathForDisplay}`,
        );
      }
    }

    switch (fileType) {
      case 'binary': {
        return {
          llmContent: `Cannot display content of binary file: ${relativePathForDisplay}`,
          returnDisplay: `Skipped binary file: ${relativePathForDisplay}`,
          stats,
        };
      }
      case 'svg': {
        const SVG_MAX_SIZE_BYTES = 1 * 1024 * 1024;
        if (stats.size > SVG_MAX_SIZE_BYTES) {
          return {
            llmContent: `Cannot display content of SVG file larger than 1MB: ${relativePathForDisplay}`,
            returnDisplay: `Skipped large SVG file (>1MB): ${relativePathForDisplay}`,
            stats,
          };
        }
        const content = descriptor
          ? (await decodeBufferWithEncodingInfoAsync(await readBytes())).content
          : await readFileWithEncoding(contentPath, signal);
        // Populate `originalLineCount` and `isTruncated` so the
        // ReadFile cache treats this exactly like a successful text
        // read: ReadFileToolInvocation derives `cacheable` from
        // those two fields, and an SVG-as-text read needs to be
        // cacheable to keep working as an editable text file. Pre-fix,
        // the absent `originalLineCount` collapsed cacheable to false
        // and a follow-up Edit on the just-read SVG would be rejected
        // as a "non-text payload" — a regression flagged by the
        // independent maintainer review.
        return {
          llmContent: content,
          returnDisplay: `Read SVG as text: ${relativePathForDisplay}`,
          originalLineCount: content.split('\n').length,
          isTruncated: false,
          stats,
        };
      }
      case 'text': {
        // Use BOM-aware reader to avoid leaving a BOM character in content and to support UTF-16/32 transparently
        const fileSystemService = config.getFileSystemService();
        // One UTF-16 code unit needs at most three UTF-8 bytes. A local
        // byte cutoff must never split a line that fits the raw page.
        const maxOutputBytes = Math.max(
          getRangeReadByteLimit(config),
          3 * (options.codeModeTextBudget ?? 0),
        );
        const readTextFileFromHandle = fileSystemService.readTextFileFromHandle;
        // A service may omit the line count (for example, an editor buffer).
        // A bounded lookahead distinguishes an exactly full final page from a
        // page with more lines without consulting a different copy on disk.
        const pageLines = limit ?? config.getTruncateToolOutputLines();
        const lookAhead =
          options.codeModeTextBudget !== undefined &&
          Number.isSafeInteger(pageLines) &&
          pageLines > 0 &&
          pageLines < Number.MAX_SAFE_INTEGER;
        const readLimit = lookAhead ? pageLines + 1 : pageLines;
        let readResult: ReadTextFileResponse;
        if (descriptor) {
          const { content, ...metadata } = await readTextContentRangeFromHandle(
            descriptor.fileHandle,
            {
              fileSize: stats.size,
              offset,
              limit: readLimit,
              maxOutputBytes,
              maxScanBytes: stats.size,
              signal,
            },
          );
          readResult = { content, _meta: metadata };
        } else if (options.textFileHandle) {
          readResult = await readTextFileFromHandle!.call(fileSystemService, {
            fileHandle: options.textFileHandle,
            fileSize: stats.size,
            limit: readLimit,
            line: offset,
            maxOutputBytes,
            maxScanBytes: options.textFileMaxScanBytes ?? maxOutputBytes,
            ...(signal !== undefined ? { signal } : {}),
          });
        } else {
          readResult = await fileSystemService.readTextFile({
            path: contentPath,
            limit: readLimit,
            line: offset,
            maxOutputBytes,
            stats,
            ...(signal !== undefined ? { signal } : {}),
          });
        }
        const { content, _meta } = readResult;
        const rawLines = content.split('\n');
        const hasMoreLines = lookAhead && rawLines.length > pageLines;
        if (hasMoreLines) rawLines.length = pageLines;
        const selectedLines = rawLines.map((line) => line.trimEnd());
        const startLine = offset || 0;
        const selectedLineCount =
          content.length === 0 ? 0 : selectedLines.length;
        const reportedLines = _meta?.originalLineCount;
        const hasOriginalLineCount = reportedLines !== undefined;
        // A remote editor can return an empty selection from an unsaved buffer.
        // Only the reader's own line count can distinguish a blank line from EOF.
        if (
          content === '' &&
          !_meta?.truncatedByBytes &&
          (reportedLines === undefined || startLine >= reportedLines)
        ) {
          const exact =
            reportedLines !== undefined &&
            _meta?.originalLineCountExact !== false;
          return {
            llmContent: '',
            returnDisplay: exact
              ? `Read 0 lines at offset ${startLine} (EOF, ${reportedLines} total lines).`
              : `No text returned at offset ${startLine}. The total line count is unknown.`,
            emptyTextRange: true,
            ...(exact && {
              originalLineCount: reportedLines,
              originalLineCountExact: true,
            }),
            isTruncated: true,
            stats,
          };
        }
        const originalLineCount =
          reportedLines ??
          (lookAhead || stats.size >= TEXT_RANGE_FAST_PATH_MAX_SIZE
            ? startLine + selectedLineCount + (hasMoreLines ? 1 : 0)
            : await countFileLines(contentPath));
        const originalLineCountExact =
          _meta?.originalLineCountExact === false
            ? false
            : hasOriginalLineCount ||
              (lookAhead
                ? !hasMoreLines && !_meta?.truncatedByBytes
                : stats.size < TEXT_RANGE_FAST_PATH_MAX_SIZE);
        const configCharLimit = config.getTruncateToolOutputThreshold();

        // Apply character limit truncation
        let llmContent = '';
        let contentLengthTruncated = false;
        let linesIncluded = 0;

        let pageBudget = options.codeModeTextBudget;
        let rawLineIncomplete = false;
        let rawPaginationUnavailable = false;
        if (Number.isFinite(configCharLimit) || pageBudget !== undefined) {
          const formattedLines: string[] = [];
          let currentLength = 0;

          for (let index = 0; index < selectedLines.length; index++) {
            const line = selectedLines[index];
            const sep = linesIncluded > 0 ? 1 : 0; // newline separator
            const projectedLength = currentLength + line.length + sep;
            let remainingAfterRaw = pageBudget;
            if (pageBudget !== undefined) {
              // Count the quotes once. On subsequent lines the two quote
              // characters account for the escaped newline instead.
              const rawCost = JSON.stringify(rawLines[index]).length;
              if (linesIncluded === 0 && rawCost > pageBudget) {
                // Keep the pre-Code-Mode read useful when one raw line cannot
                // fit even without its display copy.
                rawPaginationUnavailable = true;
                pageBudget = undefined;
                remainingAfterRaw = undefined;
              } else {
                remainingAfterRaw = pageBudget - rawCost;
                if (remainingAfterRaw < currentLength + sep) break;
              }
            }
            linesIncluded++;

            if (
              projectedLength <= configCharLimit &&
              (remainingAfterRaw === undefined ||
                projectedLength <= remainingAfterRaw)
            ) {
              formattedLines.push(line);
              currentLength = projectedLength;
              pageBudget = remainingAfterRaw;
            } else {
              // Display clipping does not make the complete raw line partial.
              const remaining = Math.max(
                Math.min(
                  configCharLimit,
                  remainingAfterRaw ?? Number.POSITIVE_INFINITY,
                ) -
                  currentLength -
                  sep,
                0,
              );
              const marker = '... [truncated]';
              // Preserve direct reads' minimum preview. The Code Mode header
              // reserve also covers a marker when the display is full.
              const preview =
                remainingAfterRaw === undefined
                  ? Math.max(remaining, 10)
                  : Math.max(remaining - marker.length, 0);
              formattedLines.push(
                line.slice(0, safeHeadEnd(line, preview)) + marker,
              );
              contentLengthTruncated = true;
              break;
            }
          }

          llmContent = formattedLines.join('\n');
        } else {
          // No character limit, use all selected lines
          llmContent = selectedLines.join('\n');
          linesIncluded = selectedLines.length;
        }

        // Ignore a byte cutoff that falls on a later page.
        const consumedRange = linesIncluded === selectedLines.length;
        if (
          _meta?.truncatedByBytes === true &&
          consumedRange &&
          !hasMoreLines
        ) {
          const marker = '... [truncated]';
          if (!llmContent.endsWith(marker)) {
            const prefix = Number.isFinite(configCharLimit)
              ? llmContent.slice(
                  0,
                  safeHeadEnd(
                    llmContent,
                    Math.max(configCharLimit - marker.length - 1, 0),
                  ),
                )
              : llmContent;
            const separator =
              prefix.length === 0 || prefix.endsWith('\n') ? '' : '\n';
            llmContent = prefix + separator + marker;
          }
          contentLengthTruncated = true;
          rawLineIncomplete = pageBudget !== undefined;
        }

        const actualEndLine = startLine + linesIncluded;
        // Code Mode can still return a display-clipped line in rawText. Other
        // reads retain the original behavior of rereading that line.
        const rewindLastLine =
          rawLineIncomplete ||
          (pageBudget === undefined && contentLengthTruncated);
        const nextLineOffset = rewindLastLine
          ? actualEndLine - 1
          : actualEndLine;
        const contentRangeTruncated =
          !consumedRange ||
          startLine > 0 ||
          !originalLineCountExact ||
          actualEndLine < originalLineCount;
        const isTruncated = contentRangeTruncated || contentLengthTruncated;
        const lineCountLabel = originalLineCountExact
          ? `${originalLineCount}`
          : `at least ${originalLineCount}`;

        // By default, return nothing to streamline the common case of a successful read_file.
        let returnDisplay = '';
        if (isTruncated) {
          returnDisplay = `Read lines ${
            startLine + 1
          }-${actualEndLine} of ${lineCountLabel} from ${relativePathForDisplay}`;
          if (contentLengthTruncated) {
            returnDisplay += ' (truncated)';
          }
        }

        return {
          llmContent,
          returnDisplay,
          isTruncated,
          originalLineCount,
          originalLineCountExact,
          ...codeModeFields(() => ({
            ...(!rawPaginationUnavailable && {
              rawText: rawLines
                .slice(0, Math.max(nextLineOffset - startLine, 0))
                .join('\n'),
              ...(rawLineIncomplete && { lastLineIncomplete: true }),
            }),
          })),
          linesShown: [startLine + 1, actualEndLine],
          ...(nextLineOffset > startLine &&
            (!consumedRange ||
              rewindLastLine ||
              hasMoreLines ||
              (!originalLineCountExact &&
                (!lookAhead || hasOriginalLineCount)) ||
              nextLineOffset < originalLineCount) && { nextLineOffset }),
          stats,
        };
      }
      case 'image': {
        if (omniModule) {
          // Omni: upload the ORIGINAL bytes — no local resize (that is a
          // lossy transform reserved for omni policies with disclosure).
          // renderImageOverview is skipped entirely on this path.
          return await omniModule.readMediaViaOmniDelivery({
            filePath: contentPath,
            config,
            displayName,
            relativePathForDisplay,
            expectedModality: 'image',
            signal,
          });
        }
        if (shouldRenderImageOverview) {
          try {
            const viewSignal = signal ?? new AbortController().signal;
            const view = descriptor
              ? await renderImageBufferOverview(
                  await readBytes(),
                  filePath,
                  viewSignal,
                )
              : await renderImageOverview(contentPath, viewSignal);
            signal?.throwIfAborted();
            if (
              mediaLimits &&
              base64ByteLength(view.bytes.length) >
                mediaLimits.maxInlineMediaBase64Bytes
            ) {
              return mediaTooLarge();
            }
            const registry = config.getToolRegistry?.();
            const codeModeOnly = config.getCodeModeOnly?.();
            const declaredTools = new Set(
              registry
                ?.getFunctionDeclarations()
                .map((declaration) => declaration.name),
            );
            const zoomDeclared = declaredTools.has('zoom_image');
            // Reachability, not existence (#12271): advertising a tool the
            // session cannot call costs the model a turn. Checking
            // `tool_search` alone is enough even though invoking a deferred
            // tool also needs `tool_call` — when either bridge tool is
            // unavailable, deferred tools are declared eagerly, which
            // `zoomDeclared` already covers.
            const zoomAvailable = codeModeOnly
              ? registry
                  ?.getCodeModeBindingPlan()
                  .bindings.some((binding) => binding.name === 'zoom_image')
              : zoomDeclared ||
                (declaredTools.has('tool_search') &&
                  registry
                    ?.getDeferredToolSummary()
                    .some((tool) => tool.name === 'zoom_image'));
            let zoomHint = '';
            if (zoomAvailable) {
              // CodeModeOnly calls zoom_image through `exec`, never `tool_call`;
              // if its schema is deferred, exec's own guidance points the model
              // at tool_search.
              const toolName = codeModeOnly ? 'tools.zoom_image' : 'zoom_image';
              zoomHint =
                codeModeOnly || zoomDeclared
                  ? ` If details are too small, call ${toolName} with coordinates normalized from 0 to 1000.`
                  : ' If details are too small, review zoom_image with tool_search and invoke it through tool_call, with coordinates normalized from 0 to 1000.';
            }
            return {
              llmContent: [
                {
                  text:
                    `Image overview: ${view.outputWidth}x${view.outputHeight}; ` +
                    `oriented source: ${view.sourceWidth}x${view.sourceHeight}.` +
                    zoomHint,
                },
                {
                  inlineData: {
                    data: view.bytes.toString('base64'),
                    mimeType: view.mimeType,
                    displayName,
                  },
                },
              ],
              returnDisplay: `Read image file: ${relativePathForDisplay}`,
            };
          } catch (error) {
            signal?.throwIfAborted();
            if (error instanceof ImageViewError) {
              // Size failures stay a hard error: the raw-bytes branch below
              // cannot shrink them either.
              if (
                error.code === 'source_too_large' ||
                error.code === 'output_too_large'
              ) {
                const userMessage = error.message.replace(`: ${filePath}`, '');
                return {
                  llmContent: userMessage,
                  returnDisplay: userMessage,
                  error: error.message,
                  errorType: ToolErrorType.FILE_TOO_LARGE,
                };
              }
              // Undecodable bytes must NOT fall through to the raw-bytes
              // branch: forwarding corrupt media lets the provider reject the
              // whole request with a 400 that aborts the session. Omit the
              // image and stay in-band instead (#9291).
              if (
                (error.code === 'decode_failed' ||
                  error.code === 'unsupported_image') &&
                !preserveUnsupportedImage
              ) {
                const notice =
                  `Image ${relativePathForDisplay} could not be decoded ` +
                  '(corrupt or unsupported encoding), so its data was omitted ' +
                  'from the model request. Ask the user for a readable PNG, ' +
                  'JPEG, or WebP version if the image content matters.';
                return {
                  llmContent: notice,
                  returnDisplay: `Omitted undecodable image: ${relativePathForDisplay}`,
                };
              }
              // Remaining non-size failures (renderer unavailable, animated
              // input) fall through to the legacy inline-bytes branch rather
              // than hard-failing the read, matching main's forward-verbatim
              // behaviour.
            } else {
              throw error;
            }
          }
        }
        if (
          !PROVIDER_SAFE_IMAGE_MIME_TYPES.has(mediaMimeType) &&
          !preserveUnsupportedImage
        ) {
          // The overview renderer never ran for this MIME, and providers
          // reject media they cannot consume with a request-validation 400
          // that aborts the whole session (image/heic on Responses-compatible
          // routes). Omit the unsafe media and deliver an in-band notice so
          // the turn continues and the model can explain the gap (#9291).
          const notice =
            `Image format ${mediaMimeType} (${relativePathForDisplay}) cannot ` +
            'be safely sent to the model, so its data was omitted from the ' +
            'request. Ask the user for a PNG, JPEG, WebP, or GIF version if ' +
            'the image content matters.';
          return {
            llmContent: notice,
            returnDisplay: `Omitted unsupported image format: ${relativePathForDisplay} (${mediaMimeType})`,
          };
        }
        const contentBuffer = await readMediaBytes();
        if (contentBuffer === undefined) return mediaTooLarge();
        signal?.throwIfAborted();
        if (mediaMimeType === 'image/gif') {
          // GIFs skip the canonical overview renderer (which rejects GIF so
          // zoom_image never treats it as static crop-eligible media). Validate
          // decodability here (#9291) and downscale oversized GIFs to the same
          // visual budget as JPEG/PNG/WebP so a high-resolution GIF cannot
          // exceed provider pixel limits and trigger a 400 (#20115). Small
          // GIFs stay verbatim to preserve animation and original bytes; when
          // sharp is unavailable, keep the legacy forward-verbatim behaviour.
          const sharpModule = await import('sharp').catch(() => undefined);
          if (sharpModule) {
            try {
              const metadata = await sharpModule
                .default(contentBuffer, {
                  failOn: 'error',
                })
                .metadata();
              const { width, height } = orientedSize(metadata);
              if (
                !preserveUnsupportedImage &&
                width > 0 &&
                height > 0 &&
                !fitsVisualBudget({ width, height })
              ) {
                const target = boundedSize(width, height, 1);
                const resized = await sharpModule
                  .default(contentBuffer, {
                    failOn: 'error',
                    limitInputPixels: true,
                  })
                  .rotate()
                  .resize(target.width, target.height, {
                    fit: 'fill',
                    kernel: sharpModule.default.kernel.lanczos3,
                  })
                  .flatten({ background: '#ffffff' })
                  .jpeg({
                    quality: 92,
                    chromaSubsampling: '4:4:4',
                  })
                  .toBuffer();
                signal?.throwIfAborted();
                const resizedBase64 = resized.toString('base64');
                if (
                  mediaLimits &&
                  resizedBase64.length > mediaLimits.maxInlineMediaBase64Bytes
                ) {
                  return mediaTooLarge();
                }
                const resizedSizeInMB = resizedBase64.length / (1024 * 1024);
                if (resizedSizeInMB > 9.9) {
                  return {
                    llmContent: `File exceeds the 10MB data URI limit after base64 encoding (${resizedSizeInMB.toFixed(2)}MB encoded).`,
                    returnDisplay: `File exceeds the 10MB data URI limit after base64 encoding.`,
                    error: `File exceeds the 10MB data URI limit after base64 encoding: ${displayPath} (${resizedSizeInMB.toFixed(2)}MB encoded)`,
                    errorType: ToolErrorType.FILE_TOO_LARGE,
                  };
                }
                const frameNote =
                  (metadata.pages ?? 1) > 1
                    ? ' (first frame of animated GIF)'
                    : '';
                return {
                  llmContent: [
                    {
                      text:
                        `Image overview: ${target.width}x${target.height}; ` +
                        `source: ${width}x${height}${frameNote}.`,
                    },
                    {
                      inlineData: {
                        data: resizedBase64,
                        mimeType: 'image/jpeg',
                        displayName,
                      },
                    },
                  ],
                  returnDisplay: `Read image file: ${relativePathForDisplay}`,
                };
              }
            } catch {
              signal?.throwIfAborted();
              if (!preserveUnsupportedImage) {
                const notice =
                  `Image ${relativePathForDisplay} could not be decoded ` +
                  '(corrupt or unsupported encoding), so its data was omitted ' +
                  'from the model request. Ask the user for a readable PNG, ' +
                  'JPEG, WebP, or GIF version if the image content matters.';
                return {
                  llmContent: notice,
                  returnDisplay: `Omitted undecodable image: ${relativePathForDisplay}`,
                };
              }
            }
          }
        }
        const base64Data = contentBuffer.toString('base64');
        const base64SizeInMB = base64Data.length / (1024 * 1024);
        if (base64SizeInMB > 9.9) {
          return {
            llmContent: `File exceeds the 10MB data URI limit after base64 encoding (${base64SizeInMB.toFixed(2)}MB encoded).`,
            returnDisplay: `File exceeds the 10MB data URI limit after base64 encoding.`,
            error: `File exceeds the 10MB data URI limit after base64 encoding: ${displayPath} (${base64SizeInMB.toFixed(2)}MB encoded)`,
            errorType: ToolErrorType.FILE_TOO_LARGE,
          };
        }
        return {
          llmContent: {
            inlineData: {
              data: base64Data,
              mimeType: mediaMimeType,
              displayName,
            },
          },
          returnDisplay: `Read image file: ${relativePathForDisplay}`,
        };
      }
      case 'audio':
      case 'video': {
        if (omniModule) {
          // Delegated to the omni module: fail-closed delivery via the
          // DashScope upload channel; user aborts are rethrown and land in
          // this function's outer abort handling.
          return await omniModule.readMediaViaOmniDelivery({
            filePath: contentPath,
            config,
            displayName,
            relativePathForDisplay,
            expectedModality: fileType,
            signal,
          });
        }
        const contentBuffer = await readBytes();
        const base64Data = contentBuffer.toString('base64');
        const base64SizeInMB = base64Data.length / (1024 * 1024);
        // Use 9.9MB instead of 10MB to leave margin for small overhead (#1880)
        if (base64SizeInMB > 9.9) {
          return {
            llmContent: `File exceeds the 10MB data URI limit after base64 encoding (${base64SizeInMB.toFixed(2)}MB encoded).`,
            returnDisplay: `File exceeds the 10MB data URI limit after base64 encoding.`,
            error: `File exceeds the 10MB data URI limit after base64 encoding: ${displayPath} (${base64SizeInMB.toFixed(2)}MB encoded)`,
            errorType: ToolErrorType.FILE_TOO_LARGE,
          };
        }
        return {
          llmContent: {
            inlineData: {
              data: base64Data,
              mimeType: mediaMimeType,
              displayName,
            },
          },
          returnDisplay: `Read ${fileType} file: ${relativePathForDisplay}`,
        };
      }
      case 'pdf': {
        // When `pages` is provided, always extract text (even if model supports PDF natively).
        // When model supports PDF modality and no pages requested, send as base64.
        // Otherwise, fall back to pdftotext for text extraction.
        if (!pageRange && modalities.pdf) {
          // Model supports PDF natively — send as base64
          const contentBuffer = await readMediaBytes();
          if (contentBuffer === undefined) return mediaTooLarge();
          signal?.throwIfAborted();
          const base64Data = contentBuffer.toString('base64');
          const base64SizeInMB = base64Data.length / (1024 * 1024);
          if (base64SizeInMB > 9.9) {
            return {
              llmContent: `File exceeds the 10MB data URI limit after base64 encoding (${base64SizeInMB.toFixed(2)}MB encoded).`,
              returnDisplay: `File exceeds the 10MB data URI limit after base64 encoding.`,
              error: `File exceeds the 10MB data URI limit after base64 encoding: ${displayPath} (${base64SizeInMB.toFixed(2)}MB encoded)`,
              errorType: ToolErrorType.FILE_TOO_LARGE,
            };
          }
          return {
            llmContent: {
              inlineData: {
                data: base64Data,
                mimeType: 'application/pdf',
                displayName,
              },
            },
            returnDisplay: `Read pdf file: ${relativePathForDisplay}`,
          };
        }

        // Text-first: extract via pdftotext (for a pages parameter, or models
        // without native PDF support). Only when the text overflows the token
        // budget or extraction fails (scanned / no text layer) do we fall back
        // to rendering pages as images.
        const pdfResult = await extractPDFText(pdfSource, {
          ...pageRange,
          signal,
        });
        signal?.throwIfAborted();
        const estimatedTokens = pdfResult.success
          ? estimatePDFTextOutputTokens(pdfResult.text)
          : 0;
        if (pdfResult.success) {
          if (estimatedTokens <= PDF_TEXT_RESULT_MAX_TOKENS) {
            const pagesLabel = normalizedPages
              ? ` (pages ${normalizedPages})`
              : '';
            return {
              llmContent: pdfResult.text,
              returnDisplay: `Read pdf as text${pagesLabel}: ${relativePathForDisplay}`,
              stats,
            };
          }
        }

        // Extraction overflowed (dense text) or failed (scanned / no text
        // layer). Both converge here, resolved by the ordered, mutually
        // exclusive fallbacks below. Tag each rendered page with its source
        // page number so the model / bridge can cite pages.
        const toImageParts = (
          images: PDFRenderedImage[],
          startPage: number,
        ): Part[] =>
          images.map((image, index) => ({
            inlineData: {
              data: image.data,
              mimeType: image.mimeType,
              displayName: `${displayName} (page ${startPage + index})`,
            },
          }));

        // (1) Render to the vision main model itself (explicit read). With no
        //     page range, render from the start up to the per-read ceiling.
        if (willRenderPdfImages) {
          const startPage = pageRange?.firstPage ?? 1;
          const render = await renderPDFPagesToImages(pdfSource, {
            ...(pageRange ?? {
              firstPage: 1,
              lastPage: PDF_MAX_PAGES_PER_READ,
            }),
            signal,
            ...(mediaLimits && {
              maxTotalBase64Bytes: mediaLimits.maxInlineMediaBase64Bytes,
            }),
          });
          signal?.throwIfAborted();
          if (
            (!render.success && render.tooLarge) ||
            (mediaLimits &&
              pageRange &&
              render.success &&
              render.bytesTruncated)
          ) {
            return mediaTooLarge(!render.success ? render.error : undefined);
          }
          if (render.success && render.images.length > 0) {
            if (
              mediaLimits &&
              pageRange &&
              render.images.length !== pageRange.lastPage - startPage + 1
            ) {
              pdfPageCount = await getPDFPageCount(pdfSource, signal);
              signal?.throwIfAborted();
              const lastPage = Math.min(
                pageRange.lastPage,
                pdfPageCount ?? pageRange.lastPage,
              );
              if (render.images.length !== lastPage - startPage + 1) {
                const message =
                  'The requested PDF page range was not fully rendered. Use a range within the document.';
                return {
                  llmContent: message,
                  returnDisplay: message,
                  error: message,
                  errorType: ToolErrorType.READ_CONTENT_FAILURE,
                };
              }
            }
            const parts = toImageParts(render.images, startPage);
            const reportedPageCount =
              pageRange &&
              pdfPageCount != null &&
              pageRange.lastPage > pdfPageCount
                ? pdfPageCount
                : undefined;
            if (reportedPageCount !== undefined) {
              parts.push({
                text: `[The document has ${pdfPageCount} pages; rendered pages ${startPage}-${startPage + render.images.length - 1}.]`,
              });
            }
            // Never drop pages silently. Two ways a no-page-range read can be
            // partial: the byte cap kicked in, or the render filled the page
            // ceiling (the page count was unknown/underestimated upstream, so
            // more pages may follow).
            if (render.bytesTruncated) {
              parts.push({
                text: `[Rendered the first ${render.images.length} page(s) of "${displayName}"; later pages were omitted to stay within size limits. Use the 'pages' parameter to read a specific range.]`,
              });
            } else if (
              !pageRange &&
              render.images.length >= PDF_MAX_PAGES_PER_READ
            ) {
              parts.push({
                text: `[Rendered the first ${render.images.length} page(s) (the per-read maximum) of "${displayName}". If the document has more pages, use the 'pages' parameter to read a later range.]`,
              });
            }
            return {
              llmContent: parts,
              ...(parts.length > render.images.length &&
                codeModeFields(() => {
                  const lastPage = startPage + render.images.length - 1;
                  return {
                    firstPage: startPage,
                    lastPage,
                    ...(reportedPageCount !== undefined && {
                      totalPages: reportedPageCount,
                    }),
                    ...((render.bytesTruncated ||
                      (!pageRange &&
                        render.images.length >= PDF_MAX_PAGES_PER_READ)) && {
                      nextPage: lastPage + 1,
                      morePages: render.bytesTruncated ? 'known' : 'possible',
                    }),
                  };
                })),
              returnDisplay: `Read pdf as ${render.images.length} image(s): ${relativePathForDisplay}`,
              stats,
            };
          }
          // Render unavailable/failed — fall through to the text-based
          // guidance / error below so the user still gets an actionable
          // message (e.g. install poppler-utils).
          const renderError = render.success
            ? 'renderer returned no page images'
            : render.error;
          debugLogger.debug(
            `PDF image render failed, falling back to text outcome: file=${relativePathForDisplay}, error=${renderError}`,
          );
        }

        // (2) Prepare a bounded vision-bridge candidate for a text-only model.
        //     Failed extraction is irreducible. Overflow is only irreducible
        //     when the request already targets a single page; multi-page text
        //     stays text-first and falls through to narrower-range guidance.
        const isSinglePageRead = pageRange
          ? pageRange.firstPage === pageRange.lastPage
          : pdfPageCount === 1;
        const singlePageTextOverflow =
          pdfResult.success &&
          estimatedTokens > PDF_TEXT_RESULT_MAX_TOKENS &&
          isSinglePageRead;
        if (renderForBridge && (!pdfResult.success || singlePageTextOverflow)) {
          if (pageRange && pdfPageCount === undefined) {
            pdfPageCount = await getPDFPageCount(pdfSource, signal);
            signal?.throwIfAborted();
          }
          const firstPage = pageRange?.firstPage ?? 1;
          const requestedLastPage =
            pageRange?.lastPage ??
            pdfPageCount ??
            firstPage + VISION_BRIDGE_MAX_IMAGES - 1;
          const effectiveRequestedLastPage =
            pdfPageCount == null
              ? requestedLastPage
              : Math.min(requestedLastPage, pdfPageCount);
          const lastPage = Math.min(
            effectiveRequestedLastPage,
            firstPage + VISION_BRIDGE_MAX_IMAGES - 1,
          );
          const render =
            lastPage >= firstPage
              ? await renderPDFPagesToImages(pdfSource, {
                  firstPage,
                  lastPage,
                  signal,
                  ...(mediaLimits && {
                    maxTotalBase64Bytes: mediaLimits.maxInlineMediaBase64Bytes,
                  }),
                })
              : {
                  success: false as const,
                  error: 'The requested page range is outside the PDF.',
                };
          signal?.throwIfAborted();
          if (
            (!render.success && 'tooLarge' in render && render.tooLarge) ||
            (mediaLimits &&
              pageRange &&
              render.success &&
              render.bytesTruncated)
          ) {
            return mediaTooLarge(!render.success ? render.error : undefined);
          }
          if (render.success && render.images.length > 0) {
            const parts = toImageParts(render.images, firstPage);
            const renderedLastPage = firstPage + render.images.length - 1;
            let continuation: VisionBridgePdfContinuation | undefined;
            if (pdfPageCount != null) {
              const actualRequestedLastPage = pageRange
                ? Math.min(pageRange.lastPage, pdfPageCount)
                : pdfPageCount;
              if (actualRequestedLastPage > renderedLastPage) {
                continuation = {
                  certainty: 'known',
                  firstPage: renderedLastPage + 1,
                  lastPage: actualRequestedLastPage,
                };
              }
            } else {
              const renderedRequestedPageCount = lastPage - firstPage + 1;
              const reachedEndOfFile =
                render.images.length < renderedRequestedPageCount &&
                !render.bytesTruncated;
              const requestedHasMore =
                pageRange == null || pageRange.lastPage > renderedLastPage;
              if (
                !reachedEndOfFile &&
                requestedHasMore &&
                (render.bytesTruncated ||
                  render.images.length >= VISION_BRIDGE_MAX_IMAGES)
              ) {
                continuation = {
                  certainty: 'possible',
                  firstPage: renderedLastPage + 1,
                  ...(pageRange && {
                    requestedLastPage: pageRange.lastPage,
                  }),
                };
              }
            }
            if (continuation) {
              const suggestedLast = Math.min(
                (continuation.certainty === 'known'
                  ? continuation.lastPage
                  : continuation.requestedLastPage) ??
                  continuation.firstPage + VISION_BRIDGE_MAX_IMAGES - 1,
                continuation.firstPage + VISION_BRIDGE_MAX_IMAGES - 1,
              );
              const omitted =
                continuation.certainty === 'known'
                  ? `pages ${continuation.firstPage}-${continuation.lastPage} were not included`
                  : continuation.requestedLastPage
                    ? `additional requested pages may exist from page ${continuation.firstPage} through page ${continuation.requestedLastPage}`
                    : `later pages may remain after page ${renderedLastPage}`;
              const instruction =
                continuation.certainty === 'known'
                  ? 'Use'
                  : 'If continuation is needed, use';
              parts.push({
                text: `[Rendered PDF pages ${firstPage}-${renderedLastPage} of ${JSON.stringify(displayName)} for transcription; ${omitted}. ${instruction} read_file on the original PDF with pages "${continuation.firstPage}-${suggestedLast}" to continue.]`,
              });
            }
            let candidate: PDFVisionBridgeCandidate | undefined;
            if (preparePdfForVisionBridge) {
              let fallback: PDFVisionBridgeFallback;
              if (pdfResult.success) {
                const guidance = buildPDFTextTooLargeGuidance(
                  displayName,
                  estimatedTokens,
                  normalizedPages,
                );
                fallback = {
                  llmContent: guidance,
                  returnDisplay: `PDF text too large: ${relativePathForDisplay}`,
                  error: guidance,
                  errorType: ToolErrorType.FILE_TOO_LARGE,
                };
              } else {
                fallback = {
                  llmContent: `[Cannot extract text from PDF: "${displayName}". ${pdfResult.error}]`,
                  returnDisplay: `Failed to read pdf: ${relativePathForDisplay}`,
                  error: pdfResult.error,
                  errorType: ToolErrorType.READ_CONTENT_FAILURE,
                };
              }
              candidate = {
                reason: pdfResult.success
                  ? 'single_page_text_overflow'
                  : 'text_extraction_failed',
                displayName,
                renderedRange: {
                  firstPage,
                  lastPage: renderedLastPage,
                },
                ...(continuation && { continuation }),
                fallback,
              };
            }
            return {
              llmContent: parts,
              ...(continuation &&
                codeModeFields(() => ({
                  firstPage,
                  lastPage: renderedLastPage,
                  nextPage: continuation.firstPage,
                  morePages: continuation.certainty,
                }))),
              returnDisplay: `Rendered ${render.images.length} page(s) for transcription: ${relativePathForDisplay}`,
              stats,
              ...(candidate && { pdfVisionBridgeCandidate: candidate }),
            };
          }
          const renderError = render.success
            ? 'renderer returned no page images'
            : render.error;
          debugLogger.debug(
            `PDF bridge render failed, falling back to text outcome: file=${relativePathForDisplay}, error=${renderError}`,
          );
        }

        if (pdfResult.success) {
          // Overflowed text: guidance to narrow the range.
          const guidance = buildPDFTextTooLargeGuidance(
            displayName,
            estimatedTokens,
            normalizedPages,
          );
          debugLogger.debug(
            `PDF text extraction output exceeds token limit: file=${relativePathForDisplay}, pages=${normalizedPages ?? 'all'}, limit=${PDF_TEXT_RESULT_MAX_TOKENS}`,
          );
          // (3) Reference (no pages, `@`-attached): guidance without a failed read.
          if (!pageRange && largePdfBehavior === 'reference') {
            return {
              llmContent: guidance,
              returnDisplay: `Referenced large PDF: ${relativePathForDisplay}`,
              stats,
            };
          }
          // (4) Text fallback: surface the too-large guidance as an error.
          return {
            llmContent: guidance,
            returnDisplay: `PDF text too large: ${relativePathForDisplay}`,
            error: guidance,
            errorType: ToolErrorType.FILE_TOO_LARGE,
            stats,
          };
        }

        // pdftotext failed or not available and no render path handled it —
        // return a helpful error (scanned PDF on a text-only model without an
        // available bridge, or poppler entirely missing).
        return {
          llmContent: `[Cannot extract text from PDF: "${displayName}". ${pdfResult.error}]`,
          returnDisplay: `Failed to read pdf: ${relativePathForDisplay}`,
          error: pdfResult.error,
          errorType: ToolErrorType.READ_CONTENT_FAILURE,
        };
      }
      case 'notebook': {
        try {
          const { content, isTruncated, codeModeData } = descriptor
            ? formatNotebookWithMetadata((await readBytes()).toString('utf8'))
            : await readNotebookWithMetadata(contentPath);
          return {
            llmContent: content,
            ...(codeModeData && { codeModeData }),
            returnDisplay: `Read notebook: ${relativePathForDisplay}`,
            isTruncated,
            stats,
          };
        } catch (e: unknown) {
          const msg = getErrorMessage(e);
          return {
            llmContent: `Error parsing notebook ${relativePathForDisplay}: ${msg}`,
            returnDisplay: `Error reading notebook: ${relativePathForDisplay}`,
            error: `Error parsing notebook ${displayPath}: ${msg}`,
            errorType: ToolErrorType.READ_CONTENT_FAILURE,
          };
        }
      }
      default: {
        // Should not happen with current detectFileType logic
        const exhaustiveCheck: never = fileType;
        return {
          llmContent: `Unhandled file type: ${exhaustiveCheck}`,
          returnDisplay: `Skipped unhandled file type: ${relativePathForDisplay}`,
          error: `Unhandled file type for ${displayPath}`,
        };
      }
    }
  } catch (error) {
    if (signal?.aborted || isAbortError(error)) {
      throw error;
    }
    const errorMessage = getErrorMessage(error);
    return {
      llmContent: `Error reading file ${relativePathForDisplay}: ${errorMessage}`,
      returnDisplay: `Error reading file ${relativePathForDisplay}: ${errorMessage}`,
      error: `Error reading file ${relativePathForDisplay}: ${errorMessage}`,
      errorType: ToolErrorType.READ_CONTENT_FAILURE,
    };
  }
}

export function getFileReadErrorResult(
  error: unknown,
  displayPath: string,
  rootDirectory: string,
): ProcessedFileReadResult & { error: string } {
  if (isNodeError(error) && error.code === 'ENOENT') {
    return {
      llmContent:
        'Could not read file because no file was found at the specified path.',
      returnDisplay: 'File not found.',
      error: `File not found: ${displayPath}`,
      errorType: ToolErrorType.FILE_NOT_FOUND,
    };
  }
  const relativePath = path
    .relative(rootDirectory, displayPath)
    .replace(/\\/g, '/');
  const message = `Error reading file ${relativePath}: ${getErrorMessage(error)}`;
  return {
    llmContent: message,
    returnDisplay: message,
    error: message,
    errorType: ToolErrorType.READ_CONTENT_FAILURE,
  };
}

export function getRangeReadByteLimit(config: Config): number {
  const charLimit = config.getTruncateToolOutputThreshold();
  if (charLimit === Number.POSITIVE_INFINITY) {
    return Number.MAX_SAFE_INTEGER;
  }
  if (!Number.isFinite(charLimit)) {
    return DEFAULT_RANGE_READ_BYTES;
  }
  // Leave enough byte headroom for UTF-8 text so the character budget remains
  // the primary truncation control for normal source/log content.
  return Math.max(DEFAULT_RANGE_READ_BYTES, Math.floor(charLimit) * 4);
}

function normalizeRangeReadByteLimit(maxOutputBytes: number | undefined) {
  if (maxOutputBytes === Number.POSITIVE_INFINITY) {
    return Number.POSITIVE_INFINITY;
  }
  return typeof maxOutputBytes === 'number' && Number.isFinite(maxOutputBytes)
    ? maxOutputBytes
    : DEFAULT_RANGE_READ_BYTES;
}

export async function fileExists(filePath: string): Promise<boolean> {
  try {
    await fsPromises.access(filePath, fs.constants.F_OK);
    return true;
  } catch (_: unknown) {
    return false;
  }
}
