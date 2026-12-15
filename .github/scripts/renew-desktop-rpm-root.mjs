#!/usr/bin/env node
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const DEFAULT_WORKFLOW_PATH = '.github/workflows/desktop-release.yml';
export const DEFAULT_ACTION_PATH =
  '.github/actions/verify-desktop-rpm/action.yml';
export const CENTOS_IMAGE_REPO = 'quay.io/centos/centos';
export const CENTOS_STREAM10_TAG = 'stream10';
export const MANIFEST_URL =
  'https://quay.io/v2/centos/centos/manifests/stream10';
export const MANIFEST_ACCEPT = [
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.docker.distribution.manifest.list.v2+json',
].join(', ');
const FETCH_TIMEOUT_MS = 30_000;
export const DIGEST_RE = /^sha256:[0-9a-f]{64}$/;

const ANY_CENTOS_PIN_RE = /quay\.io\/centos\/centos@sha256:[0-9a-f]{64}/g;
const BUILD_CENTOS_RE =
  /(container: 'quay\.io\/centos\/centos@)(sha256:[0-9a-f]{64})('\r?\n[ \t]+artifact_suffix: 'linux-x64-rpm-rhel10')/g;
const VERIFY_CENTOS_RE =
  /(artifact: 'desktop-linux-x64-rpm-rhel10'\r?\n[ \t]+image: 'quay\.io\/centos\/centos@)(sha256:[0-9a-f]{64})(')/g;
const ACTION_CENTOS_RE =
  /(if: "inputs\.target == 'linux-x64-rpm-rhel10'"\r?\n[ \t]+uses: 'docker:\/\/quay\.io\/centos\/centos@)(sha256:[0-9a-f]{64})(')/g;

export function parseWwwAuthenticateBearer(header) {
  if (!header || !/^Bearer\s+/i.test(header)) {
    return null;
  }
  const params = {};
  for (const [, key, value] of header.matchAll(/([a-zA-Z0-9_-]+)="([^"]*)"/g)) {
    params[key.toLowerCase()] = value;
  }
  if (!params.realm) {
    return null;
  }
  return {
    realm: params.realm,
    service: params.service ?? '',
    scope: params.scope ?? '',
  };
}

async function fetchBearerToken(challenge, fetchImpl) {
  const tokenUrl = new URL(challenge.realm);
  if (tokenUrl.protocol !== 'https:' || tokenUrl.hostname !== 'quay.io') {
    throw new Error(
      `Refusing untrusted registry auth realm: ${tokenUrl.origin}`,
    );
  }
  if (challenge.service) {
    tokenUrl.searchParams.set('service', challenge.service);
  }
  if (challenge.scope) {
    tokenUrl.searchParams.set('scope', challenge.scope);
  }
  const response = await fetchImpl(tokenUrl.toString(), {
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new Error(
      `Failed to obtain registry bearer token (${response.status}) from ${tokenUrl.origin}${tokenUrl.pathname}`,
    );
  }
  const payload = await response.json();
  const token = payload.token ?? payload.access_token;
  if (typeof token !== 'string' || !token) {
    throw new Error('Registry token endpoint returned no token');
  }
  return token;
}

export async function resolveCentosStream10Digest({
  fetchImpl = fetch,
  manifestUrl = MANIFEST_URL,
} = {}) {
  const requestManifest = (token) => {
    const headers = { Accept: MANIFEST_ACCEPT };
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }
    return fetchImpl(manifestUrl, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
  };

  let response = await requestManifest(null);
  if (response.status === 401) {
    const challenge = parseWwwAuthenticateBearer(
      response.headers.get('www-authenticate'),
    );
    if (!challenge) {
      throw new Error(
        `Registry returned 401 without a usable Bearer challenge for ${manifestUrl}`,
      );
    }
    const token = await fetchBearerToken(challenge, fetchImpl);
    response = await requestManifest(token);
  }

  if (!response.ok) {
    throw new Error(
      `Failed to resolve ${CENTOS_IMAGE_REPO}:${CENTOS_STREAM10_TAG} (${response.status}) from ${manifestUrl}`,
    );
  }

  const headerDigest = response.headers.get('docker-content-digest')?.trim();
  if (!headerDigest || !DIGEST_RE.test(headerDigest)) {
    throw new Error(
      `Invalid or missing docker-content-digest header: ${JSON.stringify(headerDigest)}`,
    );
  }

  const rawBytes = Buffer.from(await response.arrayBuffer());
  const computedDigest = `sha256:${createHash('sha256').update(rawBytes).digest('hex')}`;
  if (computedDigest !== headerDigest) {
    throw new Error(
      `Manifest body digest (${computedDigest}) does not match docker-content-digest header (${headerDigest})`,
    );
  }

  let manifest;
  try {
    manifest = JSON.parse(rawBytes.toString('utf8'));
  } catch (error) {
    throw new Error(
      `Failed to parse manifest JSON for ${headerDigest}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  if (!Array.isArray(manifest?.manifests)) {
    throw new Error(
      `Expected a multi-arch OCI image index or Docker manifest list for ${CENTOS_IMAGE_REPO}:${CENTOS_STREAM10_TAG}`,
    );
  }
  const platforms = manifest.manifests
    .map((entry) =>
      entry?.platform?.os && entry?.platform?.architecture
        ? `${entry.platform.os}/${entry.platform.architecture}`
        : null,
    )
    .filter(Boolean);
  if (!platforms.includes('linux/amd64')) {
    throw new Error(
      `Resolved manifest ${headerDigest} does not include linux/amd64 (found: ${platforms.join(', ') || 'none'})`,
    );
  }

  return {
    digest: headerDigest,
    mediaType:
      manifest.mediaType ?? response.headers.get('content-type') ?? 'unknown',
    platforms,
  };
}

function replaceSingleAnchoredDigest(source, regex, newDigest, label) {
  const matches = [...source.matchAll(regex)];
  if (matches.length !== 1) {
    throw new Error(
      `Expected exactly 1 ${label} CentOS Stream 10 pin, found ${matches.length}`,
    );
  }
  const previousDigest = matches[0][2];
  const updated = source.replace(regex, `$1${newDigest}$3`);
  return {
    content: updated,
    previousDigest,
    changed: previousDigest !== newDigest,
  };
}

export function updateDesktopReleaseYaml(source, newDigest) {
  if (!DIGEST_RE.test(newDigest)) {
    throw new Error(`Invalid sha256 digest: ${newDigest}`);
  }
  const totalPins = (source.match(ANY_CENTOS_PIN_RE) ?? []).length;
  if (totalPins !== 2) {
    throw new Error(
      `Expected exactly 2 ${CENTOS_IMAGE_REPO}@sha256:... pins in desktop-release.yml, found ${totalPins}`,
    );
  }

  const buildUpdate = replaceSingleAnchoredDigest(
    source,
    BUILD_CENTOS_RE,
    newDigest,
    'jobs.build RHEL 10 container',
  );
  const verifyUpdate = replaceSingleAnchoredDigest(
    buildUpdate.content,
    VERIFY_CENTOS_RE,
    newDigest,
    'jobs.verify_rpm_install CentOS Stream 10 image',
  );

  return {
    content: verifyUpdate.content,
    changed: buildUpdate.changed || verifyUpdate.changed,
    previousDigests: [
      ...new Set([buildUpdate.previousDigest, verifyUpdate.previousDigest]),
    ],
  };
}

export function updateVerifyActionYaml(source, newDigest) {
  if (!DIGEST_RE.test(newDigest)) {
    throw new Error(`Invalid sha256 digest: ${newDigest}`);
  }
  const totalPins = (source.match(ANY_CENTOS_PIN_RE) ?? []).length;
  if (totalPins !== 1) {
    throw new Error(
      `Expected exactly 1 ${CENTOS_IMAGE_REPO}@sha256:... pin in verify-desktop-rpm/action.yml, found ${totalPins}`,
    );
  }

  const actionUpdate = replaceSingleAnchoredDigest(
    source,
    ACTION_CENTOS_RE,
    newDigest,
    'verify-desktop-rpm CentOS Stream 10 step',
  );

  return {
    content: actionUpdate.content,
    changed: actionUpdate.changed,
    previousDigests: [actionUpdate.previousDigest],
  };
}

export function buildRenewalPrBody({
  previousDigests,
  resolvedDigest,
  platforms = [],
  runUrl = '',
}) {
  const prevDisplay = previousDigests.map((d) => `\`${d}\``).join(', ');
  const platformDisplay =
    platforms.length > 0 ? platforms.join(', ') : 'linux/amd64';
  const runLine = runUrl
    ? `Generated by workflow run ${runUrl}.`
    : 'Generated by the scheduled CentOS Stream 10 digest renewal workflow.';
  const runLineZh = runUrl
    ? `由工作流运行 ${runUrl} 自动生成。`
    : '由定时 CentOS Stream 10 digest 续期工作流自动生成。';

  return [
    '## What this PR does',
    '',
    `Renews all three CentOS Stream 10 digest-pinned image references (the RHEL 10 desktop build container, the clean-container RPM verification matrix image, and the composite RPM verification action) from ${prevDisplay} to \`${resolvedDigest}\`, resolved from \`${CENTOS_IMAGE_REPO}:${CENTOS_STREAM10_TAG}\` (platforms: ${platformDisplay}).`,
    '',
    "## Why it's needed",
    '',
    `CentOS Stream rotates the \`${CENTOS_STREAM10_TAG}\` tag and garbage-collects older manifests, causing the nightly Desktop Checks RHEL 10 leg to fail at \`Initialize containers\` with \`manifest unknown\` once the pinned digest is reclaimed. Keeping the digest pin renewed preserves reproducible builds and the \`glibc_floor: 2.39\` / \`--expect-glibc\` gate while preventing avoidable nightly breakage. ${runLine}`,
    '',
    '## Reviewer Test Plan',
    '',
    '### How to verify',
    '',
    `1. Confirm \`${CENTOS_IMAGE_REPO}@${resolvedDigest}\` resolves as an OCI image index containing \`linux/amd64\`.`,
    '2. Confirm PR CI passes the desktop workflow meta-tests, byte-size ratchet, and `test-release.js` digest-pin format gate.',
    "3. Confirm only the three CentOS Stream 10 digest lines changed and `glibc_floor: '2.39'` / `--expect-glibc` are untouched.",
    '',
    '### Evidence (Before & After)',
    '',
    'N/A — automated digest renewal for workflow and composite-action container pins only.',
    '',
    '### Tested on',
    '',
    '|     OS     | Status |',
    '| :--------: | :----: |',
    '|  🍏 macOS  |  N/A   |',
    '| 🪟 Windows |  N/A   |',
    '|  🐧 Linux  |   ✅   |',
    '',
    '## Risk & Scope',
    '',
    `- Main risk or tradeoff: updates the pinned \`${CENTOS_IMAGE_REPO}:${CENTOS_STREAM10_TAG}\` snapshot; CI meta-tests and \`--expect-glibc\` still gate any ABI drift.`,
    '- Not validated / out of scope: full desktop RPM build runs in Desktop Checks / release workflows rather than in this lightweight renewal job.',
    '- Breaking changes / migration notes: none.',
    '',
    '## Linked Issues',
    '',
    'Refs #16909',
    '',
    '<details>',
    '<summary>中文说明</summary>',
    '',
    '## 本 PR 做了什么',
    '',
    `将三处 CentOS Stream 10 digest 固定引用（RHEL 10 桌面构建容器、干净容器 RPM 校验矩阵镜像，以及组合式 RPM 校验 action）从 ${prevDisplay} 更新为从 \`${CENTOS_IMAGE_REPO}:${CENTOS_STREAM10_TAG}\` 解析到的 \`${resolvedDigest}\`（架构：${platformDisplay}）。`,
    '',
    '## 为什么需要',
    '',
    `CentOS Stream 会滚动更新 \`${CENTOS_STREAM10_TAG}\` tag 并回收旧 manifest，旧 digest 失效后会导致每晚 Desktop Checks 的 RHEL 10 leg 在 \`Initialize containers\` 阶段因 \`manifest unknown\` 失败。自动续期保留 digest 固定与 \`glibc_floor: 2.39\` / \`--expect-glibc\` 门禁，同时避免人工反复重钉。${runLineZh}`,
    '',
    '## 评审测试计划',
    '',
    '### 如何验证',
    '',
    `1. 确认 \`${CENTOS_IMAGE_REPO}@${resolvedDigest}\` 可解析为包含 \`linux/amd64\` 的 OCI image index。`,
    '2. 确认 PR CI 通过桌面工作流元测试、文件体积门禁和 `test-release.js` digest 格式校验。',
    "3. 确认仅更新了三处 CentOS Stream 10 digest，且 `glibc_floor: '2.39'` 与 `--expect-glibc` 未改动。",
    '',
    '### 证据（前后对比）',
    '',
    'N/A —— 仅自动更新工作流与组合 action 中的容器镜像 digest。',
    '',
    '### 测试平台',
    '',
    '|     OS     | 状态 |',
    '| :--------: | :--: |',
    '|  🍏 macOS  | N/A  |',
    '| 🪟 Windows | N/A  |',
    '|  🐧 Linux  |  ✅  |',
    '',
    '## 风险与范围',
    '',
    `- 主要风险/取舍：更新所钉的 \`${CENTOS_IMAGE_REPO}:${CENTOS_STREAM10_TAG}\` 快照；CI 元测试与 \`--expect-glibc\` 仍会兜底校验 ABI。`,
    '- 未验证/范围外：完整桌面 RPM 构建在 Desktop Checks / 发布工作流中执行，不在此轻量续期任务中运行。',
    '- 破坏性变更/迁移说明：无。',
    '',
    '## 关联 Issue',
    '',
    'Refs #16909',
    '',
    '</details>',
    '',
  ].join('\n');
}

export async function renewDesktopRpmRoot({
  workflowPath = DEFAULT_WORKFLOW_PATH,
  actionPath = DEFAULT_ACTION_PATH,
  dryRun = false,
  fetchImpl = fetch,
  manifestUrl = MANIFEST_URL,
  digestOverride = null,
  prBodyOut = null,
  runUrl = '',
} = {}) {
  let resolvedDigest;
  let platforms = [];
  if (digestOverride) {
    if (!DIGEST_RE.test(digestOverride)) {
      throw new Error(`Invalid --digest value: ${digestOverride}`);
    }
    resolvedDigest = digestOverride;
  } else {
    const resolved = await resolveCentosStream10Digest({
      fetchImpl,
      manifestUrl,
    });
    resolvedDigest = resolved.digest;
    platforms = resolved.platforms;
  }

  const workflowSource = readFileSync(workflowPath, 'utf8');
  const actionSource = readFileSync(actionPath, 'utf8');

  const workflowResult = updateDesktopReleaseYaml(
    workflowSource,
    resolvedDigest,
  );
  const actionResult = updateVerifyActionYaml(actionSource, resolvedDigest);

  const previousDigests = [
    ...new Set([
      ...workflowResult.previousDigests,
      ...actionResult.previousDigests,
    ]),
  ];
  const changed = workflowResult.changed || actionResult.changed;
  const updatedFiles = [];

  if (changed && !dryRun) {
    if (workflowResult.changed) {
      writeFileSync(workflowPath, workflowResult.content, 'utf8');
      updatedFiles.push(workflowPath);
    }
    if (actionResult.changed) {
      writeFileSync(actionPath, actionResult.content, 'utf8');
      updatedFiles.push(actionPath);
    }
  }

  if (changed && prBodyOut) {
    const body = buildRenewalPrBody({
      previousDigests,
      resolvedDigest,
      platforms,
      runUrl,
    });
    writeFileSync(prBodyOut, body, 'utf8');
  }

  return {
    changed,
    dryRun,
    previousDigests,
    resolvedDigest,
    platforms,
    updatedFiles,
  };
}

function requireArgValue(argv, index, flag) {
  const value = argv[index];
  if (value === undefined || value === '') {
    throw new Error(`Missing value for ${flag}`);
  }
  return value;
}

function parseArgs(argv) {
  const options = {
    workflowPath: DEFAULT_WORKFLOW_PATH,
    actionPath: DEFAULT_ACTION_PATH,
    dryRun: false,
    digestOverride: null,
    prBodyOut: null,
    runUrl: '',
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--dry-run') {
      options.dryRun = true;
    } else if (arg === '--workflow') {
      options.workflowPath = requireArgValue(argv, ++i, arg);
    } else if (arg === '--action') {
      options.actionPath = requireArgValue(argv, ++i, arg);
    } else if (arg === '--digest') {
      options.digestOverride = requireArgValue(argv, ++i, arg);
    } else if (arg === '--pr-body-out') {
      options.prBodyOut = requireArgValue(argv, ++i, arg);
    } else if (arg === '--run-url') {
      options.runUrl = requireArgValue(argv, ++i, arg);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return options;
}

function writeGithubOutput(result) {
  const outputFile = process.env.GITHUB_OUTPUT;
  if (!outputFile) {
    return;
  }
  const lines = [
    `changed=${result.changed ? 'true' : 'false'}`,
    `previous_digest=${result.previousDigests.join(',')}`,
    `resolved_digest=${result.resolvedDigest}`,
  ];
  appendFileSync(outputFile, `${lines.join('\n')}\n`, 'utf8');
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const result = await renewDesktopRpmRoot(options);
  writeGithubOutput(result);

  if (!result.changed) {
    console.log(
      `CentOS Stream 10 pins are already current (${result.resolvedDigest}).`,
    );
    return;
  }
  if (result.dryRun) {
    console.log(
      `[dry-run] Would renew CentOS Stream 10 pins from ${result.previousDigests.join(', ')} to ${result.resolvedDigest}.`,
    );
    return;
  }
  console.log(
    `Renewed CentOS Stream 10 pins from ${result.previousDigests.join(', ')} to ${result.resolvedDigest} (${result.updatedFiles.join(', ')}).`,
  );
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
