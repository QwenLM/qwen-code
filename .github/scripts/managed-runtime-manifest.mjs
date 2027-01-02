/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';

export const MANIFEST_RELATIVE_PATH =
  'packages/serve/src/managed-runtime-manifest.json';
export const RUNTIME_TREE_PATHS = [
  'packages/managed-agent-server',
  'packages/sdk-java/qwencode',
];
export const DEFAULT_MAX_REUSE_CANDIDATES = 5;

const EXACT_SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*)?$/;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/;
const REPO_SLUG_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const MAX_CHECKSUM_BYTES = 1024;
export const MAX_INSTALLABLE_JAR_BYTES = 256 * 1024 * 1024;
const MAX_WAIT_SECONDS = 600;
const INITIAL_RETRY_DELAY_MS = 2_000;
const MAX_RETRY_DELAY_MS = 15_000;
const BUNDLE_SKIP_DIRS = new Set(['web-shell', 'bundled', 'vendor', 'locales']);

export function isExactSemver(version) {
  if (
    typeof version !== 'string' ||
    version.length === 0 ||
    version.length > 128 ||
    !EXACT_SEMVER_RE.test(version)
  ) {
    return false;
  }
  const dashIndex = version.indexOf('-');
  const core = dashIndex === -1 ? version : version.slice(0, dashIndex);
  for (const part of core.split('.')) {
    if (Number(part) > Number.MAX_SAFE_INTEGER) return false;
  }
  return true;
}

export function isSha256Hex(value) {
  return typeof value === 'string' && SHA256_HEX_RE.test(value);
}

export function sha256Text(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

export function runtimeAssetName(version) {
  return `qwen-managed-agent-server-${version}.jar`;
}

const PIN_MARKER_OPEN_RE = /<!--\s*qwen-managed-runtime-pin(?::|\s)/g;
const PIN_MARKER_STRICT_RE =
  /<!--\s*qwen-managed-runtime-pin:\s*version=([^\s]+)\s+input-key=([0-9a-f]{64})\s+jar-sha256=([0-9a-f]{64})\s*-->/g;

export function buildRuntimePinMarker({ version, inputKey, jarSha256 }) {
  if (!isExactSemver(version)) {
    throw new Error(`Invalid runtime pin marker version '${version}'.`);
  }
  if (!isSha256Hex(inputKey)) {
    throw new Error(`Invalid runtime pin marker input key '${inputKey}'.`);
  }
  if (!isSha256Hex(jarSha256)) {
    throw new Error(`Invalid runtime pin marker jar SHA-256 '${jarSha256}'.`);
  }
  return `<!-- qwen-managed-runtime-pin: version=${version} input-key=${inputKey} jar-sha256=${jarSha256} -->`;
}

export function inspectRuntimePinMarker(body) {
  if (typeof body !== 'string') {
    return { status: 'absent' };
  }
  const openMatches = [...body.matchAll(PIN_MARKER_OPEN_RE)];
  if (openMatches.length === 0) {
    return { status: 'absent' };
  }
  if (openMatches.length > 1) {
    return { status: 'invalid', reason: 'duplicate' };
  }
  const strictMatches = [...body.matchAll(PIN_MARKER_STRICT_RE)];
  if (strictMatches.length !== 1) {
    return { status: 'invalid', reason: 'malformed' };
  }
  const [, version, inputKey, jarSha256] = strictMatches[0];
  if (!isExactSemver(version)) {
    return { status: 'invalid', reason: 'malformed' };
  }
  return {
    status: 'valid',
    marker: { version, inputKey, jarSha256 },
  };
}

export function parseRuntimePinMarker(body, expectedVersion) {
  if (!isExactSemver(expectedVersion)) {
    return null;
  }
  const inspected = inspectRuntimePinMarker(body);
  if (inspected.status !== 'valid') return null;
  if (inspected.marker.version !== expectedVersion) return null;
  return inspected.marker;
}

export function assertUnpinnedRuntimeManifest({ manifestPath }) {
  if (!existsSync(manifestPath)) {
    return { checked: false, reason: 'manifest-absent' };
  }
  const manifest = parseManifestObject(
    readFileSync(manifestPath, 'utf8'),
    manifestPath,
  );
  if (manifest.runtimeVersion !== null || manifest.serverSha256 !== null) {
    throw new Error(
      `${manifestPath} is already manually pinned to runtimeVersion=${manifest.runtimeVersion} serverSha256=${manifest.serverSha256}; automatic release pinning refuses to override a manual pin. Revert the manual pin before running a release.`,
    );
  }
  return { checked: true, protocolVersion: manifest.protocolVersion };
}

export function parseChecksumFile(content, expectedFileName) {
  if (typeof content !== 'string') {
    throw new Error('Checksum file content must be a string.');
  }
  const trimmed = content.replace(/\r?\n$/, '');
  if (trimmed.includes('\n') || trimmed.includes('\r')) {
    throw new Error('Checksum file must contain a single line.');
  }
  const match = /^([a-f0-9]{64}) {2}(.+)$/.exec(trimmed);
  if (!match) {
    throw new Error('Checksum file format is invalid.');
  }
  const [, digest, fileName] = match;
  if (fileName !== expectedFileName) {
    throw new Error(
      `Checksum file targets '${fileName}', expected '${expectedFileName}'.`,
    );
  }
  return digest;
}

export function isCandidateVersionAllowedForChannel(
  candidateVersion,
  candidatePrerelease,
  npmTag,
) {
  if (!isExactSemver(candidateVersion)) return false;
  const dashIndex = candidateVersion.indexOf('-');
  const prereleasePart =
    dashIndex === -1 ? '' : candidateVersion.slice(dashIndex + 1);
  const isStable = !candidatePrerelease && dashIndex === -1;
  const isPreview =
    prereleasePart === 'preview' || prereleasePart.startsWith('preview.');
  const isNightly =
    prereleasePart === 'nightly' || prereleasePart.startsWith('nightly.');
  if (npmTag === 'latest') {
    return isStable;
  }
  if (npmTag === 'preview') {
    return isStable || isPreview;
  }
  if (npmTag === 'nightly') {
    return isStable || isPreview || isNightly;
  }
  return false;
}

export function extractBuildManagedRuntimeRecipe(scriptSource) {
  const marker = '  build-managed-runtime)';
  const start = scriptSource.indexOf(marker);
  if (start === -1) return null;
  const rest = scriptSource.slice(start);
  const end = rest.indexOf('\n    ;;');
  if (end === -1) return null;
  return rest.slice(0, end + '\n    ;;'.length);
}

export function parseManifestObject(raw, label) {
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(
      `Invalid JSON in ${label}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${label} must be a JSON object.`);
  }
  if (parsed.schemaVersion !== 1) {
    throw new Error(`${label} must declare schemaVersion: 1.`);
  }
  if (
    typeof parsed.protocolVersion !== 'number' ||
    !Number.isInteger(parsed.protocolVersion) ||
    parsed.protocolVersion < 1
  ) {
    throw new Error(
      `${label} must declare a positive integer protocolVersion.`,
    );
  }
  if (parsed.runtimeVersion !== null && !isExactSemver(parsed.runtimeVersion)) {
    throw new Error(`${label} has an invalid runtimeVersion.`);
  }
  if (parsed.serverSha256 !== null && !isSha256Hex(parsed.serverSha256)) {
    throw new Error(`${label} has an invalid serverSha256.`);
  }
  if (parsed.serverSha256 !== null && parsed.runtimeVersion === null) {
    throw new Error(`${label} cannot pin serverSha256 without runtimeVersion.`);
  }
  return {
    schemaVersion: 1,
    protocolVersion: parsed.protocolVersion,
    runtimeVersion: parsed.runtimeVersion,
    serverSha256: parsed.serverSha256,
  };
}

function runGit(root, args, { allowFailure = false } = {}) {
  try {
    return execFileSync('git', args, {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (error) {
    if (allowFailure) return null;
    const stderr =
      error && typeof error === 'object' && 'stderr' in error
        ? String(error.stderr ?? '').trim()
        : '';
    throw new Error(
      `git ${args.join(' ')} failed${stderr ? `: ${stderr}` : ''}`,
    );
  }
}

export function computeManagedRuntimeInputKey({
  root,
  ref,
  workflowRoot = null,
  requireUnpinned = false,
}) {
  const hasPom =
    runGit(
      root,
      ['cat-file', '-e', `${ref}:packages/managed-agent-server/pom.xml`],
      {
        allowFailure: true,
      },
    ) !== null;
  if (!hasPom) {
    return { eligible: false, reason: 'no-pom' };
  }

  const manifestRaw = runGit(
    root,
    ['show', `${ref}:${MANIFEST_RELATIVE_PATH}`],
    { allowFailure: true },
  );
  if (manifestRaw === null) {
    return { eligible: false, reason: 'no-manifest' };
  }
  const manifest = parseManifestObject(
    manifestRaw,
    `${ref}:${MANIFEST_RELATIVE_PATH}`,
  );
  if (
    requireUnpinned &&
    (manifest.runtimeVersion !== null || manifest.serverSha256 !== null)
  ) {
    return { eligible: false, reason: 'manifest-already-pinned' };
  }

  const treeLines = runGit(root, ['ls-tree', ref, '--', ...RUNTIME_TREE_PATHS])
    .trim()
    .split('\n')
    .filter(Boolean);
  const treeOids = new Map();
  for (const line of treeLines) {
    const match = /^040000 tree ([0-9a-f]{40})\t(.+)$/.exec(line);
    if (match) {
      treeOids.set(match[2], match[1]);
    }
  }
  for (const requiredPath of RUNTIME_TREE_PATHS) {
    if (!treeOids.has(requiredPath)) {
      return { eligible: false, reason: `missing-tree:${requiredPath}` };
    }
  }

  let runReleaseStepRaw;
  let stagingScriptRaw;
  if (workflowRoot) {
    const stepPath = path.join(
      workflowRoot,
      '.github/scripts/run-release-step.sh',
    );
    const stagingPath = path.join(
      workflowRoot,
      'scripts/managed-runtime-release.js',
    );
    if (!existsSync(stepPath) || !existsSync(stagingPath)) {
      return { eligible: false, reason: 'missing-workflow-scripts' };
    }
    runReleaseStepRaw = readFileSync(stepPath, 'utf8');
    stagingScriptRaw = readFileSync(stagingPath, 'utf8');
  } else {
    runReleaseStepRaw = runGit(
      root,
      ['show', `${ref}:.github/scripts/run-release-step.sh`],
      { allowFailure: true },
    );
    stagingScriptRaw = runGit(
      root,
      ['show', `${ref}:scripts/managed-runtime-release.js`],
      { allowFailure: true },
    );
    if (runReleaseStepRaw === null || stagingScriptRaw === null) {
      return { eligible: false, reason: 'missing-candidate-build-scripts' };
    }
  }

  const buildRecipe = extractBuildManagedRuntimeRecipe(runReleaseStepRaw);
  if (!buildRecipe) {
    return { eligible: false, reason: 'missing-build-recipe' };
  }

  const payload = [
    ...RUNTIME_TREE_PATHS.map((p) => [p, treeOids.get(p)]),
    ['protocolVersion', manifest.protocolVersion],
    ['buildRecipeSha256', sha256Text(buildRecipe)],
    ['stagingScriptSha256', sha256Text(stagingScriptRaw)],
  ];
  return {
    eligible: true,
    key: sha256Text(JSON.stringify(payload)),
    protocolVersion: manifest.protocolVersion,
  };
}

function assertPublicHttpsUrl(url) {
  const parsed = new URL(url);
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
    throw new Error(`Expected public HTTPS URL without credentials: ${url}`);
  }
}

async function safeFetch(url, init, fetchImpl) {
  try {
    return await fetchImpl(url, init);
  } catch (error) {
    const wrapped = new Error(
      `Network error fetching ${url}: ${error instanceof Error ? error.message : String(error)}`,
    );
    wrapped.retryable = true;
    throw wrapped;
  }
}

async function fetchPublicChecksum(url, expectedFileName, fetchImpl) {
  assertPublicHttpsUrl(url);
  const response = await safeFetch(
    url,
    { signal: AbortSignal.timeout(60_000) },
    fetchImpl,
  );
  if (response.status === 404) {
    await response.body?.cancel();
    const err = new Error(`Checksum file not found (HTTP 404) at ${url}`);
    err.retryable = true;
    throw err;
  }
  if (!response.ok) {
    await response.body?.cancel();
    const err = new Error(
      `Checksum request failed (HTTP ${response.status}) at ${url}`,
    );
    err.retryable = response.status >= 500 || response.status === 429;
    throw err;
  }
  let buf;
  try {
    buf = Buffer.from(await response.arrayBuffer());
  } catch (error) {
    const wrapped = new Error(
      `Network error reading checksum body from ${url}: ${error instanceof Error ? error.message : String(error)}`,
    );
    wrapped.retryable = true;
    throw wrapped;
  }
  if (buf.length === 0 || buf.length > MAX_CHECKSUM_BYTES) {
    throw new Error(`Checksum file at ${url} has invalid size ${buf.length}.`);
  }
  return parseChecksumFile(buf.toString('utf8'), expectedFileName);
}

async function verifyPublicJarHead(url, expectedSize, fetchImpl) {
  assertPublicHttpsUrl(url);
  const response = await safeFetch(
    url,
    {
      method: 'HEAD',
      signal: AbortSignal.timeout(60_000),
    },
    fetchImpl,
  );
  await response.body?.cancel();
  if (response.status === 404) {
    const err = new Error(`JAR not found (HTTP 404) at ${url}`);
    err.retryable = true;
    throw err;
  }
  if (!response.ok) {
    const err = new Error(
      `JAR HEAD request failed (HTTP ${response.status}) at ${url}`,
    );
    err.retryable = response.status >= 500 || response.status === 429;
    throw err;
  }
  const rawLength = response.headers.get('content-length');
  if (!rawLength || !/^[1-9]\d*$/.test(rawLength.trim())) {
    throw new Error(`Missing or invalid Content-Length at ${url}`);
  }
  const actualSize = Number(rawLength.trim());
  if (actualSize !== expectedSize) {
    throw new Error(
      `JAR Content-Length mismatch at ${url}: expected ${expectedSize}, got ${actualSize}.`,
    );
  }
}

async function verifyPublicJarStream(
  url,
  expectedSha256,
  expectedSize,
  fetchImpl,
) {
  assertPublicHttpsUrl(url);
  const response = await safeFetch(
    url,
    { signal: AbortSignal.timeout(300_000) },
    fetchImpl,
  );
  if (response.status === 404) {
    await response.body?.cancel();
    const err = new Error(`JAR not found (HTTP 404) at ${url}`);
    err.retryable = true;
    throw err;
  }
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    const err = new Error(
      `JAR download failed (HTTP ${response.status}) at ${url}`,
    );
    err.retryable = response.status >= 500 || response.status === 429;
    throw err;
  }
  const rawLength = response.headers.get('content-length');
  if (rawLength !== null) {
    const trimmedLength = rawLength.trim();
    if (
      !/^[1-9]\d*$/.test(trimmedLength) ||
      Number(trimmedLength) !== expectedSize
    ) {
      await response.body.cancel();
      throw new Error(
        `JAR Content-Length mismatch at ${url}: expected ${expectedSize}, got '${rawLength}'.`,
      );
    }
  }
  const digest = createHash('sha256');
  const headerChunks = [];
  let headerBytes = 0;
  let received = 0;
  const maxAllowed = Math.min(expectedSize, MAX_INSTALLABLE_JAR_BYTES);

  try {
    await pipeline(
      Readable.fromWeb(response.body),
      new Transform({
        transform(chunk, _encoding, callback) {
          received += chunk.length;
          if (received > maxAllowed) {
            const overflow = new Error(
              `JAR stream at ${url} exceeded expected size ${expectedSize}.`,
            );
            overflow.retryable = false;
            callback(overflow);
            return;
          }
          if (headerBytes < 4) {
            const need = Math.min(4 - headerBytes, chunk.length);
            headerChunks.push(chunk.subarray(0, need));
            headerBytes += need;
          }
          callback(null, chunk);
        },
      }),
      digest,
    );
  } catch (error) {
    if (error && typeof error === 'object' && error.retryable === false) {
      throw error;
    }
    const wrapped = new Error(
      `Network error streaming JAR from ${url}: ${error instanceof Error ? error.message : String(error)}`,
    );
    wrapped.retryable = true;
    throw wrapped;
  }

  if (received !== expectedSize) {
    throw new Error(
      `JAR size mismatch at ${url}: expected ${expectedSize}, got ${received}.`,
    );
  }
  const header = Buffer.concat(headerChunks);
  if (
    header.length < 4 ||
    header.subarray(0, 4).toString('hex') !== '504b0304'
  ) {
    throw new Error(`JAR at ${url} does not start with ZIP magic 504b0304.`);
  }
  const actualSha = digest.digest('hex');
  if (actualSha !== expectedSha256) {
    throw new Error(
      `JAR SHA-256 mismatch at ${url}: expected ${expectedSha256}, got ${actualSha}.`,
    );
  }
}

export async function verifyReusedRuntimeChannels({
  runtimeVersion,
  expectedSha256,
  expectedSize,
  repo,
  ossBucket = 'qwen-code-assets',
  verifyOss = true,
  githubServerUrl = 'https://github.com',
  streamJar = true,
  waitSeconds = 0,
  fetchImpl = fetch,
  sleepImpl = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  nowImpl = () => performance.now(),
  logger = console.error,
}) {
  if (!isExactSemver(runtimeVersion)) {
    throw new Error(`Invalid runtimeVersion '${runtimeVersion}'.`);
  }
  if (!isSha256Hex(expectedSha256)) {
    throw new Error(`Invalid expectedSha256 '${expectedSha256}'.`);
  }
  if (
    typeof expectedSize !== 'number' ||
    !Number.isSafeInteger(expectedSize) ||
    expectedSize <= 0
  ) {
    throw new Error(`Invalid expectedSize '${expectedSize}'.`);
  }
  if (expectedSize > MAX_INSTALLABLE_JAR_BYTES) {
    throw new Error(
      `Expected JAR size ${expectedSize} bytes exceeds the CLI download limit of ${MAX_INSTALLABLE_JAR_BYTES} bytes (256 MiB).`,
    );
  }
  if (typeof repo !== 'string' || !REPO_SLUG_RE.test(repo)) {
    throw new Error(`Invalid repo slug '${repo}'.`);
  }
  if (
    typeof waitSeconds !== 'number' ||
    !Number.isInteger(waitSeconds) ||
    waitSeconds < 0 ||
    waitSeconds > MAX_WAIT_SECONDS
  ) {
    throw new Error(
      `waitSeconds must be an integer between 0 and ${MAX_WAIT_SECONDS}.`,
    );
  }

  const tag = `v${runtimeVersion}`;
  const jarName = runtimeAssetName(runtimeVersion);
  const shaName = `${jarName}.sha256`;
  const ghBase = `${githubServerUrl.replace(/\/+$/, '')}/${repo}/releases/download/${tag}`;
  const ossBase = `https://${ossBucket}.oss-cn-hangzhou.aliyuncs.com/releases/qwen-code/${tag}`;

  const channels = [
    {
      name: 'GitHub Releases',
      jarUrl: `${ghBase}/${jarName}`,
      shaUrl: `${ghBase}/${shaName}`,
    },
    ...(verifyOss
      ? [
          {
            name: 'Aliyun OSS',
            jarUrl: `${ossBase}/${jarName}`,
            shaUrl: `${ossBase}/${shaName}`,
          },
        ]
      : []),
  ];

  const verifyOnce = async () => {
    for (const channel of channels) {
      const actualSha = await fetchPublicChecksum(
        channel.shaUrl,
        jarName,
        fetchImpl,
      );
      if (actualSha !== expectedSha256) {
        throw new Error(
          `${channel.name} checksum mismatch for ${jarName}: expected ${expectedSha256}, got ${actualSha}.`,
        );
      }
      if (streamJar) {
        await verifyPublicJarStream(
          channel.jarUrl,
          expectedSha256,
          expectedSize,
          fetchImpl,
        );
      } else {
        await verifyPublicJarHead(channel.jarUrl, expectedSize, fetchImpl);
      }
    }
  };

  const deadlineMs = nowImpl() + waitSeconds * 1000;
  let nextDelayMs = INITIAL_RETRY_DELAY_MS;
  for (let attempt = 1; ; attempt += 1) {
    try {
      await verifyOnce();
      return {
        runtimeVersion,
        serverSha256: expectedSha256,
        assetSize: expectedSize,
      };
    } catch (error) {
      const retryable = Boolean(
        error &&
          typeof error === 'object' &&
          'retryable' in error &&
          error.retryable,
      );
      const remainingMs = deadlineMs - nowImpl();
      if (!retryable || remainingMs <= 0) {
        throw error;
      }
      const delayMs = Math.min(nextDelayMs, remainingMs);
      logger(
        `Retrying reused Managed runtime channel verification (attempt ${attempt} failed: ${error instanceof Error ? error.message : String(error)}; waiting ${Math.ceil(delayMs / 1000)}s)...`,
      );
      await sleepImpl(delayMs);
      nextDelayMs = Math.min(nextDelayMs * 2, MAX_RETRY_DELAY_MS);
    }
  }
}

export async function resolveReusableManagedRuntime({
  root,
  ref,
  workflowRoot,
  npmTag,
  releaseTag,
  releaseVersion,
  repo,
  ossBucket = 'qwen-code-assets',
  verifyOss = true,
  githubServerUrl = 'https://github.com',
  githubApiUrl = 'https://api.github.com',
  githubToken = '',
  forceRebuild = false,
  maxCandidates = DEFAULT_MAX_REUSE_CANDIDATES,
  fetchImpl = fetch,
  logger = console.error,
}) {
  if (forceRebuild) {
    logger('Managed runtime reuse disabled by force_rebuild_managed_runtime.');
    return null;
  }
  if (typeof repo !== 'string' || !REPO_SLUG_RE.test(repo)) {
    throw new Error(`Invalid repo slug '${repo}'.`);
  }

  const target = computeManagedRuntimeInputKey({
    root,
    ref,
    workflowRoot,
    requireUnpinned: true,
  });
  if (!target.eligible) {
    logger(`Managed runtime reuse skipped (${target.reason}); building fresh.`);
    return null;
  }

  const headers = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'qwen-code-release-workflow',
    ...(githubToken ? { Authorization: `Bearer ${githubToken}` } : {}),
  };
  const releasesUrl = `${githubApiUrl.replace(/\/+$/, '')}/repos/${repo}/releases?per_page=100`;
  let response;
  try {
    response = await fetchImpl(releasesUrl, {
      headers,
      signal: AbortSignal.timeout(60_000),
    });
  } catch (error) {
    logger(
      `Warning: GitHub Releases lookup failed (${error instanceof Error ? error.message : String(error)}); falling back to fresh Managed runtime build.`,
    );
    return null;
  }
  if (!response.ok) {
    await response.body?.cancel();
    logger(
      `Warning: GitHub Releases lookup returned HTTP ${response.status}; falling back to fresh Managed runtime build.`,
    );
    return null;
  }
  let releases;
  try {
    releases = await response.json();
  } catch (error) {
    logger(
      `Warning: GitHub Releases lookup returned invalid JSON (${error instanceof Error ? error.message : String(error)}); falling back to fresh Managed runtime build.`,
    );
    return null;
  }
  if (!Array.isArray(releases)) {
    logger(
      'Warning: GitHub Releases API returned unexpected payload; falling back to fresh build.',
    );
    return null;
  }

  // Best-effort resume guard when the caller token can see drafts. GitHub hides
  // draft releases from read-only tokens, so publish also enforces authoritative
  // draft pin-consistency guards with contents:write before pinning and before
  // stage-github-release-draft deletes any stale draft.
  let lockedReusePin = null;
  if (releaseTag && releaseVersion) {
    const currentJar = runtimeAssetName(releaseVersion);
    const currentSha = `${currentJar}.sha256`;
    const tagDrafts = releases.filter(
      (r) => r && r.draft === true && r.tag_name === releaseTag,
    );
    const draftWithJar = tagDrafts.find(
      (r) =>
        Array.isArray(r.assets) &&
        r.assets.some(
          (a) => a && (a.name === currentJar || a.name === currentSha),
        ),
    );
    if (draftWithJar) {
      logger(
        `Existing draft release for ${releaseTag} already carries ${currentJar}; keeping fresh-build mode for resume safety.`,
      );
      return null;
    }
    const draftMarkers = [];
    for (const draft of tagDrafts) {
      const inspected = inspectRuntimePinMarker(draft.body ?? '');
      if (inspected.status === 'invalid') {
        logger(
          `Existing draft release for ${releaseTag} has an invalid runtime pin marker (${inspected.reason}); skipping reuse for resume safety.`,
        );
        return null;
      }
      if (inspected.status === 'valid') {
        draftMarkers.push(inspected.marker);
      }
    }
    if (draftMarkers.length > 0) {
      const first = draftMarkers[0];
      const hasConflict = draftMarkers.some(
        (m) =>
          m.version === releaseVersion ||
          m.version !== first.version ||
          m.jarSha256 !== first.jarSha256,
      );
      if (hasConflict) {
        logger(
          `Existing draft release(s) for ${releaseTag} carry a non-reusable or conflicting runtime pin; skipping reuse for resume safety.`,
        );
        return null;
      }
      lockedReusePin = { version: first.version, jarSha256: first.jarSha256 };
      logger(
        `Existing draft release for ${releaseTag} pins reused Managed runtime ${lockedReusePin.version} (${lockedReusePin.jarSha256}); locking candidate selection to that exact pin.`,
      );
    }
  }

  let inspected = 0;
  for (const release of releases) {
    if (inspected >= maxCandidates) break;
    if (
      !release ||
      release.draft === true ||
      typeof release.tag_name !== 'string'
    ) {
      continue;
    }
    if (!release.tag_name.startsWith('v')) continue;
    const candidateVersion = release.tag_name.slice(1);
    if (lockedReusePin && candidateVersion !== lockedReusePin.version) {
      continue;
    }
    if (
      !isCandidateVersionAllowedForChannel(
        candidateVersion,
        Boolean(release.prerelease),
        npmTag,
      )
    ) {
      continue;
    }
    const jarName = runtimeAssetName(candidateVersion);
    const shaName = `${jarName}.sha256`;
    const assets = Array.isArray(release.assets) ? release.assets : [];
    const jarAsset = assets.find((a) => a && a.name === jarName);
    const shaAsset = assets.find((a) => a && a.name === shaName);
    if (
      !jarAsset ||
      !shaAsset ||
      typeof jarAsset.size !== 'number' ||
      jarAsset.size <= 0 ||
      typeof shaAsset.size !== 'number' ||
      shaAsset.size <= 0 ||
      shaAsset.size > MAX_CHECKSUM_BYTES
    ) {
      continue;
    }
    if (jarAsset.size > MAX_INSTALLABLE_JAR_BYTES) {
      logger(
        `Warning: candidate ${release.tag_name} JAR size ${jarAsset.size} exceeds the CLI download limit of ${MAX_INSTALLABLE_JAR_BYTES} bytes; skipping.`,
      );
      continue;
    }

    inspected += 1;
    const marker = parseRuntimePinMarker(release.body, candidateVersion);
    if (!marker || marker.inputKey !== target.key) {
      continue;
    }
    if (lockedReusePin && marker.jarSha256 !== lockedReusePin.jarSha256) {
      continue;
    }

    const ghShaUrl = `${githubServerUrl.replace(/\/+$/, '')}/${repo}/releases/download/${release.tag_name}/${shaName}`;
    let candidateSha;
    try {
      candidateSha = await fetchPublicChecksum(ghShaUrl, jarName, fetchImpl);
    } catch (error) {
      logger(
        `Warning: candidate ${release.tag_name} failed GitHub checksum fetch (${error instanceof Error ? error.message : String(error)}); skipping.`,
      );
      continue;
    }
    if (marker.jarSha256 !== candidateSha) {
      logger(
        `Warning: candidate ${release.tag_name} pin marker jar-sha256 '${marker.jarSha256}' mismatches .sha256 '${candidateSha}'; skipping.`,
      );
      continue;
    }

    if (
      typeof jarAsset.digest === 'string' &&
      jarAsset.digest.length > 0 &&
      jarAsset.digest !== `sha256:${candidateSha}`
    ) {
      logger(
        `Warning: candidate ${release.tag_name} JAR asset digest '${jarAsset.digest}' mismatches .sha256 '${candidateSha}'; skipping.`,
      );
      continue;
    }

    try {
      await verifyReusedRuntimeChannels({
        runtimeVersion: candidateVersion,
        expectedSha256: candidateSha,
        expectedSize: jarAsset.size,
        repo,
        ossBucket,
        verifyOss,
        githubServerUrl,
        streamJar: false,
        waitSeconds: 0,
        fetchImpl,
        logger,
      });
    } catch (error) {
      logger(
        `Warning: candidate ${release.tag_name} failed live channel check (${error instanceof Error ? error.message : String(error)}); skipping.`,
      );
      continue;
    }

    return {
      runtimeVersion: candidateVersion,
      serverSha256: candidateSha,
      assetSize: jarAsset.size,
      inputKey: target.key,
    };
  }

  logger(
    `No matching published Managed runtime candidate found (inspected ${inspected}); building fresh.`,
  );
  return null;
}

export function assertDraftsCompatibleWithRuntimePin({
  drafts,
  releaseTag,
  releaseVersion,
  expectedRuntimeVersion = '',
  expectedServerSha256 = '',
}) {
  if (!Array.isArray(drafts)) {
    throw new Error(
      'Draft compatibility check requires an array of release objects.',
    );
  }
  if (typeof releaseTag !== 'string' || releaseTag.length === 0) {
    throw new Error('A non-empty releaseTag is required.');
  }
  if (!isExactSemver(releaseVersion)) {
    throw new Error(`Invalid releaseVersion '${releaseVersion}'.`);
  }
  const hasExpectedVersion =
    typeof expectedRuntimeVersion === 'string' &&
    expectedRuntimeVersion.length > 0;
  const hasExpectedSha =
    typeof expectedServerSha256 === 'string' && expectedServerSha256.length > 0;
  if (hasExpectedVersion !== hasExpectedSha) {
    throw new Error(
      'expectedRuntimeVersion and expectedServerSha256 must either both be provided or both be empty.',
    );
  }
  if (hasExpectedVersion) {
    if (!isExactSemver(expectedRuntimeVersion)) {
      throw new Error(
        `Invalid expectedRuntimeVersion '${expectedRuntimeVersion}'.`,
      );
    }
    if (!isSha256Hex(expectedServerSha256)) {
      throw new Error(
        `Invalid expectedServerSha256 '${expectedServerSha256}'.`,
      );
    }
  }

  const currentJar = runtimeAssetName(releaseVersion);
  const currentSha = `${currentJar}.sha256`;
  const isFreshMode =
    hasExpectedVersion && expectedRuntimeVersion === releaseVersion;
  const isReuseMode =
    hasExpectedVersion && expectedRuntimeVersion !== releaseVersion;

  const matchingDrafts = drafts.filter(
    (r) => r && r.draft === true && r.tag_name === releaseTag,
  );
  for (const draft of matchingDrafts) {
    const draftId = draft.id ?? '<unknown>';
    const assets = Array.isArray(draft.assets) ? draft.assets : [];
    const jarAsset = assets.find((a) => a && a.name === currentJar);
    const shaAsset = assets.find((a) => a && a.name === currentSha);
    const hasCurrentRuntimeAssets = Boolean(jarAsset || shaAsset);
    const inspected = inspectRuntimePinMarker(draft.body ?? '');

    if (inspected.status === 'invalid') {
      throw new Error(
        `Existing draft GitHub Release ${draftId} for ${releaseTag} has an invalid Managed runtime pin marker (${inspected.reason}); preserving the draft instead of deleting. Inspect or remove the draft manually before retrying.`,
      );
    }

    if (inspected.status === 'valid') {
      const { version: draftVersion, jarSha256: draftSha } = inspected.marker;
      if (!hasExpectedVersion) {
        throw new Error(
          `Existing draft GitHub Release ${draftId} for ${releaseTag} already pins Managed runtime ${draftVersion} (sha256=${draftSha}), while this run has no Managed runtime pin; preserving the draft instead of deleting.`,
        );
      }
      if (
        draftVersion !== expectedRuntimeVersion ||
        draftSha !== expectedServerSha256
      ) {
        if (draftVersion === releaseVersion && isReuseMode) {
          throw new Error(
            `Existing draft GitHub Release ${draftId} for ${releaseTag} already pins fresh Managed runtime ${draftVersion} (sha256=${draftSha}); refusing to reuse ${expectedRuntimeVersion} (${expectedServerSha256}) and preserving the draft instead of deleting. Retry with force_rebuild_managed_runtime=true only if the rebuild matches ${draftSha}, or inspect/publish the existing draft manually.`,
          );
        }
        if (draftVersion === releaseVersion && isFreshMode) {
          throw new Error(
            `Existing draft GitHub Release ${draftId} for ${releaseTag} already pins Managed runtime ${draftVersion} (sha256=${draftSha}), which differs from this rebuild (${expectedServerSha256}); preserving the draft instead of deleting so already-published npm packages are not broken. If npm was already published, publish the existing verified draft or cut a new version; otherwise remove the draft manually before retrying.`,
          );
        }
        throw new Error(
          `Existing draft GitHub Release ${draftId} for ${releaseTag} already pins reused Managed runtime ${draftVersion} (sha256=${draftSha}), which differs from this run's ${expectedRuntimeVersion} (sha256=${expectedServerSha256}); preserving the draft instead of deleting so npm and GitHub release pins cannot diverge.`,
        );
      }
    }

    if (hasCurrentRuntimeAssets) {
      const assetNames = [jarAsset, shaAsset]
        .filter(Boolean)
        .map((a) => a.name)
        .join(', ');
      if (!isFreshMode) {
        throw new Error(
          `Existing draft GitHub Release ${draftId} for ${releaseTag} already carries ${assetNames}; refusing to reuse an older Managed runtime for this release and preserving the draft instead of deleting. Retry with force_rebuild_managed_runtime=true to publish a fresh runtime.`,
        );
      }
      if (
        jarAsset &&
        typeof jarAsset.digest === 'string' &&
        jarAsset.digest.length > 0 &&
        jarAsset.digest !== `sha256:${expectedServerSha256}`
      ) {
        throw new Error(
          `Existing draft GitHub Release ${draftId} for ${releaseTag} carries ${currentJar} with digest '${jarAsset.digest}', which differs from this rebuild ('sha256:${expectedServerSha256}'); preserving the draft instead of deleting.`,
        );
      }
      if (
        shaAsset &&
        typeof shaAsset.digest === 'string' &&
        shaAsset.digest.length > 0
      ) {
        const expectedShaFileDigest = sha256Text(
          `${expectedServerSha256}  ${currentJar}\n`,
        );
        if (shaAsset.digest !== `sha256:${expectedShaFileDigest}`) {
          throw new Error(
            `Existing draft GitHub Release ${draftId} for ${releaseTag} carries ${currentSha} with digest '${shaAsset.digest}', which differs from this rebuild; preserving the draft instead of deleting.`,
          );
        }
      }
      if (
        inspected.status === 'absent' &&
        (!jarAsset ||
          typeof jarAsset.digest !== 'string' ||
          jarAsset.digest !== `sha256:${expectedServerSha256}`)
      ) {
        throw new Error(
          `Existing draft GitHub Release ${draftId} for ${releaseTag} carries ${assetNames} without a verified SHA-256 matching this rebuild (${expectedServerSha256}); preserving the draft instead of deleting so already-published npm packages are not broken.`,
        );
      }
    }
  }
  return { checked: true, matchedDraftCount: matchingDrafts.length };
}

export async function assertNoDraftRuntimeConflict({
  repo,
  releaseTag,
  releaseVersion,
  expectedRuntimeVersion = '',
  expectedServerSha256 = '',
  githubToken,
  githubApiUrl = 'https://api.github.com',
  fetchImpl = fetch,
}) {
  if (typeof repo !== 'string' || !REPO_SLUG_RE.test(repo)) {
    throw new Error(`Invalid repo slug '${repo}'.`);
  }
  if (typeof releaseTag !== 'string' || releaseTag.length === 0) {
    throw new Error('A non-empty releaseTag is required.');
  }
  if (!isExactSemver(releaseVersion)) {
    throw new Error(`Invalid releaseVersion '${releaseVersion}'.`);
  }
  if (typeof githubToken !== 'string' || githubToken.length === 0) {
    throw new Error(
      'GITHUB_TOKEN is required to authoritatively check draft releases for reuse conflicts.',
    );
  }
  const releasesUrl = `${githubApiUrl.replace(/\/+$/, '')}/repos/${repo}/releases?per_page=100`;
  let response;
  try {
    response = await fetchImpl(releasesUrl, {
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': 'qwen-code-release-workflow',
        Authorization: `Bearer ${githubToken}`,
      },
      signal: AbortSignal.timeout(60_000),
    });
  } catch (error) {
    throw new Error(
      `Failed to query releases for draft conflict check: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(
      `Failed to query releases for draft conflict check: HTTP ${response.status}.`,
    );
  }
  let releases;
  try {
    releases = await response.json();
  } catch (error) {
    throw new Error(
      `Failed to parse releases response for draft conflict check: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!Array.isArray(releases)) {
    throw new Error(
      'Failed to parse releases response for draft conflict check: expected an array.',
    );
  }
  assertDraftsCompatibleWithRuntimePin({
    drafts: releases,
    releaseTag,
    releaseVersion,
    expectedRuntimeVersion,
    expectedServerSha256,
  });
  return { checked: true };
}

export function pinManagedRuntimeManifest({
  manifestPath,
  runtimeVersion,
  serverSha256,
  assetSize,
}) {
  if (!isExactSemver(runtimeVersion)) {
    throw new Error(`Invalid runtimeVersion '${runtimeVersion}'.`);
  }
  if (!isSha256Hex(serverSha256)) {
    throw new Error(`Invalid serverSha256 '${serverSha256}'.`);
  }
  if (
    typeof assetSize !== 'number' ||
    !Number.isSafeInteger(assetSize) ||
    assetSize <= 0
  ) {
    throw new Error(`Invalid assetSize '${assetSize}'.`);
  }
  if (assetSize > MAX_INSTALLABLE_JAR_BYTES) {
    throw new Error(
      `Managed runtime JAR size ${assetSize} bytes exceeds the CLI download limit of ${MAX_INSTALLABLE_JAR_BYTES} bytes (256 MiB).`,
    );
  }
  if (!existsSync(manifestPath)) {
    return { pinned: false, reason: 'manifest-absent' };
  }
  const existing = parseManifestObject(
    readFileSync(manifestPath, 'utf8'),
    manifestPath,
  );
  if (
    (existing.runtimeVersion !== null &&
      existing.runtimeVersion !== runtimeVersion) ||
    (existing.serverSha256 !== null && existing.serverSha256 !== serverSha256)
  ) {
    throw new Error(
      `${manifestPath} is already pinned to runtimeVersion=${existing.runtimeVersion} serverSha256=${existing.serverSha256}; refusing to overwrite with ${runtimeVersion} / ${serverSha256}.`,
    );
  }
  const updated = {
    schemaVersion: 1,
    protocolVersion: existing.protocolVersion,
    runtimeVersion,
    serverSha256,
  };
  writeFileSync(manifestPath, `${JSON.stringify(updated, null, 2)}\n`, 'utf8');
  return {
    pinned: true,
    manifest: updated,
  };
}

function collectBundleJsFiles(distDir) {
  const results = [];
  if (!existsSync(distDir)) return results;
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (dir === distDir && BUNDLE_SKIP_DIRS.has(entry.name)) continue;
        walk(fullPath);
      } else if (entry.isFile() && entry.name.endsWith('.js')) {
        results.push(fullPath);
      }
    }
  };
  walk(distDir);
  return results;
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function verifyPinnedManagedRuntimeBundle({
  sourceManifestPath,
  distManifestPath,
  distDir,
  expectedRuntimeVersion,
  expectedServerSha256,
}) {
  if (!isExactSemver(expectedRuntimeVersion)) {
    throw new Error(
      `Invalid expectedRuntimeVersion '${expectedRuntimeVersion}'.`,
    );
  }
  if (!isSha256Hex(expectedServerSha256)) {
    throw new Error(`Invalid expectedServerSha256 '${expectedServerSha256}'.`);
  }
  if (!existsSync(sourceManifestPath)) {
    return { verified: false, reason: 'manifest-absent' };
  }

  const sourceManifest = parseManifestObject(
    readFileSync(sourceManifestPath, 'utf8'),
    sourceManifestPath,
  );
  if (
    sourceManifest.runtimeVersion !== expectedRuntimeVersion ||
    sourceManifest.serverSha256 !== expectedServerSha256
  ) {
    throw new Error(
      `Source manifest ${sourceManifestPath} does not match expected pin (${expectedRuntimeVersion} / ${expectedServerSha256}).`,
    );
  }

  if (!existsSync(distManifestPath)) {
    throw new Error(`Compiled manifest missing at ${distManifestPath}.`);
  }
  const distManifest = parseManifestObject(
    readFileSync(distManifestPath, 'utf8'),
    distManifestPath,
  );
  if (
    distManifest.protocolVersion !== sourceManifest.protocolVersion ||
    distManifest.runtimeVersion !== expectedRuntimeVersion ||
    distManifest.serverSha256 !== expectedServerSha256
  ) {
    throw new Error(
      `Compiled manifest ${distManifestPath} mismatch: got protocolVersion=${distManifest.protocolVersion} runtimeVersion=${distManifest.runtimeVersion} serverSha256=${distManifest.serverSha256}.`,
    );
  }

  const distPackagePath = path.join(distDir, 'package.json');
  if (!existsSync(distPackagePath)) {
    throw new Error(`Dist package metadata ${distPackagePath} is missing.`);
  }
  const distPackage = JSON.parse(readFileSync(distPackagePath, 'utf8'));
  if (
    !distPackage ||
    typeof distPackage !== 'object' ||
    Array.isArray(distPackage) ||
    distPackage['managedRuntimeAdoption'] !== 1 ||
    distPackage['managedRuntimeVersion'] !== expectedRuntimeVersion ||
    distPackage['managedRuntimeServerSha256'] !== expectedServerSha256
  ) {
    throw new Error(
      `Dist package metadata ${distPackagePath} does not match the pinned Managed runtime (${expectedRuntimeVersion} / ${expectedServerSha256}).`,
    );
  }

  const jsFiles = collectBundleJsFiles(distDir);
  if (jsFiles.length === 0) {
    throw new Error(`No bundled JavaScript files found under ${distDir}.`);
  }

  // Relies on esbuild's minified object literal emitting these four keys
  // consecutively in order (schemaVersion, protocolVersion, runtimeVersion,
  // serverSha256), with or without quotes and optional whitespace. Update
  // this pattern and the bundle-shape fixtures together if bundler output
  // formatting changes.
  const pinnedPattern = new RegExp(
    `["']?schemaVersion["']?\\s*:\\s*1\\s*,\\s*["']?protocolVersion["']?\\s*:\\s*${sourceManifest.protocolVersion}\\s*,\\s*["']?runtimeVersion["']?\\s*:\\s*["']${escapeRegExp(expectedRuntimeVersion)}["']\\s*,\\s*["']?serverSha256["']?\\s*:\\s*["']${escapeRegExp(expectedServerSha256)}["']`,
  );
  const unpinnedPattern =
    /["']?schemaVersion["']?\s*:\s*1\s*,\s*["']?protocolVersion["']?\s*:\s*\d+\s*,\s*["']?runtimeVersion["']?\s*:\s*null\s*,\s*["']?serverSha256["']?\s*:\s*null/;

  const matchedFiles = [];
  const staleFiles = [];
  for (const filePath of jsFiles) {
    const content = readFileSync(filePath, 'utf8');
    if (pinnedPattern.test(content)) {
      matchedFiles.push(filePath);
    }
    if (unpinnedPattern.test(content)) {
      staleFiles.push(filePath);
    }
  }
  if (staleFiles.length > 0) {
    throw new Error(
      `Unpinned Managed runtime manifest literal still present in bundled JS: ${staleFiles.join(', ')}`,
    );
  }
  if (matchedFiles.length === 0) {
    throw new Error(
      `Pinned Managed runtime manifest (${expectedRuntimeVersion} / ${expectedServerSha256}) not found in bundled JS under ${distDir}.`,
    );
  }
  return {
    verified: true,
    protocolVersion: distManifest.protocolVersion,
    matchedFiles,
  };
}

function parseCliFlags(argv) {
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith('--')) {
      throw new Error(`Unexpected positional argument: ${token}`);
    }
    const key = token.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) {
      flags[key] = 'true';
    } else {
      flags[key] = next;
      i += 1;
    }
  }
  return flags;
}

async function runCli(argv) {
  const [command, ...rest] = argv;
  const flags = parseCliFlags(rest);

  if (command === 'resolve-reuse') {
    const result = await resolveReusableManagedRuntime({
      root: path.resolve(flags.root ?? '.'),
      ref: flags.ref ?? 'HEAD',
      workflowRoot: flags['workflow-root']
        ? path.resolve(flags['workflow-root'])
        : null,
      npmTag: flags['npm-tag'] ?? '',
      releaseTag: flags['release-tag'] ?? '',
      releaseVersion: flags['release-version'] ?? '',
      repo: flags.repo ?? '',
      ossBucket: flags['oss-bucket'] ?? 'qwen-code-assets',
      verifyOss: flags['verify-oss'] !== 'false',
      githubServerUrl: flags['github-server-url'] ?? 'https://github.com',
      githubApiUrl: flags['github-api-url'] ?? 'https://api.github.com',
      githubToken: process.env.GITHUB_TOKEN ?? '',
      forceRebuild: flags['force-rebuild'] === 'true',
    });
    const outputs = result
      ? [
          `managed_runtime_reuse_version=${result.runtimeVersion}`,
          `managed_runtime_reuse_sha256=${result.serverSha256}`,
          `managed_runtime_reuse_size=${result.assetSize}`,
          `managed_runtime_reuse_input_key=${result.inputKey}`,
        ]
      : [
          'managed_runtime_reuse_version=',
          'managed_runtime_reuse_sha256=',
          'managed_runtime_reuse_size=',
          'managed_runtime_reuse_input_key=',
        ];
    if (flags['github-output']) {
      writeFileSync(flags['github-output'], `${outputs.join('\n')}\n`, {
        flag: 'a',
      });
    } else {
      process.stdout.write(`${outputs.join('\n')}\n`);
    }
    return;
  }

  if (command === 'pin-manifest') {
    if (
      flags['reuse-runtime-version'] &&
      flags['reuse-runtime-version'] !== flags['runtime-version']
    ) {
      throw new Error(
        `Conflicting --reuse-runtime-version '${flags['reuse-runtime-version']}' and --runtime-version '${flags['runtime-version'] ?? ''}'.`,
      );
    }
    if (flags['check-draft-pin'] === 'true' || flags['reuse-runtime-version']) {
      await assertNoDraftRuntimeConflict({
        repo: flags.repo ?? process.env.GITHUB_REPOSITORY ?? '',
        releaseTag: flags['release-tag'] ?? '',
        releaseVersion: flags['release-version'] ?? '',
        expectedRuntimeVersion: flags['runtime-version'] ?? '',
        expectedServerSha256: flags['server-sha256'] ?? '',
        githubToken: process.env.GITHUB_TOKEN ?? '',
        githubApiUrl:
          flags['github-api-url'] ??
          process.env.GITHUB_API_URL ??
          'https://api.github.com',
      });
    }
    const manifestPath = path.resolve(flags.manifest ?? MANIFEST_RELATIVE_PATH);
    const result = pinManagedRuntimeManifest({
      manifestPath,
      runtimeVersion: flags['runtime-version'] ?? '',
      serverSha256: flags['server-sha256'] ?? '',
      assetSize: Number(flags['asset-size']),
    });
    if (result.pinned) {
      process.stdout.write(
        `Pinned ${manifestPath}: runtimeVersion=${result.manifest.runtimeVersion} serverSha256=${result.manifest.serverSha256} protocolVersion=${result.manifest.protocolVersion}\n`,
      );
    } else {
      process.stdout.write(
        `Skipped pinning ${manifestPath} (${result.reason}).\n`,
      );
    }
    return;
  }

  if (command === 'check-draft-pin') {
    const raw = readFileSync(0, 'utf8');
    let drafts;
    try {
      drafts = JSON.parse(raw);
    } catch (error) {
      throw new Error(
        `Invalid JSON drafts payload on stdin: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    assertDraftsCompatibleWithRuntimePin({
      drafts,
      releaseTag: flags['release-tag'] ?? '',
      releaseVersion: flags['release-version'] ?? '',
      expectedRuntimeVersion: flags['expected-runtime-version'] ?? '',
      expectedServerSha256: flags['expected-server-sha256'] ?? '',
    });
    return;
  }

  if (command === 'pin-marker') {
    const marker = buildRuntimePinMarker({
      version: flags.version ?? '',
      inputKey: flags['input-key'] ?? '',
      jarSha256: flags['jar-sha256'] ?? '',
    });
    process.stdout.write(`${marker}\n`);
    return;
  }

  if (command === 'max-jar-bytes') {
    process.stdout.write(`${MAX_INSTALLABLE_JAR_BYTES}\n`);
    return;
  }

  if (command === 'compute-input-key') {
    const result = computeManagedRuntimeInputKey({
      root: path.resolve(flags.root ?? '.'),
      ref: flags.ref ?? 'HEAD',
      workflowRoot: flags['workflow-root']
        ? path.resolve(flags['workflow-root'])
        : null,
      requireUnpinned: flags['require-unpinned'] === 'true',
    });
    if (!result.eligible) {
      throw new Error(
        `Managed runtime input key unavailable: ${result.reason}`,
      );
    }
    const line = `managed_runtime_input_key=${result.key}`;
    if (flags['github-output']) {
      writeFileSync(flags['github-output'], `${line}\n`, { flag: 'a' });
    } else {
      process.stdout.write(`${line}\n`);
    }
    return;
  }

  if (command === 'assert-unpinned') {
    const manifestPath = path.resolve(flags.manifest ?? MANIFEST_RELATIVE_PATH);
    const result = assertUnpinnedRuntimeManifest({ manifestPath });
    if (result.checked) {
      process.stdout.write(
        `Verified ${manifestPath} is unpinned (protocolVersion=${result.protocolVersion}).\n`,
      );
    } else {
      process.stdout.write(
        `Skipped unpinned manifest check (${result.reason}).\n`,
      );
    }
    return;
  }

  if (command === 'verify-pinned-bundle') {
    const result = verifyPinnedManagedRuntimeBundle({
      sourceManifestPath: path.resolve(
        flags['source-manifest'] ?? MANIFEST_RELATIVE_PATH,
      ),
      distManifestPath: path.resolve(
        flags['dist-manifest'] ??
          'packages/serve/dist/managed-runtime-manifest.json',
      ),
      distDir: path.resolve(flags['dist-dir'] ?? 'dist'),
      expectedRuntimeVersion: flags['runtime-version'] ?? '',
      expectedServerSha256: flags['server-sha256'] ?? '',
    });
    if (result.verified) {
      process.stdout.write(
        `Verified pinned Managed runtime manifest in dist (${result.matchedFiles.length} bundle file(s), protocolVersion=${result.protocolVersion}).\n`,
      );
    } else {
      process.stdout.write(
        `Skipped pinned bundle verification (${result.reason}).\n`,
      );
    }
    return;
  }

  if (command === 'verify-reused-channels') {
    const waitSeconds =
      flags['wait-seconds'] !== undefined ? Number(flags['wait-seconds']) : 0;
    const expectedSize = Number(flags['expected-size'] ?? '0');
    const result = await verifyReusedRuntimeChannels({
      runtimeVersion: flags['runtime-version'] ?? '',
      expectedSha256: flags['server-sha256'] ?? '',
      expectedSize,
      repo: flags.repo ?? '',
      ossBucket: flags['oss-bucket'] ?? 'qwen-code-assets',
      verifyOss: flags['verify-oss'] !== 'false',
      githubServerUrl: flags['github-server-url'] ?? 'https://github.com',
      streamJar: flags['stream-jar'] !== 'false',
      waitSeconds,
    });
    process.stdout.write(
      `Verified reused Managed runtime v${result.runtimeVersion} (${result.assetSize} bytes, sha256=${result.serverSha256}).\n`,
    );
    return;
  }

  throw new Error(
    `Unknown command '${command ?? ''}'. Expected resolve-reuse | pin-manifest | check-draft-pin | pin-marker | max-jar-bytes | compute-input-key | assert-unpinned | verify-pinned-bundle | verify-reused-channels.`,
  );
}

const isEntrypoint =
  Boolean(process.argv[1]) &&
  existsSync(process.argv[1]) &&
  realpathSync(fileURLToPath(import.meta.url)) ===
    realpathSync(path.resolve(process.argv[1]));

if (isEntrypoint) {
  runCli(process.argv.slice(2)).catch((error) => {
    process.stderr.write(
      `::error::${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exit(1);
  });
}
