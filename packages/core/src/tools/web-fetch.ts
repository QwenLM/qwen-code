/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { codeModeFields } from '../code-mode/tool-call-runtime.js';
import {
  MAX_SESSION_BYTES,
  truncateToolOutput,
  WEB_FETCH_SAVED_TEXT_PREFIX,
  WEB_FETCH_URL_PREFIX,
} from './truncation.js';
import { measureToolOutput, type ToolOutputSize } from './tool-output-size.js';
import { LRUCache } from 'mnemonist';
import { rm } from 'node:fs/promises';
import type { Config } from '../config/config.js';
import {
  fetchWithPolicy,
  type FetchPolicyRedirect,
  type FetchPolicyResponse,
  isConnectionLevelError,
  isPrivateHost,
} from '../utils/fetch.js';
import type { Storage } from '../config/storage.js';
import {
  formatByteSize,
  isBinaryContentType,
  looksLikeText,
  persistBinaryContent,
  sniffFileKind,
} from '../utils/binary-content.js';
import { extractPDFText } from '../utils/pdf.js';
import { pdfSandboxRefusalMessage } from '../utils/fileUtils.js';
import { runSideQuery } from '../utils/sideQuery.js';
import { ToolErrorType } from './tool-error.js';
import type {
  ToolCallConfirmationDetails,
  ToolInvocation,
  ToolResult,
  ToolConfirmationPayload,
  ToolConfirmationOutcome,
} from './tools.js';
import type { PermissionDecision } from '../permissions/types.js';
import { BaseDeclarativeTool, BaseToolInvocation, Kind } from './tools.js';
import { ToolNames, ToolDisplayNames } from './tool-names.js';
import { isPreapprovedUrl } from './web-fetch-preapproved.js';
import { createDebugLogger, type DebugLogger } from '../utils/debugLogger.js';
import { parsePositiveIntegerEnv } from '../utils/env.js';
import { getErrorMessage } from '../utils/errors.js';

// Full-transfer budget: headers AND body must complete within this window.
const FETCH_TIMEOUT_MS = 60_000;
// Backstop for the post-fetch summarization side query. Deliberately above
// the 240s stream idle watchdog so the watchdog's more specific error fires
// first on a hung stream; this only catches pathological slow-drip streams.
// Expiry does NOT fail the tool — executeDirectFetch falls back to returning
// the raw fetched content.
const SIDE_QUERY_TIMEOUT_MS = 300_000;
// Deployment/test knob (same convention as QWEN_STREAM_IDLE_TIMEOUT_MS):
// override the processing backstop without code changes. Malformed or
// non-positive values fall back to the default. Values above the max timer
// delay (2^31-1 ms) are rejected rather than clamped — Node truncates larger
// delays to 1ms, which would disable processing instead of extending it.
export function sideQueryTimeoutMs(): number {
  const value = parsePositiveIntegerEnv(
    process.env['QWEN_WEB_FETCH_PROCESSING_TIMEOUT_MS'],
    SIDE_QUERY_TIMEOUT_MS,
  );
  return value > 2_147_483_647 ? SIDE_QUERY_TIMEOUT_MS : value;
}
// Truncation applies to converted/decoded text, never to raw HTML — cutting
// markup before conversion silently destroys content deep in large pages.
const MAX_CONTENT_CHARS = 100_000;
const MANAGED_MAX_CONTENT_BYTES = 16 * 1024;
const MAX_RESPONSE_BYTES = 10 * 1024 * 1024;
const MAX_REDIRECTS = 10;

const CACHE_TTL_MS = 15 * 60 * 1000;
const CACHE_CAPACITY = 32;
// mnemonist's LRUCache has no byte-size accounting; refusing to cache huge
// conversions bounds worst-case memory at CACHE_CAPACITY * this limit.
// Belt-and-braces today: every cached content path pre-truncates to
// ~MAX_CONTENT_CHARS, so this only bites if a future path caches
// untruncated content.
const MAX_CACHEABLE_CHARS = 2 * 1024 * 1024;

interface CacheEntry {
  fetchedAt: number;
  status: number;
  statusText: string;
  contentType: string;
  byteLength: number;
  finalUrl: string;
  /**
   * Model-facing text, already truncated: converted markdown for HTML,
   * decoded text for textual types, extracted text for PDFs, '' for other
   * binary content.
   */
  content: string;
  persistedTextPath?: string;
  /**
   * Whether the producer-level truncation below actually reduced `content`.
   * Tracked by content identity, not by the spill path: a failed spill write
   * returns a bounded preview with no `persistedTextPath`.
   */
  reduced?: boolean;
  /** Size of `content` before the producer-level truncation below. */
  rawOutputSize?: ToolOutputSize | null;
  persistedPath?: string;
  persistedSize?: number;
  /** Sniffed mime for the persisted-file note (Content-Type may lie). */
  persistedMime?: string;
}

// Caches are keyed by the session's Storage object: one process can host
// several sessions (ACP/SDK) with distinct runtime directories, and a shared
// cache would leak content and persisted-file paths across them. Keying on
// Storage rather than Config also invalidates the cache when a session
// relocates its workspace (/cd replaces config.storage with a new Storage),
// so stale persisted paths under the old project temp dir are never served.
let cachesByStorage = new WeakMap<Storage, LRUCache<string, CacheEntry>>();

function getUrlCacheFor(storage: Storage): LRUCache<string, CacheEntry> {
  let cache = cachesByStorage.get(storage);
  if (!cache) {
    cache = new LRUCache<string, CacheEntry>(CACHE_CAPACITY);
    cachesByStorage.set(storage, cache);
  }
  return cache;
}

export function clearWebFetchCache(): void {
  cachesByStorage = new WeakMap();
}

// Lazy singleton: defers the turndown import until the first HTML fetch and
// reuses one instance (construction builds rule objects; .turndown() is
// stateless).
interface HtmlToMarkdownConverter {
  turndown(html: string): string;
}
let turndownPromise: Promise<HtmlToMarkdownConverter> | undefined;
function getTurndownService(): Promise<HtmlToMarkdownConverter> {
  return (turndownPromise ??= import('turndown').then((m) => {
    const service = new m.default();
    // Turndown keeps the text of script/style by default; hydration blobs
    // and inline CSS would eat the truncation budget before real content.
    service.remove(['script', 'style', 'noscript']);
    // The html-to-text predecessor skipped images; turndown would emit
    // ![alt](src) — a single data-URI image can consume the entire
    // truncation budget. Anchors keep their hrefs; only images drop.
    service.addRule('drop-images', {
      filter: 'img',
      replacement: () => '',
    });
    return service;
  }));
}

const USER_AGENT_SUFFIX = `(${process.platform}; ${process.arch})`;

/**
 * GitHub blob pages are HTML wrappers; the raw host serves the file itself.
 * This rewrite is applied at invocation-BUILD time (not fetch time) so that
 * permission rules, the confirmation dialog, preapproval, and the network
 * request all see the same destination host — an ask/deny rule for
 * raw.githubusercontent.com must match the request that actually goes there.
 * Matching is on the parsed hostname (github.com, or its www form) and an
 * /owner/repo/blob/... path shape: a lookalike host merely containing
 * "github.com" as a substring, or "github.com"/"/blob/" appearing in the
 * path or query of an unrelated URL, must never trigger the rewrite.
 */
export function rewriteGitHubBlobUrl(url: string): string {
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.toLowerCase();
    if (host !== 'github.com' && host !== 'www.github.com') {
      return url;
    }
    const rawPath = parsed.pathname.replace(/^(\/[^/]+\/[^/]+)\/blob\//, '$1/');
    if (rawPath === parsed.pathname) {
      return url;
    }
    parsed.hostname = 'raw.githubusercontent.com';
    parsed.pathname = rawPath;
    return parsed.toString();
  } catch {
    return url;
  }
}

function hostnameOf(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return url;
  }
}

// Hint read_file only for formats it can actually display (mirrors the
// natively-rendered kinds in fileUtils detectFileType: pdf and images); for
// anything else, state the path and let the model pick a tool (shell,
// python, unzip) — a wrong hint sends it down a dead end. In a tool-execution
// sandbox read_file refuses PDFs, so the PDF hint carries the read path's own
// refusal wording (pdfSandboxRefusalMessage) instead of the native-read hint.
function readHintForPath(persistedPath: string, config: Config): string {
  if (persistedPath.endsWith('.pdf')) {
    const refusal = pdfSandboxRefusalMessage(config);
    return refusal
      ? ` ${refusal}`
      : ` Use ${ToolNames.READ_FILE} to examine it (reads PDFs natively; pass pages for large files).`;
  }
  if (/\.(png|jpe?g|gif|webp)$/.test(persistedPath)) {
    return ` Use ${ToolNames.READ_FILE} to view it.`;
  }
  return '';
}

/**
 * Parameters for the WebFetch tool
 */
export interface WebFetchToolParams {
  /**
   * The URL to fetch content from
   */
  url: string;
  /**
   * The prompt to run on the fetched content
   */
  prompt: string;
  /**
   * Preferred content format (controls only the Accept header)
   * All content is normalized to plain text for LLM processing
   * - auto: Prefers markdown via content negotiation (default)
   * - markdown: Prefer markdown format
   * - html: Prefer HTML format (still converted to text)
   * - text: Prefer plain text format
   */
  format?: 'auto' | 'markdown' | 'html' | 'text';
}

function managedContentPreview(content: string): string {
  if (Buffer.byteLength(JSON.stringify(content)) <= MANAGED_MAX_CONTENT_BYTES)
    return content;
  const notice =
    '\n\n[Content truncated to fit the Managed Session result limit.]';
  let low = 0;
  let high = content.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (
      Buffer.byteLength(JSON.stringify(content.slice(0, mid) + notice)) <=
      MANAGED_MAX_CONTENT_BYTES
    )
      low = mid;
    else high = mid - 1;
  }
  if (low > 0 && /[\uD800-\uDBFF]/u.test(content[low - 1])) low--;
  return content.slice(0, low) + notice;
}

/**
 * Implementation of the WebFetch tool invocation logic
 */
class WebFetchToolInvocation extends BaseToolInvocation<
  WebFetchToolParams,
  ToolResult
> {
  private readonly debugLogger: DebugLogger;

  constructor(
    private readonly config: Config,
    params: WebFetchToolParams,
    private readonly mode: 'local' | 'managed',
  ) {
    super(params);
    this.debugLogger = createDebugLogger('WEB_FETCH');
  }

  private getAcceptHeader(): string {
    const format = this.params.format ?? 'auto';
    switch (format) {
      case 'markdown':
        return 'text/markdown, */*;q=0.1';
      case 'html':
        return 'text/html, */*;q=0.1';
      case 'text':
        return 'text/plain, */*;q=0.1';
      case 'auto':
      default:
        return 'text/markdown, text/html;q=0.9, text/plain;q=0.8, */*;q=0.1';
    }
  }

  private getUserAgent(): string {
    const version = this.config.getCliVersion?.() || 'unknown';
    return `QwenCode/${version} ${USER_AGENT_SUFFIX}`;
  }

  private fetchPlan?: { url: string; upgradedFrom?: string };

  /** The URL actually fetched: blob→raw for GitHub, https upgrade for public hosts. */
  private getFetchUrl(): string {
    return this.getFetchPlan().url;
  }

  private getFetchPlan(): { url: string; upgradedFrom?: string } {
    return (this.fetchPlan ??= this.computeFetchPlan());
  }

  private computeFetchPlan(): { url: string; upgradedFrom?: string } {
    // params.url is already blob→raw normalized at build time (see
    // rewriteGitHubBlobUrl) — only the scheme concern lives here, since the
    // https upgrade never changes the host that permission rules match on.
    let url = this.params.url;
    let upgradedFrom: string | undefined;

    // Upgrade http to https for public hosts on the default port only —
    // localhost/private dev servers legitimately speak plain http, and an
    // explicit non-default port (e.g. :8080) usually means a service that
    // does not answer TLS. Parsing normalizes an explicit :80 away, so the
    // upgraded URL targets 443 rather than TLS-on-80.
    if (url.toLowerCase().startsWith('http://') && !isPrivateHost(url)) {
      try {
        const parsed = new URL(url);
        if (parsed.port === '') {
          upgradedFrom = url;
          parsed.protocol = 'https:';
          url = parsed.toString();
          this.debugLogger.debug(`[WebFetchTool] Upgraded to https: ${url}`);
        }
      } catch {
        // keep the original URL
      }
    }

    return { url, upgradedFrom };
  }

  private buildRedirectResult(redirect: FetchPolicyRedirect): ToolResult {
    const redirectHost = hostnameOf(redirect.redirectUrl);
    const message =
      this.mode === 'managed'
        ? `Redirect (${redirect.status}) was not followed. Make a new web_fetch call for this destination, subject to the same network policy and approval:\n${redirect.redirectUrl}`
        : `REDIRECT DETECTED: The URL redirects to a different host (or scheme/port), which was not followed automatically.

Original URL: ${redirect.originalUrl}
Redirect URL: ${redirect.redirectUrl}
Status: ${redirect.status}

To fetch the redirected content, call ${WebFetchTool.Name} again with:
- url: "${redirect.redirectUrl}"
- prompt: "${this.params.prompt}"`;
    return {
      llmContent: message,
      ...codeModeFields(() => ({
        redirectUrl: redirect.redirectUrl,
        httpStatus: redirect.status,
      })),
      returnDisplay: `Redirected to ${redirectHost} (${redirect.status}) — not followed (different host or scheme/port).`,
    };
  }

  private buildMetadataHeader(entry: CacheEntry): string {
    const urlLine =
      entry.finalUrl !== this.params.url
        ? `${WEB_FETCH_URL_PREFIX}${this.params.url} (final: ${entry.finalUrl})`
        : `${WEB_FETCH_URL_PREFIX}${this.params.url}`;
    return `${urlLine}
Status: ${entry.status} ${entry.statusText || 'OK'} | Content-Type: ${entry.contentType || 'unknown'} | Size: ${entry.byteLength.toLocaleString('en-US')} bytes`;
  }

  private async fetchAndProcess(
    signal: AbortSignal,
  ): Promise<CacheEntry | FetchPolicyRedirect> {
    const fetchUrl = this.getFetchUrl();
    const acceptHeader = this.getAcceptHeader();
    const urlCache =
      this.mode === 'managed' ? undefined : getUrlCacheFor(this.config.storage);

    // The format param changes the Accept header, which can change what the
    // server returns — a URL-only key would serve format:'html' content to a
    // later format:'markdown' call. The session ID isolates conversations
    // that share one Config/Storage (/clear and /new call startNewSession
    // with a fresh ID); old-session entries age out of the LRU.
    const cacheKey = `${this.config.getSessionId?.() ?? ''}|${acceptHeader} ${fetchUrl}`;
    const cached = urlCache?.get(cacheKey);
    if (cached && Date.now() - cached.fetchedAt < CACHE_TTL_MS) {
      this.debugLogger.debug(`[WebFetchTool] Cache hit for ${fetchUrl}`);
      return cached;
    }
    this.debugLogger.debug(
      `[WebFetchTool] Fetching ${fetchUrl} (Accept: ${acceptHeader})`,
    );

    const policyOptions = {
      ...(this.mode === 'managed' ? { networkPolicy: 'public' as const } : {}),
      timeoutMs: FETCH_TIMEOUT_MS,
      maxBytes: MAX_RESPONSE_BYTES,
      maxRedirects: MAX_REDIRECTS,
      signal,
      headers: {
        Accept: acceptHeader,
        'User-Agent': this.getUserAgent(),
      },
    };

    const networkStart = Date.now();
    let result;
    let usedHttpFallback = false;
    try {
      result = await fetchWithPolicy(fetchUrl, policyOptions);
    } catch (error) {
      // The https upgrade is opportunistic. When the connection/TLS
      // handshake itself fails (intranet FQDNs resolving to private
      // addresses that only serve plain http), fall back to the URL the
      // caller actually asked for — the user approved the http URL they
      // supplied, and fallback responses are never cached (see below).
      const { upgradedFrom } = this.getFetchPlan();
      if (
        this.mode !== 'managed' &&
        upgradedFrom &&
        isConnectionLevelError(error)
      ) {
        this.debugLogger.debug(
          `[WebFetchTool] https upgrade failed (${(error as Error).message}); retrying original ${upgradedFrom}`,
        );
        result = await fetchWithPolicy(upgradedFrom, policyOptions);
        usedHttpFallback = true;
      } else {
        throw error;
      }
    }

    const networkMs = Date.now() - networkStart;

    if (result.kind === 'cross-host-redirect') {
      // Never cached; the caller converts it into a redirect ToolResult.
      return result;
    }

    const response: FetchPolicyResponse = result;
    if (response.status < 200 || response.status >= 300) {
      throw new Error(
        `Request failed with status code ${response.status} ${response.statusText}`,
      );
    }

    const extractStart = Date.now();
    const contentType = response.contentType;
    const sniff = sniffFileKind(
      response.body,
      contentType,
      response.contentDisposition,
      response.finalUrl,
    );
    // Servers frequently mislabel binaries (PDF as application/octet-stream
    // or even text/*) — a magic-byte match overrides the Content-Type. When
    // no Content-Type was sent at all, trust a RECOGNIZED filename/URL
    // extension (including a literal .bin) — but never the 'bin' fallback
    // (unknown is not binary), and svg is textual.
    let isBinary =
      isBinaryContentType(contentType) ||
      sniff.magicMatched ||
      (!contentType &&
        sniff.extensionSource === 'name' &&
        sniff.extension !== 'svg');
    // The reverse mislabel also happens: plain text (.txt/.log/.patch behind
    // misconfigured servers) served as application/octet-stream. With no
    // magic match and no recognized filename extension, a printable body is
    // summarized as text instead of persisted as an opaque .bin the model
    // can do nothing with; NUL bytes or invalid UTF-8 keep it binary.
    if (
      isBinary &&
      (contentType.split(';')[0] ?? '').trim().toLowerCase() ===
        'application/octet-stream' &&
      !sniff.magicMatched &&
      sniff.extensionSource === 'fallback' &&
      looksLikeText(response.body)
    ) {
      isBinary = false;
    }

    let persistedPath: string | undefined;
    let persistedSize: number | undefined;
    let persistedMime: string | undefined;
    let content: string;

    if (isBinary) {
      if (this.mode === 'managed')
        throw new Error(
          'Managed web_fetch supports text content only; binary downloads are unavailable.',
        );
      // Keep the raw bytes on disk so the model (or shell tools) can inspect
      // them. Binary bytes are never UTF-8 decoded for the side-query —
      // mojibake wastes tokens and misleads the model. PDFs get real text
      // extraction instead.
      // Persisted binaries count against the same session disk budget as
      // other tool-result persistence (reserve before the async write;
      // roll back on failure).
      const budgetUsed = this.config.getToolResultBytesWritten();
      if (budgetUsed + response.body.length > MAX_SESSION_BYTES) {
        throw new Error(
          `Fetched ${response.body.length} bytes of binary content (${contentType || 'unknown content type'}) but the session's tool-result disk budget is exhausted (${budgetUsed} bytes used of ${MAX_SESSION_BYTES}).`,
        );
      }
      this.config.trackToolResultBytes(response.body.length);

      const persistId = `webfetch-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const persisted = await persistBinaryContent(
        response.body,
        sniff.extension,
        this.config.storage.getToolResultsDir(),
        persistId,
      );
      if ('error' in persisted) {
        this.config.trackToolResultBytes(-response.body.length);
        this.debugLogger.error(
          `[WebFetchTool] Failed to persist binary content: ${persisted.error}`,
        );
        // Binary content that can be neither persisted nor decoded is
        // unusable — surfacing a fake success would feed the side-query no
        // data and mislead the model. Fail the tool call instead.
        throw new Error(
          `Fetched ${response.body.length} bytes of binary content (${contentType || 'unknown content type'}) but failed to save it: ${persisted.error}`,
        );
      }
      persistedPath = persisted.filepath;
      persistedSize = persisted.size;
      persistedMime = sniff.mimeType || contentType;

      content = '';
      if (sniff.extension === 'pdf' && persistedPath) {
        try {
          const pdfText = await extractPDFText(persistedPath, { signal });
          signal.throwIfAborted();
          if (pdfText.success && pdfText.text.trim()) {
            content = pdfText.text;
          } else if (!pdfText.success) {
            this.debugLogger.debug(
              `[WebFetchTool] PDF text extraction failed: ${pdfText.error}`,
            );
          }
        } catch (error) {
          try {
            await rm(persistedPath, { force: true });
            this.config.trackToolResultBytes(-response.body.length);
          } catch (cleanupError) {
            this.debugLogger.error(
              '[WebFetchTool] Failed to remove unused PDF',
              cleanupError,
            );
          }
          throw error;
        }
      }
    } else if (contentType.includes('text/html')) {
      this.debugLogger.debug('[WebFetchTool] Converting HTML to markdown');
      const decoded = response.body.toString('utf-8');
      try {
        const turndown = await getTurndownService();
        content = turndown.turndown(decoded);
      } catch (error) {
        this.debugLogger.error(
          `[WebFetchTool] HTML conversion failed, using raw text`,
          error,
        );
        content = decoded;
      }
    } else {
      content = response.body.toString('utf-8');
    }

    this.debugLogger.debug(
      `[WebFetchTool] network_ms=${networkMs} extract_ms=${Date.now() - extractStart}`,
    );

    let persistedTextPath: string | undefined;
    let rawOutputSize: ToolOutputSize | undefined;
    let reduced = false;
    if (this.mode !== 'managed' && content.length > MAX_CONTENT_CHARS) {
      rawOutputSize = measureToolOutput(content);
      const shortened = await truncateToolOutput(
        this.config,
        'web_fetch',
        content,
        {
          threshold: MAX_CONTENT_CHARS,
          lines: Number.POSITIVE_INFINITY,
          previewChars: MAX_CONTENT_CHARS - 2000,
          keep: 'head',
          layer: 'producer',
        },
      );
      reduced = content !== shortened.content;
      content = shortened.content;
      persistedTextPath = shortened.outputFile;
    }

    const entry: CacheEntry = {
      persistedTextPath,
      reduced,
      rawOutputSize,
      fetchedAt: Date.now(),
      status: response.status,
      statusText: response.statusText,
      contentType,
      byteLength: response.body.length,
      finalUrl: response.finalUrl,
      content,
      persistedPath,
      persistedSize,
      persistedMime,
    };
    // Never cache a fallback response under the cache key: the key is derived
    // from the upgraded https URL, but the bytes came over plaintext http.
    // Caching them would let a later EXPLICIT https fetch of the same URL hit
    // this entry and receive plaintext content without contacting the TLS
    // endpoint — a silent downgrade of exactly the no-downgrade guarantee the
    // fallback is scoped to preserve.
    if (!usedHttpFallback && content.length <= MAX_CACHEABLE_CHARS) {
      urlCache?.set(cacheKey, entry);
    }
    return entry;
  }

  private async executeDirectFetch(signal: AbortSignal): Promise<ToolResult> {
    const startMs = Date.now();
    const elapsedSuffix = () =>
      ` in ${((Date.now() - startMs) / 1000).toFixed(1)}s`;
    try {
      const entry = await this.fetchAndProcess(signal);
      // CacheEntry has no 'kind' discriminant — this narrows to the redirect.
      if ('kind' in entry) {
        const redirect = this.buildRedirectResult(entry);
        return {
          ...redirect,
          returnDisplay: `${redirect.returnDisplay}${elapsedSuffix()}`,
        };
      }

      const header =
        (entry.persistedTextPath
          ? `${WEB_FETCH_SAVED_TEXT_PREFIX}${entry.persistedTextPath}. Page in with read_file using file_path, offset and limit.\n`
          : '') + this.buildMetadataHeader(entry);
      const binaryNote = entry.persistedPath
        ? `\n\n[Binary content (${entry.persistedMime || entry.contentType || 'unknown'}, ${formatByteSize(entry.persistedSize ?? entry.byteLength)}) saved to ${entry.persistedPath}.${readHintForPath(entry.persistedPath, this.config)}]`
        : '';

      const displaySummary = `Received ${formatByteSize(entry.byteLength)} (${entry.status} ${entry.statusText || 'OK'}) from ${hostnameOf(this.params.url)}${entry.persistedPath ? ` — binary saved to ${entry.persistedPath}` : ''}`;

      const fields = codeModeFields(() => ({
        url: entry.finalUrl,
        httpStatus: entry.status,
        ...(this.mode !== 'managed' &&
          (entry.persistedPath || entry.persistedTextPath) && {
            outputFile: entry.persistedPath ?? entry.persistedTextPath,
          }),
        ...(entry.reduced && { truncated: true }),
      }));
      if (this.mode === 'managed') {
        signal.throwIfAborted();
        return {
          ...fields,
          llmContent: `${header}\n\n${entry.content}`,
          returnDisplay: `${displaySummary}${elapsedSuffix()}`,
        };
      }

      // Binary with no extractable text: nothing useful to summarize —
      // return the metadata and file location without a side-query call.
      if (entry.persistedPath && !entry.content) {
        return {
          ...fields,
          llmContent: `${header}\n\n[No text could be extracted from this binary content.]${binaryNote}`,
          returnDisplay: `${displaySummary}${elapsedSuffix()}`,
          persistedOutputFiles: [entry.persistedPath],
          resultFilePaths: [entry.persistedPath],
        };
      }

      // Trusted markdown passthrough: for a curated docs host serving
      // text/markdown under the size cap, return the content verbatim — zero
      // summarization fidelity loss, no extra model call. This is the list's
      // ONLY remaining job: it is a content-processing optimization decided
      // AFTER the fetch was already permitted and completed, never a
      // permission/network grant. Evaluated against the FINAL URL (post
      // blob→raw rewrite and followed redirects) so a redirect out of a
      // path-scoped entry (github.com/QwenLM → elsewhere) falls back to
      // summarization instead of passing through unrelated content.
      const preapproved = isPreapprovedUrl(entry.finalUrl);
      if (
        preapproved &&
        entry.contentType.includes('text/markdown') &&
        entry.content.length <= MAX_CONTENT_CHARS &&
        // Length alone is not "nothing was reduced": the producer's stub lands
        // just under the cap, and a reduced page means this content WAS cut —
        // so hand it to the side query that answers the prompt instead. Keyed
        // on the reduction, not the spill path: a failed spill write still
        // returns a bounded preview, with no path to test.
        !entry.reduced
      ) {
        return {
          ...fields,
          llmContent: `${header}\n\n${entry.content}${binaryNote}`,
          returnDisplay: `${displaySummary}${elapsedSuffix()}`,
          rawOutputSize: entry.rawOutputSize,
          ...(entry.persistedPath
            ? { resultFilePaths: [entry.persistedPath] }
            : {}),
        };
      }

      const persistedOutputFiles = entry.persistedTextPath
        ? [entry.persistedTextPath]
        : entry.reduced
          ? []
          : undefined;
      const fallbackPrompt = `The user requested the following: "${this.params.prompt}".

I have fetched the content from ${this.params.url}. Fetch metadata:
${header}

Please use the following content to answer the user's request.

---
${entry.content}
---`;

      const sideQueryStart = Date.now();
      let resultText: string;
      try {
        // Runs on the fast model (runSideQuery's default) like claw-code's
        // Haiku summarizer.
        const result = await runSideQuery(this.config, {
          purpose: 'web-fetch',
          // Best-effort: a failure falls back to raw content below; retrying
          // 7× just delays that fallback.
          maxAttempts: 1,
          contents: [{ role: 'user', parts: [{ text: fallbackPrompt }] }],
          systemInstruction:
            'Extract and summarize the requested information from the provided web content. ' +
            'Be concise and accurate. Respond only with the requested information.',
          // Stream so the provider SDK's whole-request timeout only bounds
          // connect + first chunk: an exhaustive extraction can legitimately
          // generate for >120s, and a non-streaming call dies at that SDK
          // deadline and is then re-fired by SDK-internal retries (which
          // maxAttempts does not govern).
          stream: true,
          // The question comes before the page, so no later request resends
          // this prompt and a cache marker on it would only pay to write the
          // whole page.
          promptCacheSystemOnly: true,
          abortSignal: AbortSignal.any([
            signal,
            AbortSignal.timeout(sideQueryTimeoutMs()),
          ]),
        });
        // The stream can deliver its final chunk after the user aborts — a
        // cancelled turn must not surface that late success as a result.
        signal.throwIfAborted();
        resultText = (result.text || '').trim();
        this.debugLogger.debug(
          `[WebFetchTool] side_query_ms=${Date.now() - sideQueryStart}`,
        );
      } catch (error) {
        // A cancelled turn must not fabricate a result.
        if (signal.aborted) {
          throw error;
        }
        this.debugLogger.error(
          `[WebFetchTool] side_query_ms=${Date.now() - sideQueryStart} (failed); returning raw content`,
          error,
        );
        // The fetch succeeded; only post-fetch processing failed. Return the
        // normalized raw content instead of discarding the transfer (and, for
        // binaries, orphaning the persisted file).
        return {
          ...fields,
          llmContent: `${header}\n\n[Content processing failed (${getErrorMessage(error)}). The raw fetched content follows.]\n\n${entry.content}${binaryNote}`,
          returnDisplay: `${displaySummary}${elapsedSuffix()} — processing failed, raw content returned`,
          rawOutputSize: entry.rawOutputSize,
          persistedOutputFiles,
          ...(entry.persistedPath
            ? { resultFilePaths: [entry.persistedPath] }
            : {}),
        };
      }
      if (!resultText) {
        resultText =
          '[The processing model returned no content. The fetch itself succeeded — see the metadata above.]';
      }

      return {
        ...fields,
        llmContent: `${header}\n\n${resultText}${binaryNote}`,
        returnDisplay: `${displaySummary}${elapsedSuffix()}`,
        rawOutputSize: entry.rawOutputSize,
        fallbackPersistedOutputFiles: persistedOutputFiles,
        ...(entry.persistedPath
          ? { resultFilePaths: [entry.persistedPath] }
          : {}),
      };
    } catch (e) {
      if (signal.aborted) throw e;
      // e may be a non-Error abort reason (throwIfAborted rethrows whatever
      // the aborting caller passed — e.g. a plain string, or null).
      const errorMessage = `Error during fetch for ${this.params.url}: ${getErrorMessage(e)}`;
      this.debugLogger.error(`[WebFetchTool] ${errorMessage}`, e);
      return {
        llmContent: `Error: ${errorMessage}`,
        returnDisplay: `Error: ${errorMessage}${elapsedSuffix()}`,
        error: {
          message: errorMessage,
          type: ToolErrorType.WEB_FETCH_FALLBACK_FAILED,
        },
      };
    }
  }

  override getDescription(): string {
    const displayPrompt =
      this.params.prompt.length > 100
        ? this.params.prompt.substring(0, 97) + '...'
        : this.params.prompt;
    const format = this.params.format ?? 'auto';
    return `Fetching content from ${this.params.url} (format: ${format}) and processing with prompt: "${displayPrompt}"`;
  }

  /**
   * WebFetch always requires confirmation: it is an egress operation, not a
   * read. A GET discloses its full path and query to a third party, so a
   * model-produced URL (e.g. under prompt injection) is an exfiltration
   * channel regardless of how "trusted" the host is — there is no curated
   * host list this tool can safely auto-allow on the user's behalf. The
   * permission flow consults this default only when no user rule matches, so
   * a user who wants a no-prompt host can still add their own allow rule.
   * (In AUTO mode, WebFetch is excluded from the safe-tool allowlist and
   * instead judged by the exfiltration-aware classifier.)
   */
  override async getDefaultPermission(): Promise<PermissionDecision> {
    return 'ask';
  }

  /**
   * Constructs the web fetch confirmation details.
   */
  override async getConfirmationDetails(
    _abortSignal: AbortSignal,
  ): Promise<ToolCallConfirmationDetails> {
    // Extract the domain for the permission rule.
    const permissionRules = [`WebFetch(${hostnameOf(this.params.url)})`];

    const confirmationDetails: ToolCallConfirmationDetails = {
      type: 'info',
      title: `Confirm Web Fetch`,
      prompt: `Fetch content from ${this.params.url} and process with: ${this.params.prompt}`,
      urls: [this.params.url],
      permissionRules,
      onConfirm: async (
        _outcome: ToolConfirmationOutcome,
        _payload?: ToolConfirmationPayload,
      ) => {
        // No-op: persistence is handled by coreToolScheduler via PM rules
      },
    };
    return confirmationDetails;
  }

  async execute(signal: AbortSignal): Promise<ToolResult> {
    const result = await this.executeDirectFetch(signal);
    if (this.mode !== 'managed') return result;
    const llmContent =
      typeof result.llmContent === 'string'
        ? managedContentPreview(result.llmContent)
        : result.llmContent;
    return {
      ...result,
      llmContent,
      ...(result.codeModeData &&
        result.llmContent !== llmContent &&
        codeModeFields(() => ({ truncated: true }))),
      returnDisplay:
        typeof result.returnDisplay === 'string'
          ? managedContentPreview(result.returnDisplay)
          : result.returnDisplay,
      ...(result.error
        ? {
            error: {
              ...result.error,
              message: managedContentPreview(result.error.message),
            },
          }
        : {}),
    };
  }
}

/**
 * Implementation of the WebFetch tool logic
 */
export class WebFetchTool extends BaseDeclarativeTool<
  WebFetchToolParams,
  ToolResult
> {
  static readonly Name: string = ToolNames.WEB_FETCH;
  override readonly codeModeResultSignature =
    'url?: string; httpStatus?: number; redirectUrl?: string; outputFile?: string; truncated?: boolean';

  constructor(
    private readonly config: Config,
    private readonly mode: 'local' | 'managed' = 'local',
  ) {
    super(
      WebFetchTool.Name,
      ToolDisplayNames.WEB_FETCH,
      'Fetches content from a specified URL and processes it using an AI model\n- Takes a URL and a prompt as input\n- Supports content negotiation for markdown (reduces tokens by ~80%)\n- Fetches the URL content and converts HTML to markdown (links preserved)\n- Processes the content with the prompt using an AI model\n- Returns the model\'s response about the content, prefixed with fetch metadata (HTTP status, content type, size)\n- Use this tool when you need to retrieve and analyze web content\n\nUsage notes:\n  - IMPORTANT: This tool cannot access authenticated or private URLs (e.g. Google Docs, Confluence, Jira, private GitHub). If an MCP-provided web fetch tool is available, prefer using that tool instead of this one, as it may have fewer restrictions. All MCP-provided tools start with "mcp__".\n  - The URL must be a fully-formed valid URL\n  - Plain-http URLs to public hosts are upgraded to https automatically; localhost/private hosts are fetched as-is\n  - When a URL redirects to a different host, the redirect is NOT followed; the tool returns the redirect URL so you can re-issue web_fetch with it\n  - Binary content (PDFs, images, archives) is saved to a local file; the result includes the file path — ' +
        (config.getShellExecutionSandbox?.()
          ? 'use read_file on it for images; for PDFs, use a PDF utility through the sandboxed shell (read_file refuses PDFs in this mode)'
          : 'use read_file on it (it reads PDFs and images natively)') +
        '\n  - Repeated fetches of the same URL within 15 minutes are served from a local cache\n  - The prompt should describe what information you want to extract from the page\n  - format parameter (optional): controls only the Accept header sent to the server. All content is normalized to plain text for LLM processing, regardless of format.\n  - "auto" (default): Prefers markdown via content negotiation, accepts HTML, text, or other content as fallback. Use when user does NOT specify a format.\n  - "markdown": Prefers text/markdown. Use when user explicitly asks for markdown content.\n  - "html": Prefers text/html. Content is still converted to markdown for LLM processing.\n  - "text": Prefers text/plain. Use when user explicitly asks for plain text.\n  - This tool does not modify any files (other than saving fetched binary content)\n  - Results may be summarized if the content is very large\n  - Supports both public and private/localhost URLs using direct fetch',
      Kind.Fetch,
      {
        properties: {
          url: {
            description: 'The URL to fetch content from',
            type: 'string',
          },
          prompt: {
            description: 'The prompt to run on the fetched content',
            type: 'string',
          },
          format: {
            description:
              'Preferred content format (Accept header only): auto (default, prefers markdown), markdown, html, or text. All content is normalized to plain text.',
            type: 'string',
            enum: ['auto', 'markdown', 'html', 'text'],
          },
        },
        required: ['url', 'prompt'],
        type: 'object',
      },
      true, // isOutputMarkdown
      false, // canUpdateOutput
      true, // shouldDefer — web fetching is infrequent
      false, // alwaysLoad
      'web fetch url http download content',
    );
  }

  protected override validateToolParamValues(
    params: WebFetchToolParams,
  ): string | null {
    if (!params.url || params.url.trim() === '') {
      return "The 'url' parameter cannot be empty.";
    }
    // Regex rejects non-http(s) schemes and malformed authority that new URL() normalizes away.
    if (!/^https?:\/\//i.test(params.url)) {
      return "The 'url' must be a valid URL starting with http:// or https://.";
    }
    try {
      const parsedUrl = new URL(params.url);
      if (parsedUrl.username || parsedUrl.password) {
        return "The 'url' must not include credentials.";
      }
      if (this.mode === 'managed' && parsedUrl.protocol !== 'https:')
        return 'Managed web_fetch requires an HTTPS URL.';
    } catch {
      return "The 'url' is malformed and could not be parsed.";
    }
    if (!params.prompt || params.prompt.trim() === '') {
      return "The 'prompt' parameter cannot be empty.";
    }
    return null;
  }

  protected createInvocation(
    params: WebFetchToolParams,
  ): ToolInvocation<WebFetchToolParams, ToolResult> {
    // Normalize before the invocation exists: the scheduler feeds
    // invocation.params into evaluatePermissionFlow, so this is what makes
    // domain rules match the host actually contacted.
    return new WebFetchToolInvocation(
      this.config,
      {
        ...params,
        url: rewriteGitHubBlobUrl(params.url),
      },
      this.mode,
    );
  }

  override toAutoClassifierInput(
    params: WebFetchToolParams,
  ): Record<string, unknown> {
    // Do not forward the prompt — it may contain sensitive context.
    return { url: params.url };
  }
}
