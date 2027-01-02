/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// check-flyway-migrations.js checks a pull request merged with the main of
// the moment it ran, and nothing re-runs it when main later gains a
// migration: a PR that went green before another PR took its version stays
// green and turns main red once it merges (#13742 — duplicate V31s reached
// main that way). This script runs against a checkout of main after every
// push that touches a migration, and on a schedule. It reads each open PR's
// changed paths from the API — no PR code is fetched — and sets a commit
// status on each PR head that adds a migration. A misplaced migration, a
// version collision or a new version at or below the newest one on main
// fails the check. A successful check names other open PRs claiming the same
// version. An incomplete file list yields an error unless the known files
// already prove a failure. Re-evaluate heads that carry the status to clear
// stale failures and skip posting unchanged verdicts.

import { appendFileSync, existsSync } from 'node:fs';
import { execFile, execFileSync } from 'node:child_process';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import {
  LOCATIONS,
  MIGRATION_SOURCES,
  compareMigrationVersions,
  isMigrationFile,
  isMigrationPath,
  migrationFiles,
  migrationVersion,
} from './flyway-migration-utils.js';

export const STATUS_CONTEXT =
  'Flyway migration version uniqueness (latest main)';

// GraphQL aborts a query after 10 s; 50 PRs with their file lists took ~5 s.
const PRS_QUERY = `query($owner: String!, $name: String!, $cursor: String) {
  repository(owner: $owner, name: $name) {
    pullRequests(states: OPEN, baseRefName: "main", first: 25, after: $cursor) {
      pageInfo { hasNextPage endCursor }
      nodes {
        number
        headRefOid
        changedFiles
        commits(last: 1) {
          nodes {
            commit {
              oid
              status {
                context(name: "${STATUS_CONTEXT}") { state description }
              }
            }
          }
        }
        files(first: 100) {
          pageInfo { hasNextPage endCursor }
          nodes { path changeType }
        }
      }
    }
  }
}`;

const FILES_QUERY = `query($owner: String!, $name: String!, $number: Int!, $cursor: String) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      files(first: 100, after: $cursor) {
        pageInfo { hasNextPage endCursor }
        nodes { path changeType }
      }
    }
  }
}`;

// Extra file pages per run, about four minutes of calls: a flood of huge PRs
// is reported as not checked instead of pushing every run past its timeout.
const FILE_PAGE_BUDGET = 100;

const versionOf = (file) => migrationVersion(path.posix.basename(file));

// The runner parses `::` and `##[` commands from the job log, and the names
// come from the PR.
const nameOf = (file) =>
  path.posix.basename(file).replace(/[^A-Za-z0-9._-]/g, '?');
const neutralize = (text) =>
  text.replace(/\s+/g, ' ').replace(/::/g, ';;').replace(/##\[/g, '##［');

// Migration-shaped files inside a watched module's source roots but outside
// the active Flyway locations (including the retired db/migration roots).
const isMisplaced = (modules, file) =>
  !isMigrationPath(modules, file) &&
  modules.some((module) =>
    MIGRATION_SOURCES.some(
      (source) =>
        file.startsWith(`${[module, ...source.root].join('/')}/`) &&
        isMigrationFile(path.posix.basename(file), source.suffix),
    ),
  );

// Repository-relative paths, the same shape as the API's PR file paths.
export function mainMigrations(root, modules) {
  for (const module of modules) {
    if (!existsSync(path.join(root, module))) {
      throw new Error(`${module}: no such Maven module directory`);
    }
  }
  const files = modules.flatMap((module) =>
    LOCATIONS.flatMap((location) =>
      migrationFiles(path.join(root, module, ...location.dir), location.suffix),
    ),
  );
  // An empty scan would let every claim pass.
  if (files.length === 0) {
    throw new Error(`found no migration under ${modules.join(', ')}`);
  }
  return files.map((file) =>
    path.relative(root, file).split(path.sep).join('/'),
  );
}

// Old PR heads still expose retired roots for the same classpath resources.
function normalizeMigrationPath(file, modules) {
  const currentModule = 'packages/managed-agent-server';
  if (!modules.includes(currentModule)) return file;
  return file
    .replace(
      /^packages\/sdk-java\/(?:managed-agent-server|runtime-broker)\/src\//,
      `${currentModule}/src/`,
    )
    .replace(
      /^packages\/managed-agent-server\/src\/main\/resources\/db\/managed-schema\//,
      `${currentModule}/persistence/src/main/resources/db/managed-schema/`,
    );
}

async function openPullRequests(repo, gh, modules, mainFiles) {
  const [owner, name] = repo.split('/');
  const publishedNames = new Set(
    mainFiles.map((file) => path.posix.basename(file)),
  );
  const query = async (text, variables) => {
    const args = ['api', 'graphql', '-f', `query=${text}`];
    for (const [key, value] of Object.entries({ owner, name, ...variables })) {
      if (value == null) continue;
      args.push(typeof value === 'number' ? '-F' : '-f', `${key}=${value}`);
    }
    return JSON.parse(await gh(args)).data.repository;
  };
  const prs = [];
  let exhausted = false;
  let budget = FILE_PAGE_BUDGET;
  async function readRenameSources(pr, files) {
    // GraphQL only names the destination. The REST file list supplies
    // the source, so an unrelated rename cannot hide a real collision.
    const pending = new Set(
      files
        .filter(
          (file) =>
            file.changeType === 'RENAMED' &&
            publishedNames.has(path.posix.basename(file.path)) &&
            isMigrationPath(
              modules,
              normalizeMigrationPath(file.path, modules),
            ),
        )
        .map((file) => file.path),
    );
    const movedFrom = [];
    if (!pending.size) return { files };
    try {
      const endpoint = `repos/${repo}/pulls/${pr.number}`;
      const pages = Math.ceil(Math.min(pr.changedFiles, 3000) / 100);
      for (let page = 1; pending.size && page <= pages; page += 1) {
        if (!budget) {
          exhausted = true;
          break;
        }
        budget -= 1;
        const renames = JSON.parse(
          await gh([
            'api',
            `${endpoint}/files?per_page=100&page=${page}`,
            '--jq',
            '[.[] | select(.status == "renamed") | [.filename, .previous_filename]]',
          ]),
        );
        for (const [dest, source] of renames) {
          if (
            source &&
            pending.delete(dest) &&
            path.posix.basename(source) === path.posix.basename(dest)
          ) {
            movedFrom.push({ path: source, changeType: 'DELETED' });
          }
        }
      }
      // REST lists the live PR. A push during paging invalidates this
      // snapshot; the next run will evaluate the new head.
      if (
        (await gh(['api', endpoint, '--jq', '.head.sha'])).trim() !==
        pr.headRefOid
      )
        return null;
      return {
        files: files.concat(movedFrom),
        missingRenameSource: pending.size > 0,
      };
    } catch {
      // Keep evaluating the other PRs if this file list is unavailable.
      return { files, missingRenameSource: true };
    }
  }

  let cursor = null;
  do {
    const page = (await query(PRS_QUERY, { cursor })).pullRequests;
    for (const pr of page.nodes) {
      const files = pr.files ? [...pr.files.nodes] : [];
      let next = pr.files?.pageInfo;
      let truncated = !pr.files;
      while (next?.hasNextPage && budget > 0) {
        budget -= 1;
        const more = (
          await query(FILES_QUERY, {
            number: pr.number,
            cursor: next.endCursor,
          })
        ).pullRequest?.files;
        if (!more) {
          truncated = true;
          break;
        }
        files.push(...more.nodes);
        next = more.pageInfo;
      }
      if (!truncated && next?.hasNextPage) exhausted = true;
      const renameInfo = await readRenameSources(pr, files);
      if (!renameInfo) continue;
      // The last commit has always been the head. If it ever is not, the
      // head reads as carrying no status and is written on every run.
      const head = pr.commits.nodes[0]?.commit;
      const current = head?.oid === pr.headRefOid && head.status?.context;
      prs.push({
        number: pr.number,
        sha: pr.headRefOid,
        // Past the page budget, or the API cut the file list short.
        incomplete: truncated || files.length < pr.changedFiles,
        current: current && {
          state: current.state.toLowerCase(),
          description: current.description,
        },
        ...renameInfo,
      });
    }
    cursor = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
  } while (cursor);
  return { prs, exhausted };
}

// One verdict per PR that adds a migration, whose file list is cut short, or
// whose head already carries this status — which may need clearing.
export function evaluate(modules, mainFiles, prs) {
  const onMain = new Set(mainFiles);
  const newestVersion = mainFiles
    .map(versionOf)
    .sort(compareMigrationVersions)
    .at(-1);
  const claims = prs.map((pr) => {
    const normalizedFiles = pr.files.map((file) => ({
      ...file,
      path: normalizeMigrationPath(file.path, modules),
    }));
    const touched = normalizedFiles.filter((file) =>
      isMigrationPath(modules, file.path),
    );
    const misplaced = [
      ...new Set(
        normalizedFiles
          .filter(
            (file) =>
              file.changeType !== 'DELETED' && isMisplaced(modules, file.path),
          )
          .map((file) => file.path),
      ),
    ];
    const deleted = new Set(
      touched
        .filter((file) => file.changeType === 'DELETED')
        .map((file) => file.path),
    );
    const kept = touched
      .filter((file) => file.changeType !== 'DELETED')
      .map((file) => file.path);
    const added = kept.filter((file) => !onMain.has(file));
    // A same-name deletion from main points to a move. Only the checkout
    // check can confirm that the contents are unchanged.
    const deletedPublishedNames = new Set(
      [...deleted]
        .filter((file) => onMain.has(file))
        .map((file) => path.posix.basename(file)),
    );
    const outOfOrder = [
      ...new Set(
        added
          .filter(
            (file) => !deletedPublishedNames.has(path.posix.basename(file)),
          )
          .map(versionOf),
      ),
    ].filter(
      (version) =>
        newestVersion !== undefined &&
        compareMigrationVersions(version, newestVersion) <= 0,
    );
    return {
      pr,
      // Remove explicit deletions and the confirmed sources of same-name moves.
      merged: [
        ...new Set([
          ...mainFiles.filter((file) => !deleted.has(file)),
          ...kept,
        ]),
      ],
      added,
      misplaced,
      outOfOrder,
    };
  });
  const claimedBy = new Map();
  for (const { pr, added } of claims) {
    for (const file of added) {
      const version = versionOf(file);
      claimedBy.set(version, [
        ...(claimedBy.get(version) ?? []),
        { number: pr.number, file },
      ]);
    }
  }
  return claims
    .filter(
      ({ pr, added, misplaced }) =>
        pr.incomplete || pr.current || added.length > 0 || misplaced.length > 0,
    )
    .map(({ pr, merged, added, misplaced, outOfOrder }) => {
      const versions = [...new Set(added.map(versionOf))];
      return {
        number: pr.number,
        sha: pr.sha,
        incomplete: pr.incomplete,
        current: pr.current,
        misplaced,
        missingRenameSource: pr.missingRenameSource,
        outOfOrder,
        newestVersion,
        collisions: versions
          .map((version) => ({
            version,
            files: merged.filter((file) => versionOf(file) === version),
          }))
          .filter(({ files }) => files.length > 1),
        // The same path added by two PRs (a stacked or cherry-picked commit)
        // is one file once both land, not a collision.
        shared: versions
          .map((version) => ({
            version,
            prs: [
              ...new Set(
                claimedBy
                  .get(version)
                  .filter(
                    (claim) =>
                      claim.number !== pr.number && !added.includes(claim.file),
                  )
                  .map((claim) => claim.number),
              ),
            ],
          }))
          .filter(({ prs }) => prs.length > 0),
      };
    });
}

// A status description is plain text of at most 140 characters. It leaves
// out main's commit so that an unchanged verdict reads the same on every run.
function statusFor(verdict) {
  let state;
  let text;
  if (verdict.missingRenameSource) {
    state = 'error';
    text = 'Could not verify a renamed migration source against main';
  } else if (verdict.collisions.length > 0) {
    state = 'failure';
    text = `Version collision when merged into main: ${verdict.collisions
      .map(
        ({ version, files }) =>
          `V${version} = ${files.map(nameOf).join(' + ')}`,
      )
      .join('; ')}`;
    if (verdict.misplaced.length > 0) {
      text += `; outside db/managed-schema: ${verdict.misplaced
        .map(nameOf)
        .join(', ')}`;
    }
  } else if (verdict.misplaced.length > 0) {
    state = 'failure';
    text = `Migration outside db/managed-schema: ${verdict.misplaced
      .map(nameOf)
      .join(', ')}`;
  } else if (verdict.outOfOrder.length > 0) {
    state = 'failure';
    text = `Out of order when merged into main: ${verdict.outOfOrder
      .map((version) => `V${version} is not above V${verdict.newestVersion}`)
      .join('; ')} (newest on main)`;
  } else if (verdict.incomplete) {
    state = 'error';
    text = 'Could not list every changed file, so not checked against main';
  } else {
    state = 'success';
    text = 'No collision with main';
    if (verdict.shared.length > 0) {
      text += `; also claimed by open PRs: ${verdict.shared
        .map(
          ({ version, prs }) =>
            `V${version} ${prs.map((number) => `#${number}`).join(' ')}`,
        )
        .join('; ')}`;
    }
  }
  return {
    state,
    description: text.length > 140 ? `${text.slice(0, 137)}...` : text,
  };
}

export async function run({
  root,
  modules,
  repo,
  mainSha,
  targetUrl,
  dryRun,
  gh,
}) {
  const mainFiles = mainMigrations(root, modules);
  const { prs, exhausted } = await openPullRequests(
    repo,
    gh,
    modules,
    mainFiles,
  );
  const verdicts = evaluate(modules, mainFiles, prs);
  const lines = [
    `### Flyway versions of open PRs against main@${mainSha.slice(0, 7)}`,
    '',
  ];
  if (exhausted) {
    lines.push(
      `Read ${FILE_PAGE_BUDGET} extra file pages, the budget; PRs past it are reported as not checked.`,
      '',
    );
  }
  if (verdicts.length === 0) {
    lines.push('No open pull request against main adds a migration.');
  }
  let failed = 0;
  for (const verdict of verdicts) {
    const { state, description } = statusFor(verdict);
    const unchanged =
      verdict.current?.state === state &&
      verdict.current.description === description;
    lines.push(
      `- #${verdict.number} ${state}: ${description}${unchanged ? ' (unchanged)' : ''}`,
    );
    if (dryRun || unchanged) continue;
    try {
      await gh([
        'api',
        '--method',
        'POST',
        `repos/${repo}/statuses/${verdict.sha}`,
        '-f',
        `state=${state}`,
        '-f',
        `context=${STATUS_CONTEXT}`,
        '-f',
        `description=${description}`,
        ...(targetUrl ? ['-f', `target_url=${targetUrl}`] : []),
      ]);
    } catch (error) {
      failed += 1;
      lines.push(`  - could not set the status: ${neutralize(error.message)}`);
    }
  }
  return { lines, failed };
}

const execFileAsync = promisify(execFile);

async function gh(args) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      const { stdout } = await execFileAsync('gh', args, {
        maxBuffer: 64 * 1024 * 1024,
      });
      return stdout;
    } catch (error) {
      if (attempt === 3) {
        throw new Error(error.stderr?.trim() || error.message);
      }
      await new Promise((resolve) => setTimeout(resolve, attempt * 2000));
    }
  }
}

async function main() {
  const args = process.argv.slice(2);
  const modules = [
    ...new Set(
      args
        .filter((arg) => arg !== '--dry-run')
        .map((arg) => path.posix.normalize(arg).replace(/\/+$/, '')),
    ),
  ];
  const {
    GITHUB_REPOSITORY: repo,
    GITHUB_SERVER_URL: server,
    GITHUB_RUN_ID: runId,
  } = process.env;
  if (modules.length === 0 || !repo) {
    console.error(
      'usage: GITHUB_REPOSITORY=<owner/name> node scripts/check-flyway-open-prs.js ' +
        '[--dry-run] <maven-module-dir>...  (run from a checkout of main)',
    );
    process.exit(2);
  }
  const { lines, failed } = await run({
    root: '.',
    modules,
    repo,
    mainSha: execFileSync('git', ['rev-parse', 'HEAD'], {
      encoding: 'utf8',
    }).trim(),
    targetUrl: server && runId && `${server}/${repo}/actions/runs/${runId}`,
    dryRun: args.includes('--dry-run'),
    gh,
  });
  const report = `${lines.join('\n')}\n`;
  process.stdout.write(report);
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, report);
  }
  process.exitCode = failed > 0 ? 1 : 0;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(neutralize(error.message));
    process.exitCode = 1;
  });
}
