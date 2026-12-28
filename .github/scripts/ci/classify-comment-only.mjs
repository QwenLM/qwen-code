/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { isCommentOnlyChange } from './comment-only-diff.mjs';

const query = `query($owner: String!, $name: String!, $path: String!, $base: GitObjectID!, $ancestor: GitObjectID!, $head: GitObjectID!) {
  repository(owner: $owner, name: $name) {
    base: object(oid: $base) { ... on Commit { file(path: $path) { mode oid } } }
    before: object(oid: $ancestor) { ...snapshot }
    after: object(oid: $head) { ...snapshot }
  }
}
fragment snapshot on Commit {
  file(path: $path) {
    mode oid path
    object { ... on Blob { isBinary isTruncated byteSize text } }
  }
}`;

function readSnapshots(variables, timeout) {
  const response = JSON.parse(
    execFileSync('gh', ['api', 'graphql', '--input', '-'], {
      input: JSON.stringify({ query, variables }),
      encoding: 'utf8',
      timeout,
      maxBuffer: 8 * 1024 * 1024,
      stdio: ['pipe', 'pipe', 'ignore'],
    }),
  );
  if (response.errors?.length) throw new Error('Incomplete snapshot query');
  return response.data.repository;
}

function validPath(path) {
  return (
    typeof path === 'string' &&
    !path.includes('\\') &&
    path.split('/').every((part) => part && part !== '.' && part !== '..')
  );
}

function completeText(file, path) {
  const blob = file?.object;
  return (
    file?.path === path &&
    /^[0-9a-f]{40}$/.test(file.oid) &&
    blob?.isBinary === false &&
    blob.isTruncated === false &&
    typeof blob.text === 'string' &&
    !blob.text.includes('\uFFFD') &&
    Buffer.byteLength(blob.text) === blob.byteSize
  );
}

export async function classifyCommentOnly(files, env, read = readSnapshots) {
  const { SCOPE_BASE: base, SCOPE_HEAD: head, MERGE_BASE: ancestor } = env;
  if (
    ![base, head, ancestor].every((sha) => /^[0-9a-f]{40}$/.test(sha)) ||
    !Array.isArray(files) ||
    files.length !== Number(env.PR_CHANGED_FILES) ||
    files.some(
      (file) =>
        !validPath(file?.filename) ||
        (file.status === 'renamed' && !validPath(file.previous_filename)),
    )
  ) {
    return false;
  }

  const [owner, name] = env.GITHUB_REPOSITORY.split('/');
  const deadline = Date.now() + 20_000;
  const result = await isCommentOnlyChange(files, (entry) => {
    const { filename: path, sha, patch } = entry;
    // Reject ordinary code changes before fetching blobs. A hunk can never
    // prove eligibility, since it omits the surrounding lexical context.
    if (typeof patch !== 'string' || !/^[+-].*(?:\/\/|\*)/m.test(patch)) {
      return null;
    }
    const timeout = deadline - Date.now();
    if (timeout <= 0 || !/^[0-9a-f]{40}$/.test(sha)) return null;
    const snapshots = read(
      { owner, name, path, base, ancestor, head },
      timeout,
    );
    const tip = snapshots.base?.file;
    const before = snapshots.before?.file;
    const after = snapshots.after?.file;
    // A change on main to the same file could change the lexical context
    // of the PR when the lint and test jobs merge the latest base.
    if (
      !completeText(before, path) ||
      !completeText(after, path) ||
      ![0o100644, 0o100755].includes(before.mode) ||
      tip?.mode !== before.mode ||
      after.mode !== before.mode ||
      tip.oid !== before.oid ||
      after.oid !== sha ||
      before.oid === after.oid
    ) {
      return null;
    }
    return { before: before.object.text, after: after.object.text };
  });
  return result.commentOnly;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const files = JSON.parse(readFileSync(0, 'utf8'));
  console.log(await classifyCommentOnly(files, process.env));
}
