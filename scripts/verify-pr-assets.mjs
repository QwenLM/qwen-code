/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

function githubApi(deadline) {
  return (method, endpoint, payload) => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error('Screenshot upload timed out');
    const args = [
      'api',
      '--hostname',
      'github.com',
      '--method',
      method,
      endpoint,
    ];
    if (payload) args.push('--input', '-');
    try {
      return JSON.parse(
        execFileSync('gh', args, {
          input: payload ? JSON.stringify(payload) : undefined,
          encoding: 'utf8',
          timeout: Math.min(20_000, remaining),
          stdio: ['pipe', 'pipe', 'pipe'],
          maxBuffer: 8 * 1024 * 1024,
        }),
      );
    } catch (error) {
      const detail = String(error.stderr || error.message).trim();
      const failure = new Error(`${method} ${endpoint}: ${detail}`);
      failure.status = Number(detail.match(/HTTP (\d{3})/)?.[1]);
      throw failure;
    }
  };
}

const DEFAULT_MAX_FILES = 8;
const MAX_ALLOWED_FILES = 26;
const DEFAULT_MAX_BYTES = 2 * 1024 * 1024;
const MAX_ALLOWED_BYTES = 3 * 1024 * 1024;
const PNG_MAGIC = '89504e470d0a1a0a';
const GIF_MAGICS = new Set(['474946383961', '474946383761']);

function parsePositiveCap(raw, fallback, ceiling, flagName) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > ceiling) {
    throw new Error(
      `${flagName} must be an integer between 1 and ${ceiling}`,
    );
  }
  return value;
}

export function publishAssets(
  {
    repo,
    branch,
    prefix,
    files,
    reviewedRepo,
    allowGif = false,
    maxFiles = DEFAULT_MAX_FILES,
    maxBytes = DEFAULT_MAX_BYTES,
  },
  api = githubApi(Date.now() + 240_000),
) {
  const fileCap = parsePositiveCap(
    maxFiles,
    DEFAULT_MAX_FILES,
    MAX_ALLOWED_FILES,
    '--max-files',
  );
  const byteCap = parsePositiveCap(
    maxBytes,
    DEFAULT_MAX_BYTES,
    MAX_ALLOWED_BYTES,
    '--max-bytes',
  );
  if (
    !/^[\w.-]+\/[\w.-]+$/.test(repo || '') ||
    [reviewedRepo, 'QwenLM/qwen-code'].some(
      (source) => source && source.toLowerCase() === repo.toLowerCase(),
    )
  ) {
    throw new Error(
      'Set QWEN_VERIFY_ASSETS_REPO to a dedicated external assets repository',
    );
  }
  for (const value of [branch, prefix]) {
    if (
      !/^[\w-][\w./-]*$/.test(value || '') ||
      value.includes('..') ||
      value
        .split('/')
        .some(
          (part) =>
            !part ||
            part.startsWith('.') ||
            part.endsWith('.') ||
            part.endsWith('.lock'),
        )
    )
      throw new Error('Invalid assets branch or path prefix');
  }
  if (!files.length || files.length > fileCap)
    throw new Error(
      `Expected 1–${fileCap} ${allowGif ? 'PNG/GIF' : 'PNG'} images`,
    );
  const namePattern = allowGif
    ? /^[a-zA-Z0-9_-][a-zA-Z0-9._-]{0,75}\.(?:png|gif)$/
    : /^[a-zA-Z0-9_-][a-zA-Z0-9._-]{0,75}\.png$/;
  const names = new Set();
  const images = files.map((file) => {
    const name = basename(file);
    const stat = lstatSync(file);
    if (
      !namePattern.test(name) ||
      names.has(name) ||
      !stat.isFile() ||
      stat.size > byteCap
    ) {
      throw new Error(
        `Images must be unique regular ${allowGif ? 'PNG/GIF' : 'PNG'} files, at most ${byteCap} bytes each`,
      );
    }
    const data = readFileSync(file);
    if (name.endsWith('.gif')) {
      if (!GIF_MAGICS.has(data.subarray(0, 6).toString('hex'))) {
        throw new Error(`Invalid GIF: ${name}`);
      }
    } else if (data.subarray(0, 8).toString('hex') !== PNG_MAGIC) {
      throw new Error(`Invalid PNG: ${name}`);
    }
    names.add(name);
    return { name, content: data.toString('base64') };
  });
  const root = `repos/${repo}`;
  const metadata = api('GET', root);
  if (metadata.private !== false)
    throw new Error('Assets repository must be public');
  if (metadata.permissions?.push === false)
    throw new Error('Token cannot write to assets repository');
  if (branch === metadata.default_branch)
    throw new Error('Use a dedicated assets branch, not the default branch');
  const ref = `${root}/git/ref/heads/${branch}`;
  try {
    api('GET', ref);
  } catch (error) {
    if (error.status !== 404) throw error;
    const base = api('GET', `${root}/git/ref/heads/${metadata.default_branch}`);
    try {
      api('POST', `${root}/git/refs`, {
        ref: `refs/heads/${branch}`,
        sha: base.object.sha,
      });
    } catch (createError) {
      if (createError.status !== 422) throw createError;
      api('GET', ref);
    }
  }
  let commit;
  for (const { name, content } of images) {
    const endpoint = `${root}/contents/${prefix}/${name}`;
    for (let attempt = 0; attempt < 3; attempt++) {
      let sha;
      try {
        sha = api('GET', `${endpoint}?ref=${encodeURIComponent(branch)}`).sha;
      } catch (error) {
        if (error.status !== 404) throw error;
      }
      try {
        const result = api('PUT', endpoint, {
          message: `ci: publish verification evidence (${prefix})\n\nCo-authored-by: Qwen-Coder <qwen-coder@alibabacloud.com>`,
          branch,
          content,
          ...(sha ? { sha } : {}),
        });
        commit = result.commit.sha;
        break;
      } catch (error) {
        if (attempt === 2 || ![409, 422].includes(error.status)) throw error;
      }
    }
  }
  if (!/^[a-f0-9]{40}$/.test(commit || ''))
    throw new Error('Missing uploaded commit SHA');
  return `https://raw.githubusercontent.com/${repo}/${commit}/${prefix}`;
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  try {
    const { values, positionals } = parseArgs({
      options: {
        'assets-repo': { type: 'string' },
        'assets-branch': { type: 'string' },
        'reviewed-repo': { type: 'string' },
        prefix: { type: 'string' },
        'allow-gif': { type: 'boolean', default: false },
        'max-files': { type: 'string' },
        'max-bytes': { type: 'string' },
      },
      allowPositionals: true,
    });
    console.log(
      publishAssets({
        repo: (
          values['assets-repo'] ||
          process.env.QWEN_VERIFY_ASSETS_REPO ||
          ''
        ).trim(),
        branch: (
          values['assets-branch'] ||
          process.env.QWEN_VERIFY_ASSETS_BRANCH ||
          'pr-assets'
        ).trim(),
        reviewedRepo: values['reviewed-repo'] || process.env.GITHUB_REPOSITORY,
        prefix: values.prefix,
        files: positionals,
        allowGif: values['allow-gif'],
        maxFiles: values['max-files'],
        maxBytes: values['max-bytes'],
      }),
    );
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
