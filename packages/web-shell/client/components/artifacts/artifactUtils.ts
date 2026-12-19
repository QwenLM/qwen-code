import type {
  DaemonSessionArtifact,
  DaemonWorkspaceFileBytes,
} from '@qwen-code/sdk/daemon';
import type { DaemonWorkspaceActions } from '@qwen-code/web-shell/daemon-react-sdk';
import {
  isArtifactContentReadBlocked,
  type WebShellArtifactsProvider,
  type WebShellSessionArtifact,
} from './session-artifact-contract.js';
import { escapeAttribute } from '../preview/web-preview.js';
import {
  AUDIO_EXTENSIONS,
  isAudioArtifact,
  normalizeArtifactMimeType,
  pathExtension,
  workspaceFileExtension,
} from './artifact-mime.js';

export { isAudioArtifact, normalizeArtifactMimeType, pathExtension };

export function artifactKindLabel(
  kind: string,
  workspacePath?: string,
): string {
  const ext = pathExtension(workspacePath);
  if (AUDIO_EXTENSIONS.has(ext)) return 'Audio';
  switch (ext) {
    case '.htm':
    case '.html':
      return 'HTML';
    case '.md':
    case '.markdown':
    case '.mdx':
      return 'Markdown';
    case '.pdf':
      return 'PDF';
    case '.avif':
    case '.bmp':
    case '.gif':
    case '.ico':
    case '.jpeg':
    case '.jpg':
    case '.png':
    case '.svg':
    case '.webp':
      return 'Image';
    case '.mov':
    case '.mp4':
    case '.webm':
      return 'Video';
    case '.doc':
    case '.docx':
    case '.docm':
    case '.dotx':
    case '.odt':
      return 'Word';
    case '.xls':
    case '.xlsx':
    case '.xlsm':
    case '.xlsb':
    case '.ods':
      return 'Excel';
    case '.ppt':
    case '.pptx':
    case '.pptm':
    case '.odp':
      return 'PowerPoint';
    case '.csv':
      return 'CSV';
    case '.tsv':
      return 'TSV';
    default:
      break;
  }
  switch (kind) {
    case 'html':
      return 'HTML';
    case 'pdf':
      return 'PDF';
    case 'notebook':
      return 'Notebook';
    case 'document':
      return 'Document';
    default:
      return kind || 'artifact';
  }
}

// Keep in sync with OFFICE_DOCUMENT_EXTENSIONS in
// packages/core/src/utils/workspace-artifact-directory.ts
const OFFICE_DOCUMENT_EXTENSIONS = new Set([
  '.doc',
  '.docx',
  '.docm',
  '.dotx',
  '.xls',
  '.xlsx',
  '.xlsm',
  '.xlsb',
  '.ppt',
  '.pptx',
  '.pptm',
  '.odt',
  '.ods',
  '.odp',
]);

// Previewable Office types are allowed before this shared fallback is checked.
const DOWNLOAD_ONLY_EXTENSIONS = new Set([
  ...OFFICE_DOCUMENT_EXTENSIONS,
  ...AUDIO_EXTENSIONS,
  '.mp4',
  '.mov',
  '.webm',
]);

export function isOfficeDocumentPath(workspacePath?: string): boolean {
  return OFFICE_DOCUMENT_EXTENSIONS.has(pathExtension(workspacePath));
}

export function isExcelFile(
  workspacePath?: string,
  mimeType?: string,
): boolean {
  const extension = workspaceFileExtension(workspacePath);
  return extension
    ? extension === '.xlsx'
    : normalizeArtifactMimeType(mimeType) ===
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
}

export const DOCX_MIME_TYPE =
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

export function isDocxFile(workspacePath?: string, mimeType?: string): boolean {
  const extension = workspaceFileExtension(workspacePath);
  return extension
    ? extension === '.docx'
    : normalizeArtifactMimeType(mimeType) === DOCX_MIME_TYPE;
}

export function isDelimitedTableFile(
  workspacePath?: string,
  mimeType?: string,
): boolean {
  const extension = workspaceFileExtension(workspacePath);
  if (extension) {
    return extension === '.csv' || extension === '.tsv';
  }
  const normalized = normalizeArtifactMimeType(mimeType);
  return (
    normalized === 'text/csv' || normalized === 'text/tab-separated-values'
  );
}

export function delimitedPreviewKind(
  workspacePath?: string,
  mimeType?: string,
): 'delimited' | 'source' {
  return isDelimitedTableFile(workspacePath, mimeType) ? 'delimited' : 'source';
}

export function isHtmlArtifact(artifact: DaemonSessionArtifact) {
  const path = artifact.workspacePath?.toLowerCase() ?? '';
  const mimeType = normalizeArtifactMimeType(artifact.mimeType);
  return (
    artifact.kind === 'html' ||
    path.endsWith('.html') ||
    path.endsWith('.htm') ||
    mimeType === 'text/html'
  );
}

export function isMarkdownArtifact(artifact: DaemonSessionArtifact) {
  const path = artifact.workspacePath?.toLowerCase() ?? '';
  const mimeType = normalizeArtifactMimeType(artifact.mimeType);
  return (
    path.endsWith('.md') ||
    path.endsWith('.markdown') ||
    mimeType === 'text/markdown'
  );
}

export function isPdfArtifact(artifact: {
  kind?: string;
  workspacePath?: string;
  mimeType?: string;
}): boolean {
  return (
    workspaceFileExtension(artifact.workspacePath) === '.pdf' ||
    normalizeArtifactMimeType(artifact.mimeType) === 'application/pdf' ||
    artifact.kind === 'pdf'
  );
}

export function isDownloadOnlyWorkspaceArtifact(artifact: {
  kind?: string;
  workspacePath?: string;
  mimeType?: string;
}): boolean {
  if (isExcelFile(artifact.workspacePath, artifact.mimeType)) return false;
  const extension = workspaceFileExtension(artifact.workspacePath);
  const mimeType = normalizeArtifactMimeType(artifact.mimeType);
  if (extension === '.svg' || mimeType === 'image/svg+xml') {
    return true;
  }
  if (isDocxFile(artifact.workspacePath, artifact.mimeType)) return false;
  if (isDelimitedTableFile(artifact.workspacePath, artifact.mimeType)) {
    return false;
  }
  if (DOWNLOAD_ONLY_EXTENSIONS.has(extension)) return true;
  if (
    isPdfArtifact(artifact) ||
    getArtifactImageMimeType(artifact) ||
    extension === '.md' ||
    extension === '.markdown' ||
    extension === '.html' ||
    extension === '.htm' ||
    mimeType === 'text/markdown' ||
    mimeType === 'text/html'
  ) {
    return false;
  }
  if (
    artifact.kind === 'image' ||
    artifact.kind === 'document' ||
    artifact.kind === 'video' ||
    artifact.kind === 'audio'
  ) {
    return true;
  }
  return false;
}

// Mirrors WORKSPACE_CONTENT_SHA256_METADATA_KEY in the core package, which the
// Web Shell client cannot import.
const WORKSPACE_CONTENT_SHA256_METADATA_KEY = 'qwen.workspace.sha256';

export function getArtifactFreshnessKey(
  artifact: Pick<DaemonSessionArtifact, 'status' | 'updatedAt' | 'metadata'>,
): string {
  const workspaceHash =
    artifact.metadata?.[WORKSPACE_CONTENT_SHA256_METADATA_KEY];
  const hash = typeof workspaceHash === 'string' ? workspaceHash : '';
  return `${artifact.status}:${artifact.updatedAt}:${hash}`;
}

export function getArtifactTypeLabel(artifact: DaemonSessionArtifact): string {
  const artifactType = artifact.metadata?.['artifactType'];
  return typeof artifactType === 'string' && artifactType
    ? artifactType
    : artifactKindLabel(
        artifact.kind,
        artifact.workspacePath ?? artifact.url ?? artifact.title,
      );
}

export function formatArtifactSize(sizeBytes: number | undefined): string {
  if (sizeBytes === undefined) return '';
  if (sizeBytes < 1024) return `${sizeBytes} B`;
  if (sizeBytes < 1024 * 1024) return `${(sizeBytes / 1024).toFixed(1)} KB`;
  return `${(sizeBytes / 1024 / 1024).toFixed(1)} MB`;
}

const IMAGE_MIME_TYPES: Readonly<Record<string, string>> = {
  avif: 'image/avif',
  bmp: 'image/bmp',
  gif: 'image/gif',
  ico: 'image/x-icon',
  jpeg: 'image/jpeg',
  jpg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
};

export const MAX_WORKSPACE_FILE_BLOB_BYTES = 100 * 1024 * 1024;
const WORKSPACE_FILE_BLOB_CHUNK_BYTES = 256 * 1024;

export function getArtifactImageMimeType(
  artifact: Pick<DaemonSessionArtifact, 'mimeType' | 'workspacePath'>,
): string | undefined {
  const mimeType = normalizeArtifactMimeType(artifact.mimeType);
  if (mimeType.startsWith('image/')) {
    if (mimeType === 'image/jpg') return 'image/jpeg';
    return Object.values(IMAGE_MIME_TYPES).includes(mimeType)
      ? mimeType
      : undefined;
  }
  return getImageMimeTypeFromPath(artifact.workspacePath ?? '');
}

export function getImageMimeTypeFromPath(path: string): string | undefined {
  const normalizedPath = path.toLowerCase();
  const extension = normalizedPath.includes('.')
    ? normalizedPath.split('.').pop()
    : undefined;
  return extension ? IMAGE_MIME_TYPES[extension] : undefined;
}

export function getReviewDownloadMimeType(value: string): string {
  return /\.html?$/i.test(value) ? 'text/html' : 'text/markdown';
}

interface WorkspaceFileBlobStat {
  sizeBytes: number;
  modifiedMs: number;
  type?: string;
}

export async function readWorkspaceFileAsBlob(
  readFileBytes: (
    filePath: string,
    opts?: { offset?: number; maxBytes?: number },
  ) => Promise<
    Pick<
      DaemonWorkspaceFileBytes,
      'contentBase64' | 'offset' | 'returnedBytes' | 'sizeBytes'
    >
  >,
  filePath: string,
  mimeType: string,
  options: {
    statFile: (filePath: string) => Promise<WorkspaceFileBlobStat>;
    initialStat?: WorkspaceFileBlobStat;
    isCancelled?: () => boolean;
    maxBytes?: number;
  },
): Promise<Blob> {
  const chunks: Array<Uint8Array<ArrayBuffer>> = [];
  const maxBytes = options.maxBytes ?? MAX_WORKSPACE_FILE_BLOB_BYTES;
  const initialStat = options.initialStat ?? (await options.statFile(filePath));
  if (options.isCancelled?.()) {
    throw new Error('File loading was cancelled.');
  }
  if (initialStat.type === 'directory') {
    throw new Error('Directories cannot be opened or downloaded as artifacts.');
  }
  if (initialStat.sizeBytes > maxBytes) {
    throw new Error('File is too large to preview or download.');
  }
  let offset = 0;
  while (true) {
    if (options.isCancelled?.()) {
      throw new Error('File loading was cancelled.');
    }
    const file = await readFileBytes(filePath, {
      offset,
      maxBytes: WORKSPACE_FILE_BLOB_CHUNK_BYTES,
    });
    if (options.isCancelled?.()) {
      throw new Error('File loading was cancelled.');
    }
    if (file.sizeBytes !== initialStat.sizeBytes) {
      throw new Error('File changed while loading. Please retry.');
    }
    if (file.returnedBytes <= 0 && offset < initialStat.sizeBytes) {
      throw new Error('File loading made no progress.');
    }
    const binary = atob(file.contentBase64);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index++) {
      bytes[index] = binary.charCodeAt(index);
    }
    chunks.push(bytes);
    offset = file.offset + file.returnedBytes;
    if (offset >= initialStat.sizeBytes) {
      const finalStat = await options.statFile(filePath);
      if (options.isCancelled?.()) {
        throw new Error('File loading was cancelled.');
      }
      if (
        finalStat.sizeBytes !== initialStat.sizeBytes ||
        finalStat.modifiedMs !== initialStat.modifiedMs
      ) {
        throw new Error('File changed while loading. Please retry.');
      }
      return new Blob(chunks, { type: mimeType });
    }
  }
}

export async function downloadWorkspaceFile(
  workspaceActions: Pick<DaemonWorkspaceActions, 'readFileBytes' | 'stat'>,
  workspacePath: string,
  mimeType = 'application/octet-stream',
  isCancelled?: () => boolean,
): Promise<void> {
  const blob = await readWorkspaceFileAsBlob(
    (filePath, opts) => workspaceActions.readFileBytes(filePath, opts),
    workspacePath,
    mimeType,
    {
      statFile: (filePath) => workspaceActions.stat(filePath),
      isCancelled,
    },
  );
  const url = URL.createObjectURL(blob);
  try {
    const link = document.createElement('a');
    link.href = url;
    link.download = workspaceFileName(workspacePath) ?? workspacePath;
    // Prevent embedding hosts from replacing the native download with navigation.
    link.addEventListener('click', (event) => event.stopPropagation());
    document.body.appendChild(link);
    link.click();
    link.remove();
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}

export function downloadBlobFile(blob: Blob, filename: string): void {
  if (typeof document === 'undefined' || typeof URL === 'undefined') return;
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.rel = 'noopener noreferrer';
  // Prevent embedding hosts from replacing the native download with navigation.
  link.addEventListener('click', (event) => event.stopPropagation());
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function getArtifactLocation(artifact: DaemonSessionArtifact): string {
  return artifact.workspacePath ?? artifact.url ?? artifact.managedId ?? '';
}

/**
 * Workspace files are shown by filename. Links and managed artifacts have no
 * file, so they keep the stored title.
 */
export function artifactDisplayName(
  artifact: Pick<DaemonSessionArtifact, 'title'> & {
    workspacePath?: string;
  },
): string {
  return (
    workspaceFileName(artifact.workspacePath) || artifact.title || 'Artifact'
  );
}

/** A backslash stays in the name, matching `path.posix.basename`. */
export function workspaceFileName(
  workspacePath: string | undefined,
): string | undefined {
  const filename = workspacePath?.split('/').at(-1);
  return filename || undefined;
}

export function normalizePath(value: string | undefined): string {
  const normalized = (value ?? '')
    .replaceAll('\\', '/')
    .replace(/^\.\//, '')
    .replace(/\/+$/, '');
  const isAbsolute = normalized.startsWith('/');
  const parts: string[] = [];
  for (const part of normalized.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (parts.length > 0 && parts.at(-1) !== '..') {
        parts.pop();
      } else if (!isAbsolute) {
        parts.push(part);
      }
      continue;
    }
    parts.push(part);
  }
  const path = parts.join('/');
  return isAbsolute ? `/${path}` : path;
}

export function stripWorkspacePath(
  path: string,
  workspaceCwd?: string,
): string {
  const normalizedPath = normalizePath(path);
  const normalizedCwd = normalizePath(workspaceCwd);
  if (!normalizedCwd) return normalizedPath;
  if (normalizedPath === normalizedCwd) {
    return normalizedPath.split('/').pop() ?? normalizedPath;
  }
  const prefix = `${normalizedCwd}/`;
  return normalizedPath.startsWith(prefix)
    ? normalizedPath.slice(prefix.length)
    : normalizedPath;
}

export function isSamePath(
  left: string | undefined,
  right: string | undefined,
  workspaceCwd?: string,
): boolean {
  const normalizedLeft = stripWorkspacePath(left ?? '', workspaceCwd);
  const normalizedRight = stripWorkspacePath(right ?? '', workspaceCwd);
  return Boolean(normalizedLeft) && normalizedLeft === normalizedRight;
}

export interface FileWorkspaceEntry {
  cwd: string;
  trusted?: boolean;
  ssh?: { host: string; port?: number; directory: string };
}

type AbsolutePathFlavour = 'posix' | 'win32-drive' | 'win32-unc';

interface NormalizedAbsolutePath {
  flavour: AbsolutePathFlavour;
  key: string;
}

function resolveAbsoluteSegments(segments: readonly string[]): string[] {
  const parts: string[] = [];
  for (const part of segments) {
    if (!part || part === '.') continue;
    if (part === '..') {
      parts.pop();
      continue;
    }
    parts.push(part);
  }
  return parts;
}

// Detect path flavour from the raw string before normalization so UNC paths
// keep their \\host\share root and compare case-insensitively like drive paths,
// while POSIX paths remain case-sensitive and cannot cross-match Win32 paths.
function normalizeAbsolutePath(
  value: string | undefined,
): NormalizedAbsolutePath | undefined {
  if (!value) return undefined;
  if (value.startsWith('\\\\')) {
    const match = /^\\\\([^\\/]+)[\\/]+([^\\/]+)(?:[\\/]([\s\S]*))?$/.exec(
      value,
    );
    if (!match) return undefined;
    const [, host, share, rest = ''] = match;
    if (host === '.' || host === '..' || share === '.' || share === '..') {
      return undefined;
    }
    const parts = resolveAbsoluteSegments(rest.split(/[\\/]/));
    const suffix = parts.length > 0 ? `/${parts.join('/')}` : '';
    return {
      flavour: 'win32-unc',
      key: `//${host}/${share}${suffix}`.toLowerCase(),
    };
  }
  const driveMatch = /^([A-Za-z]):[\\/]([\s\S]*)$/.exec(value);
  if (driveMatch) {
    const [, drive, rest] = driveMatch;
    const parts = resolveAbsoluteSegments(rest.split(/[\\/]/));
    return {
      flavour: 'win32-drive',
      key: `${drive}:/${parts.join('/')}`.toLowerCase(),
    };
  }
  if (value.startsWith('/')) {
    const parts = resolveAbsoluteSegments(value.slice(1).split('/'));
    return {
      flavour: 'posix',
      key: `/${parts.join('/')}`,
    };
  }
  return undefined;
}

/**
 * Resolve which registered workspace owns a file path.
 *
 * Absolute paths name their workspace: the longest segment-aware cwd prefix
 * among the registered workspaces wins, so a link opened from another
 * session's message still lands in the workspace the file lives in instead of
 * being stat'd inside the currently active session's workspace. Relative
 * paths carry no workspace of their own and keep the caller's workspace.
 */
export function resolveWorkspaceCwdForPath(
  path: string,
  preferredCwd: string | undefined,
  workspaces: readonly FileWorkspaceEntry[] | undefined,
): string | undefined {
  const target = normalizeAbsolutePath(path);
  if (!target) return preferredCwd;
  const preferredEntry =
    preferredCwd !== undefined
      ? workspaces?.find((entry) => entry.cwd === preferredCwd)
      : undefined;
  // If the caller's cwd is absent from the advertised workspaces, its
  // namespace (local vs SSH host) is unknown; keep it rather than letting an
  // unrelated workspace claim the path.
  if (preferredCwd !== undefined && !preferredEntry) {
    return preferredCwd;
  }
  const preferredSsh = preferredEntry?.ssh;
  if (
    preferredCwd === undefined &&
    workspaces?.some((entry) => Boolean(entry.ssh))
  ) {
    return undefined;
  }
  let bestCwd: string | undefined;
  let bestLength = -1;
  for (const entry of workspaces ?? []) {
    if (entry.trusted === false) continue;
    if (preferredSsh) {
      if (
        !entry.ssh ||
        entry.ssh.host !== preferredSsh.host ||
        entry.ssh.port !== preferredSsh.port
      ) {
        continue;
      }
    } else if (entry.ssh) {
      continue;
    }
    const candidate = normalizeAbsolutePath(
      preferredSsh ? entry.ssh?.directory : entry.cwd,
    );
    if (!candidate || candidate.flavour !== target.flavour) continue;
    const prefix = candidate.key.endsWith('/')
      ? candidate.key
      : `${candidate.key}/`;
    if (
      (target.key === candidate.key || target.key.startsWith(prefix)) &&
      (candidate.key.length > bestLength ||
        (candidate.key.length === bestLength && entry === preferredEntry))
    ) {
      bestCwd = entry.cwd;
      bestLength = candidate.key.length;
    }
  }
  return bestCwd ?? preferredCwd;
}

const ARTIFACT_PREVIEW_CSP =
  "default-src 'none'; base-uri 'none'; form-action 'none'; script-src 'unsafe-inline' data:; style-src 'unsafe-inline' data:; img-src data: blob:; font-src data:; media-src data:;";

export function artifactPreviewDocument(html: string, title: string): string {
  return wrapArtifactPreview(prepareArtifactPreview(html), title);
}

export function wrapArtifactPreview(preview: string, title: string): string {
  // A frame's own CSP cannot block its self-navigation. Keep a trusted parent
  // policy around the opaque content frame, including when the shell allows live URLs.
  return `<!doctype html><html><head>
<meta http-equiv="Content-Security-Policy" content="${ARTIFACT_PREVIEW_CSP} frame-src 'none';">
<style>html,body,iframe{width:100%;height:100%;margin:0;border:0;display:block;overflow:hidden}</style>
</head><body><iframe title="${escapeAttribute(title)}" sandbox="allow-scripts" referrerpolicy="no-referrer" srcdoc="${escapeAttribute(preview)}"></iframe></body></html>`;
}

// The panel's source/rendered toggle unmounts the preview component on every
// switch, and UI language changes update only the outer iframe title. Key the
// single-slot cache on the raw HTML content and keep only the inner preview
// body there, so neither a remount nor a language switch re-runs the DOM
// parse, base64 encode, or megabyte-scale renderer asset fetches.
let lastBuiltPreviewBody: { content: string; preview: string } | undefined;

export async function loadArtifactPreviewBody(
  html: string,
  signal: AbortSignal,
): Promise<string> {
  if (lastBuiltPreviewBody?.content === html) {
    return lastBuiltPreviewBody.preview;
  }
  const preview = await buildArtifactPreviewBody(html, signal);
  lastBuiltPreviewBody = { content: html, preview };
  return preview;
}

export async function loadArtifactPreviewDocument(
  html: string,
  title: string,
  signal: AbortSignal,
): Promise<string> {
  const preview = await loadArtifactPreviewBody(html, signal);
  return wrapArtifactPreview(preview, title);
}

async function buildArtifactPreviewBody(
  html: string,
  signal: AbortSignal,
): Promise<string> {
  if (typeof DOMParser === 'undefined') return prepareArtifactPreview(html);
  const doc = new DOMParser().parseFromString(html, 'text/html');
  if (
    !doc.querySelector('script#transcript-document[type="application/json"]')
  ) {
    return prepareArtifactPreview(doc);
  }
  // A rejected arm must stop the sibling: Promise.all settles immediately
  // but would otherwise let the other megabyte-sized asset download and
  // base64 encode run to completion for a document already discarded. The
  // caller's own abort still applies through the forwarded listener.
  const linked = new AbortController();
  const forwardAbort = () => linked.abort();
  signal.addEventListener('abort', forwardAbort, { once: true });
  if (signal.aborted) linked.abort();
  try {
    await Promise.all(
      [
        ['script#transcript-renderer', 'src', 'js', 'text/javascript'],
        [
          'link#transcript-stylesheet[rel="stylesheet"]',
          'href',
          'css',
          'text/css',
        ],
      ].map(async ([selector, attribute, extension, mimeType]) => {
        const asset = doc.querySelector(selector);
        const url = asset?.getAttribute(attribute) ?? '';
        const integrity = asset?.getAttribute('integrity') ?? '';
        if (!asset) return;
        if (!/^sha384-[A-Za-z0-9+/]{64}$/.test(integrity)) {
          throw new Error(
            'Unsupported export preview resource; use an export matching the current Web Shell version.',
          );
        }
        const hashHex = Array.from(
          atob(integrity.slice('sha384-'.length)),
          (char) => char.charCodeAt(0).toString(16).padStart(2, '0'),
        )
          .join('')
          .slice(0, 32);
        const expectedOssUrl = `https://qwen-code-assets.oss-cn-hangzhou.aliyuncs.com/export-renderer/sha384-${hashHex}/export-transcript-document.${extension}`;
        const expectedLegacyUrl = `https://unpkg.com/@qwen-code/qwen-code@${__WEB_SHELL_VERSION__}/export-transcript-document.${extension}`;
        if (url !== expectedOssUrl && url !== expectedLegacyUrl) {
          throw new Error(
            'Unsupported export preview resource; use an export matching the current Web Shell version.',
          );
        }
        // Fetch outside the untrusted document: URL-based CSP would also allow
        // its own scripts to send arbitrary query strings to the CDN.
        const response = await fetch(url, {
          integrity,
          signal: linked.signal,
          credentials: 'omit',
          referrerPolicy: 'no-referrer',
          redirect: 'error',
        });
        if (!response.ok)
          throw new Error(
            `Could not load export renderer (${response.status}).`,
          );
        const blob = new Blob([await response.arrayBuffer()], {
          type: mimeType,
        });
        const dataUrl = await new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(reader.result as string);
          reader.onerror = () => reject(reader.error);
          reader.readAsDataURL(blob);
        });
        asset.setAttribute(attribute, dataUrl);
        asset.removeAttribute('integrity');
        asset.removeAttribute('crossorigin');
      }),
    );
  } finally {
    signal.removeEventListener('abort', forwardAbort);
    linked.abort();
  }
  return prepareArtifactPreview(doc);
}

function prepareArtifactPreview(html: string | Document): string {
  if (typeof html === 'string' && typeof DOMParser === 'undefined') {
    return `<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="${ARTIFACT_PREVIEW_CSP}"></head><body>${stripUnsafePreviewMarkup(html)}</body></html>`;
  }
  const doc =
    typeof html === 'string'
      ? new DOMParser().parseFromString(html, 'text/html')
      : html;
  doc
    .querySelectorAll(
      'noscript, meta[http-equiv="refresh" i], meta[http-equiv="Content-Security-Policy" i]',
    )
    .forEach((element) => element.remove());
  const meta = doc.createElement('meta');
  meta.httpEquiv = 'Content-Security-Policy';
  meta.content = ARTIFACT_PREVIEW_CSP;
  doc.head.prepend(meta);
  return `<!doctype html>${doc.documentElement.outerHTML}`;
}

function stripUnsafePreviewMarkup(html: string) {
  return html
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, '')
    .replace(/<meta\b(?=[^>]*\bhttp-equiv\s*=\s*["']?refresh["']?)[^>]*>/gi, '')
    .replace(
      /<meta\b(?=[^>]*\bhttp-equiv\s*=\s*["']?Content-Security-Policy["']?)[^>]*>/gi,
      '',
    );
}

export function isWebPreviewSnapshotArtifact(
  artifact: Pick<DaemonSessionArtifact, 'metadata'>,
): boolean {
  return artifact.metadata?.['artifactType'] === 'web_preview_snapshot';
}

export function isCodeReviewArtifact(
  artifact: Pick<DaemonSessionArtifact, 'metadata'>,
): boolean {
  return artifact.metadata?.['artifactType'] === 'code_review';
}

export function isAutomationSnapshotArtifact(
  artifact: Pick<DaemonSessionArtifact, 'metadata'>,
): boolean {
  return artifact.metadata?.['artifactType'] === 'automation_snapshot';
}

export function canPreviewWorkspaceArtifact(
  artifact: Pick<DaemonSessionArtifact, 'storage' | 'workspacePath'>,
): boolean {
  return artifact.storage === 'workspace' && Boolean(artifact.workspacePath);
}

export type WorkspaceArtifactDispatchAction =
  | { kind: 'workspace_preview' }
  | { kind: 'live_web_preview_snapshot' }
  | { kind: 'jump_web_preview_snapshot' }
  | { kind: 'metadata_detail' };

/**
 * Shared dispatch classification for session and workspace artifact views.
 * Saved web-preview snapshots (`metadata.artifactType === 'web_preview_snapshot'`,
 * stored with `storage: 'published'`) require a live attached session for the
 * snapshot content route; cold/archived sessions must jump to the session
 * first. Metadata-only `storage: 'managed'` artifacts render straight from the
 * envelope descriptor without loading a session or hitting the content route.
 */
export function classifyWorkspaceArtifactDispatch(
  artifact: DaemonSessionArtifact,
  isSessionLive: boolean,
): WorkspaceArtifactDispatchAction {
  if (isWebPreviewSnapshotArtifact(artifact)) {
    return isSessionLive
      ? { kind: 'live_web_preview_snapshot' }
      : { kind: 'jump_web_preview_snapshot' };
  }
  if (canPreviewWorkspaceArtifact(artifact) || isCodeReviewArtifact(artifact)) {
    return { kind: 'workspace_preview' };
  }
  return { kind: 'metadata_detail' };
}

export interface DaemonHttpErrorInfo {
  status?: number;
  code?: string;
  message: string;
}

function isDaemonHttpErrorLike(
  error: unknown,
): error is Error & { status: number; body: unknown } {
  return (
    error instanceof Error &&
    error.name === 'DaemonHttpError' &&
    typeof (error as { status?: unknown }).status === 'number'
  );
}

export function readDaemonHttpErrorInfo(error: unknown): DaemonHttpErrorInfo {
  if (isDaemonHttpErrorLike(error)) {
    const body =
      typeof error.body === 'object' &&
      error.body !== null &&
      !Array.isArray(error.body)
        ? (error.body as Record<string, unknown>)
        : undefined;
    const code =
      typeof body?.['code'] === 'string'
        ? body['code']
        : typeof body?.['error'] === 'string'
          ? body['error']
          : undefined;
    const message =
      typeof body?.['message'] === 'string' && body['message'].length > 0
        ? body['message']
        : typeof body?.['error'] === 'string' && body['error'].length > 0
          ? body['error']
          : error.message;
    return {
      status: error.status,
      ...(code ? { code } : {}),
      message,
    };
  }
  return {
    message: error instanceof Error ? error.message : String(error),
  };
}

export function isSessionNotFoundArtifactError(error: unknown): boolean {
  if (!isDaemonHttpErrorLike(error) || error.status !== 404) {
    return false;
  }
  const body =
    typeof error.body === 'object' &&
    error.body !== null &&
    !Array.isArray(error.body)
      ? (error.body as Record<string, unknown>)
      : undefined;
  if (body?.['code'] !== 'session_not_found') return false;
  const toolCallId = body['toolCallId'];
  return toolCallId === undefined || toolCallId === null;
}

export function isArtifactSnapshotUnavailableError(error: unknown): boolean {
  const info = readDaemonHttpErrorInfo(error);
  return info.status === 404 && info.code === 'artifact_snapshot_unavailable';
}

export interface PendingArtifactJumpOpenRequest {
  readonly sessionId: string;
  readonly artifactId: string;
}

/**
 * Decides whether a session-keyed post-jump artifact open request should wait,
 * open now, or be canceled because the user switched to another session
 * mid-load. Opening before the target session's right-panel restore commits
 * would have its tab wiped by the restore effect's reset.
 */
export function resolvePendingArtifactJumpOpen(
  pending: PendingArtifactJumpOpenRequest | undefined,
  state: {
    currentSessionId: string | undefined;
    switchingSessionId: string | null | undefined;
    panelStateKey: string | undefined;
    restoredSessionKey: string | undefined;
    panelRestoring: boolean;
    loadingTranscript: boolean | undefined;
    artifactsLoading: boolean;
    connected: boolean;
  },
): 'none' | 'wait' | 'open' | 'cancel' {
  if (!pending) return 'none';
  if (
    state.switchingSessionId !== undefined &&
    state.switchingSessionId !== null &&
    state.switchingSessionId !== pending.sessionId
  ) {
    return 'cancel';
  }
  if (state.currentSessionId !== pending.sessionId) {
    return state.switchingSessionId === pending.sessionId ? 'wait' : 'cancel';
  }
  if (
    !state.connected ||
    state.loadingTranscript ||
    state.artifactsLoading ||
    state.panelRestoring ||
    !state.panelStateKey ||
    state.restoredSessionKey !== state.panelStateKey
  ) {
    return 'wait';
  }
  return 'open';
}

export interface ArtifactLibrarySessionJumpDeps {
  sessionId: string;
  archiveState: 'active' | 'archived';
  artifactId?: string;
  targetCwd: string | undefined;
  primaryCwd: string | undefined;
  showChat: () => void;
  unarchivePrimarySession: (sessionId: string) => Promise<unknown>;
  unarchiveWorkspaceSessions: (
    workspaceCwd: string,
    sessionIds: string[],
  ) => Promise<{
    unarchived: string[];
    alreadyActive: string[];
    notFound: string[];
    errors: Array<{ sessionId: string; error: string }>;
  }>;
  getPendingJumpArtifactOpen: () => PendingArtifactJumpOpenRequest | undefined;
  setPendingJumpArtifactOpen: (
    request: PendingArtifactJumpOpenRequest | undefined,
  ) => void;
  isCurrent: () => boolean;
  loadSidebarSession: (
    sessionId: string,
    workspaceCwd?: string,
  ) => Promise<void>;
  reportError: (error: unknown, fallbackMessage: string) => void;
}

/**
 * Orchestrates opening a session (and optionally arming a post-jump artifact
 * tab open) from the workspace artifact library. For archived sessions, the
 * pending artifact open is armed only AFTER unarchive resolves and immediately
 * before `loadSidebarSession`, so `resolvePendingArtifactJumpOpen` does not
 * cancel the request while the shell is still parked on the old session during
 * the awaited unarchive RPC. `isCurrent()` is checked after the awaited
 * unarchive so a navigation started meanwhile is never overridden.
 */
export async function runArtifactLibrarySessionJump(
  deps: ArtifactLibrarySessionJumpDeps,
): Promise<void> {
  const {
    sessionId,
    archiveState,
    artifactId,
    targetCwd,
    primaryCwd,
    showChat,
    unarchivePrimarySession,
    unarchiveWorkspaceSessions,
    getPendingJumpArtifactOpen,
    setPendingJumpArtifactOpen,
    isCurrent,
    loadSidebarSession,
    reportError,
  } = deps;
  showChat();
  try {
    if (archiveState === 'archived') {
      if (targetCwd && primaryCwd && targetCwd !== primaryCwd) {
        const result = await unarchiveWorkspaceSessions(targetCwd, [sessionId]);
        if (result.errors.length > 0) {
          throw new Error(result.errors[0]!.error);
        }
        if (result.notFound.includes(sessionId)) {
          throw new Error(`${sessionId}: not found in its workspace catalog`);
        }
      } else {
        await unarchivePrimarySession(sessionId);
      }
      if (!isCurrent()) return;
    }
    if (artifactId) {
      setPendingJumpArtifactOpen({ sessionId, artifactId });
    }
    await loadSidebarSession(sessionId, targetCwd);
  } catch (error) {
    if (!isCurrent()) return;
    const current = getPendingJumpArtifactOpen();
    if (
      current?.sessionId === sessionId &&
      current?.artifactId === artifactId
    ) {
      setPendingJumpArtifactOpen(undefined);
    }
    reportError(error, 'Failed to open session');
  }
}

export function fileExtensionLabel(value: string): string {
  const name = normalizePath(value).split('/').filter(Boolean).at(-1) ?? value;
  const extension = name.includes('.')
    ? name.split('.').pop()?.toLowerCase()
    : '';
  if (!extension) return 'FILE';
  const labels: Record<string, string> = {
    css: 'CSS',
    html: 'HTML',
    js: 'JS',
    json: 'JSON',
    jsx: 'JSX',
    md: 'MD',
    ts: 'TS',
    tsx: 'TSX',
  };
  return labels[extension] ?? extension.slice(0, 3).toUpperCase();
}

export function createProviderArtifactDownloader(
  provider: WebShellArtifactsProvider | undefined,
  fallbackSessionId?: string,
):
  | ((artifact: WebShellSessionArtifact, signal?: AbortSignal) => Promise<void>)
  | undefined {
  const readContent = provider?.readArtifactContent;
  if (!provider || !readContent) return undefined;
  return async (artifact: WebShellSessionArtifact, signal?: AbortSignal) => {
    if (isArtifactContentReadBlocked(artifact)) return;
    // Keep the receiver: a host may implement the provider as a class whose
    // `readArtifactContent` reads `this`, which a detached method loses.
    const blob = await readContent.call(provider, artifact, {
      sessionId: artifact.sessionId ?? fallbackSessionId,
      signal,
    });
    if (signal?.aborted) return;
    downloadBlobFile(blob, artifactDisplayName(artifact));
  };
}

// The docked fullscreen surface contains Tab itself instead of going through
// Radix FocusScope: FocusScope registers every mounted scope in a
// module-global stack and pauses the current head even with trapped={false},
// so a docked panel mounting under an open DialogShell would pause the
// modal's trap. The surface covers the viewport, so the keyboard is the only
// escape route; wrap it at the tabbable edges like FocusScope's loop does.
export function getArtifactPanelTabStops(
  container: HTMLElement | ShadowRoot,
): HTMLElement[] {
  const candidates: HTMLElement[] = [];
  const walker = document.createTreeWalker(container, NodeFilter.SHOW_ELEMENT, {
    acceptNode(node) {
      const element = node as HTMLElement;
      if (element.hidden) return NodeFilter.FILTER_SKIP;
      if (element instanceof HTMLInputElement && element.type === 'hidden') {
        return NodeFilter.FILTER_SKIP;
      }
      if (
        (element instanceof HTMLButtonElement ||
          element instanceof HTMLInputElement ||
          element instanceof HTMLSelectElement ||
          element instanceof HTMLTextAreaElement) &&
        element.disabled
      ) {
        return NodeFilter.FILTER_SKIP;
      }
      return element.tabIndex >= 0 || element.shadowRoot
        ? NodeFilter.FILTER_ACCEPT
        : NodeFilter.FILTER_SKIP;
    },
  });
  while (walker.nextNode()) {
    const element = walker.currentNode as HTMLElement;
    if (element.tabIndex >= 0) candidates.push(element);
    if (element.shadowRoot) {
      candidates.push(...getArtifactPanelTabStops(element.shadowRoot));
    }
  }
  return candidates.filter((element) =>
    typeof element.checkVisibility === 'function'
      ? element.checkVisibility({ checkVisibilityCSS: true })
      : true,
  );
}
