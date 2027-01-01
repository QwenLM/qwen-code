/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFile, execFileSync } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  STATUS_CONTEXT,
  evaluate,
  mainMigrations,
  run,
} from '../check-flyway-open-prs.js';

const script = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  'check-flyway-open-prs.js',
);
const SERVER = 'packages/managed-agent-server';
const SDK = 'packages/sdk-java/qwencode';
const MODULES = [SERVER, SDK];
const sql = (name, module = SERVER) =>
  module === SERVER
    ? `${module}/persistence/src/main/resources/db/managed-schema/${name}`
    : `${module}/src/main/resources/db/managed-schema/${name}`;
const unprefixedSql = (name, module = SERVER) =>
  `${module}/src/main/resources/db/managed-schema/${name}`;
const retiredSql = (name, module = SERVER) =>
  module === SERVER
    ? `${module}/persistence/src/main/resources/db/migration/${name}`
    : `${module}/src/main/resources/db/migration/${name}`;
const retiredJava = (name, module = SERVER) =>
  module === SERVER
    ? `${module}/persistence/src/main/java/db/migration/${name}`
    : `${module}/src/main/java/db/migration/${name}`;
const MAIN_SHA = 'fbde5cf0'.padEnd(40, '0');

let root;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'check-flyway-open-prs-'));
  onMain(sql('V1__core.sql'), sql('V53__workspace_roles.sql'));
  mkdirSync(join(root, SDK), { recursive: true });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function onMain(...files) {
  for (const file of files) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), '');
  }
}

// An open PR as the API lists it: every path ADDED unless given as
// [path, changeType, previousPath]. Only REST exposes the previous path.
// `current` is the status its last commit carries, and
// `currentOid` that commit when it is not the head.
const pr = (number, files, extra = {}) => ({
  number,
  headRefOid: String(number).padEnd(40, 'a'),
  files: files.map((file) =>
    Array.isArray(file)
      ? { path: file[0], changeType: file[1], previousPath: file[2] }
      : { path: file, changeType: 'ADDED' },
  ),
  ...extra,
});

// A fake `gh` serving the PR list two PRs per page and each PR's files two
// per page, so both cursors are exercised, and recording every call.
function fakeGh(prs, { failPost = [], graphqlError } = {}) {
  const calls = [];
  const flags = (args) => {
    const out = {};
    for (let i = 0; i < args.length; i += 1) {
      if (args[i] === '-f' || args[i] === '-F') {
        const [key, ...value] = args[i + 1].split('=');
        out[key] = { value: value.join('='), typed: args[i] === '-F' };
      }
    }
    return out;
  };
  const filePage = (files, cursor) => {
    const start = Number(cursor ?? 0);
    const end = start + 2;
    return {
      pageInfo: { hasNextPage: end < files.length, endCursor: String(end) },
      nodes: files
        .slice(start, end)
        .map(({ path, changeType }) => ({ path, changeType })),
    };
  };
  const gh = async (args) => {
    calls.push(args);
    const f = flags(args);
    if (args[1] === 'graphql') {
      if (graphqlError) throw new Error(graphqlError);
      expect(f.owner.value).toBe('QwenLM');
      expect(f.name.value).toBe('qwen-code');
      if (f.query.value.includes('pullRequests(')) {
        expect(f.query.value).toContain('states: OPEN, baseRefName: "main"');
        // The last commit is the head; the fake serves `current` for it.
        expect(f.query.value).toContain('commits(last: 1)');
        expect(f.query.value).toContain(`context(name: "${STATUS_CONTEXT}")`);
        const start = Number(f.cursor?.value ?? 0);
        const end = start + 2;
        return JSON.stringify({
          data: {
            repository: {
              pullRequests: {
                pageInfo: {
                  hasNextPage: end < prs.length,
                  endCursor: String(end),
                },
                nodes: prs.slice(start, end).map((p) => ({
                  number: p.number,
                  headRefOid: p.headRefOid,
                  changedFiles:
                    p.changedFiles ?? (p.files === null ? 0 : p.files.length),
                  commits: {
                    nodes: [
                      {
                        commit: {
                          oid: p.currentOid ?? p.headRefOid,
                          status: p.current ? { context: p.current } : null,
                        },
                      },
                    ],
                  },
                  files: p.files === null ? null : filePage(p.files),
                })),
              },
            },
          },
        });
      }
      // GraphQL rejects a string where the query declares Int!.
      expect(f.number.typed).toBe(true);
      const target = prs.find((p) => p.number === Number(f.number.value));
      if (
        target.filesNullFrom !== undefined &&
        Number(f.cursor.value) >= target.filesNullFrom
      ) {
        return JSON.stringify({
          data: { repository: { pullRequest: { files: null } } },
        });
      }
      return JSON.stringify({
        data: {
          repository: {
            pullRequest: { files: filePage(target.files, f.cursor.value) },
          },
        },
      });
    }
    if (args[1]?.includes('/pulls/')) {
      const [, number, page] =
        /\/pulls\/(\d+)(?:\/files\?per_page=100&page=(\d+))?$/.exec(args[1]);
      const target = prs.find((p) => p.number === Number(number));
      if (!page) return target.restHead ?? target.headRefOid;
      if (target.restError) throw new Error(target.restError);
      return JSON.stringify(
        target.files
          .slice((Number(page) - 1) * 100, Number(page) * 100)
          .filter((file) => file.changeType === 'RENAMED')
          .map((file) => [file.path, file.previousPath]),
      );
    }
    const sha = args[3].split('/').pop();
    if (failPost.includes(sha)) {
      throw new Error('HTTP 422: No commit found\n::error::forged ##[group]x');
    }
    return '{}';
  };
  const posts = () =>
    calls
      .filter((args) => args[1] === '--method' && args[2] === 'POST')
      .map((args) => {
        const f = flags(args);
        return {
          path: args[3],
          state: f.state.value,
          context: f.context.value,
          description: f.description.value,
          targetUrl: f.target_url?.value,
        };
      });
  return { gh, calls, posts };
}

async function check(prs, options = {}) {
  const fake = fakeGh(prs, options);
  const result = await run({
    root,
    modules: MODULES,
    repo: 'QwenLM/qwen-code',
    mainSha: MAIN_SHA,
    targetUrl: 'https://github.com/QwenLM/qwen-code/actions/runs/1',
    dryRun: options.dryRun ?? false,
    gh: fake.gh,
  });
  const byPr = Object.fromEntries(
    fake
      .posts()
      .map((post) => [Number(post.path.split('/').pop().slice(0, 5)), post]),
  );
  return { ...result, posts: fake.posts(), byPr, calls: fake.calls };
}

describe('check-flyway-open-prs', () => {
  it('ordering rejects a unique lower version across Maven modules', async () => {
    onMain(sql('V64__published.sql', SDK));
    const { byPr } = await check([pr(10001, [sql('V58__new.sql')])]);
    expect(byPr[10001]).toMatchObject({
      state: 'failure',
      description:
        'Out of order when merged into main: V58 is not above V64 (newest on main)',
    });
  });

  it('ordering turns a previously successful PR red when main advances past it', async () => {
    onMain(
      sql('V64__published.sql', SDK),
      retiredSql('V99__legacy.sql'),
      retiredJava('V100__legacy.java'),
    );
    const first = await check([pr(10001, [sql('V65__new.sql')])]);
    expect(first.byPr[10001].state).toBe('success');
    onMain(sql('V66__newer.sql', SDK));
    const { byPr, posts } = await check([
      pr(10001, [sql('V65__new.sql')], {
        current: {
          state: 'SUCCESS',
          description: first.byPr[10001].description,
        },
      }),
    ]);
    expect(posts).toHaveLength(1);
    expect(byPr[10001]).toMatchObject({
      state: 'failure',
      description:
        'Out of order when merged into main: V65 is not above V66 (newest on main)',
    });
  });

  it('ordering rejects a known lower version even when the file list is incomplete', async () => {
    const { byPr } = await check([
      pr(10001, [sql('V52__new.sql')], { changedFiles: 3001 }),
    ]);
    expect(byPr[10001]).toMatchObject({
      state: 'failure',
      description:
        'Out of order when merged into main: V52 is not above V53 (newest on main)',
    });
  });

  it('ordering permits moving a published migration with the same name', async () => {
    const { byPr } = await check([
      pr(10001, [
        [sql('V53__workspace_roles.sql'), 'DELETED'],
        sql('archive/V53__workspace_roles.sql'),
      ]),
    ]);
    expect(byPr[10001]).toMatchObject({
      state: 'success',
      description: 'No collision with main',
    });
  });

  it('ordering rejects a move whose deleted path is absent from main', async () => {
    const { byPr } = await check([
      pr(10001, [
        [sql('V52__unpublished.sql'), 'DELETED'],
        sql('archive/V52__unpublished.sql'),
      ]),
    ]);
    expect(byPr[10001]).toMatchObject({
      state: 'failure',
      description:
        'Out of order when merged into main: V52 is not above V53 (newest on main)',
    });
  });

  it('recognizes a single RENAMED migration by its published source path', async () => {
    const source = sql('V53__workspace_roles.sql');
    const dest = sql('archive/V53__workspace_roles.sql');
    const { byPr } = await check([
      pr(10001, [[dest, 'RENAMED', source]]),
      pr(10002, [[dest, 'RENAMED', 'fixtures/V53__workspace_roles.sql']]),
      pr(10003, [dest]),
    ]);
    expect(byPr[10001]).toMatchObject({
      state: 'success',
      description: 'No collision with main',
    });
    expect(byPr[10002].description).toContain('Version collision');
    expect(byPr[10003].description).toContain('Version collision');
  });

  it('reads later REST pages only for a relevant migration rename', async () => {
    const source = sql('V53__workspace_roles.sql');
    const files = Array.from({ length: 100 }, (_, i) => `docs/${i}.md`);
    const { byPr, calls } = await check([
      pr(10001, [
        ...files,
        [sql('archive/V53__workspace_roles.sql'), 'RENAMED', source],
      ]),
      pr(10002, [['docs/V53__workspace_roles.sql', 'RENAMED', source]]),
    ]);
    expect(byPr[10001].state).toBe('success');
    expect(
      calls.some(([, url]) => url.endsWith('/10001/files?per_page=100&page=2')),
    ).toBe(true);
    expect(calls.some(([, url]) => url.includes('/pulls/10002'))).toBe(false);
  });

  it('reports unavailable rename metadata per PR and skips a superseded head', async () => {
    const source = sql('V53__workspace_roles.sql');
    const dest = sql('archive/V53__workspace_roles.sql');
    const move = [dest, 'RENAMED', source];
    const { byPr } = await check([
      pr(10001, [[dest, 'RENAMED']]),
      pr(10002, [move], { restError: 'HTTP 503' }),
      pr(10003, [move], { restHead: 'b'.repeat(40) }),
      pr(10004, [move]),
    ]);
    expect(byPr[10001].state).toBe('error');
    expect(byPr[10002].state).toBe('error');
    expect(byPr[10003]).toBeUndefined();
    expect(byPr[10004].state).toBe('success');
  });

  it('fails a PR whose version main took after its own check passed', async () => {
    const { posts, failed, lines } = await check([
      pr(13325, ['README.md', sql('V53__session_index.sql')]),
    ]);
    expect(failed).toBe(0);
    expect(posts).toEqual([
      {
        path: `repos/QwenLM/qwen-code/statuses/${pr(13325, []).headRefOid}`,
        state: 'failure',
        context: STATUS_CONTEXT,
        description:
          'Version collision when merged into main: V53 = V53__workspace_roles.sql + V53__session_index.sql',
        targetUrl: 'https://github.com/QwenLM/qwen-code/actions/runs/1',
      },
    ]);
    expect(lines[0]).toBe(
      '### Flyway versions of open PRs against main@fbde5cf',
    );
  });

  it.each([
    'packages/sdk-java/managed-agent-server',
    'packages/sdk-java/runtime-broker',
    SERVER,
  ])(
    'compares historical managed-schema paths from %s against the persistence location',
    async (previous) => {
      const { byPr } = await check([
        pr(20001, [unprefixedSql('V53__collision.sql', previous)]),
        pr(20002, [unprefixedSql('V53__workspace_roles.sql', previous)]),
        pr(20003, [
          [unprefixedSql('V53__workspace_roles.sql', previous), 'DELETED'],
          sql('V53__replacement.sql'),
        ]),
      ]);
      expect(byPr[20001].state).toBe('failure');
      expect(byPr[20001].description).toContain('V53__workspace_roles.sql');
      expect(byPr[20002]).toBeUndefined();
      expect(byPr[20003]).toMatchObject({
        state: 'failure',
        description:
          'Out of order when merged into main: V53 is not above V53 (newest on main)',
      });
    },
  );

  it('rejects migrations placed in retired db/migration roots without claiming versions', async () => {
    const { byPr } = await check([
      pr(20001, [retiredSql('V54__legacy_persistence.sql')]),
      pr(20002, [`${SERVER}/src/main/resources/db/migration/V54__legacy.SQL`]),
      pr(20003, [retiredJava('V54__legacy_persistence.java')]),
      pr(20004, [`${SERVER}/src/main/java/db/migration/V54__legacy.JAVA`]),
      pr(20005, [
        'packages/sdk-java/runtime-broker/src/main/resources/db/migration/V54__hist.sql',
      ]),
      // A valid PR claiming V54 must not be polluted by misplaced strays above.
      pr(20006, [sql('V54__valid.sql')]),
      // A PR with both a valid free migration and a stray fails on the stray.
      pr(20007, [sql('V56__valid.sql'), retiredSql('V57__stray.sql')]),
      // A PR with both a collision and a stray reports both in its failure.
      pr(20008, [sql('V53__dup.sql'), retiredJava('V58__stray.java')]),
    ]);
    for (const number of [20001, 20002, 20003, 20004, 20005, 20007]) {
      expect(byPr[number].state, String(number)).toBe('failure');
      expect(byPr[number].description, String(number)).toContain(
        'Migration outside db/managed-schema:',
      );
    }
    expect(byPr[20006]).toMatchObject({
      state: 'success',
      description: 'No collision with main',
    });
    expect(byPr[20008].state).toBe('failure');
    expect(byPr[20008].description).toContain(
      'Version collision when merged into main: V53',
    );
    expect(byPr[20008].description).toContain(
      'outside db/managed-schema: V58__stray.java',
    );
  });

  it('treats a sibling of a watched location as outside it', async () => {
    // The location prefix keeps its trailing slash, so a directory whose name
    // merely extends a watched location is outside it, while a subdirectory of
    // the location is inside it — Flyway scans those too.
    const { byPr } = await check([
      pr(20001, [
        sql('V59__sibling.sql').replace(
          '/managed-schema/',
          '/managed-schema-new/',
        ),
      ]),
      pr(20002, [sql('archive/V60__nested.sql')]),
    ]);
    expect(byPr[20001]).toMatchObject({
      state: 'failure',
      description: 'Migration outside db/managed-schema: V59__sibling.sql',
    });
    expect(byPr[20002]).toMatchObject({
      state: 'success',
      description: 'No collision with main',
    });
  });

  it('clears a previous misplaced-migration failure once the stray file is removed', async () => {
    const { byPr } = await check([
      pr(20001, [[retiredSql('V54__legacy.sql'), 'DELETED']], {
        current: {
          state: 'FAILURE',
          description: 'Migration outside db/managed-schema: V54__legacy.sql',
        },
      }),
    ]);
    expect(byPr[20001]).toMatchObject({
      state: 'success',
      description: 'No collision with main',
    });
  });

  it('passes a free version and names every other open PR claiming it', async () => {
    const { byPr } = await check([
      pr(13530, [sql('V55__agent_definition.sql')]),
      pr(13545, [sql('V55__backfill.sql', SDK)]),
      pr(13642, [sql('V0055__retention.sql')]),
      pr(13654, [sql('V56__async_verification.sql')]),
    ]);
    expect(byPr[13530]).toMatchObject({
      state: 'success',
      description:
        'No collision with main; also claimed by open PRs: V55 #13545 #13642',
    });
    expect(byPr[13642].description).toContain('V55 #13530 #13545');
    expect(byPr[13654]).toMatchObject({
      state: 'success',
      description: 'No collision with main',
    });
  });

  it('applies Flyway version rules: leading zeros, trailing .0, case-insensitive suffix, subdirectories', async () => {
    const { byPr } = await check([
      pr(10001, [sql('V053__zero_padded.sql')]),
      pr(10002, [sql('V1_0__trailing_zero.sql')]),
      pr(10003, [sql('archive/V53__nested.SQL')]),
      pr(10004, [sql('V53__other_module.sql', SDK)]),
    ]);
    for (const number of [10001, 10002, 10003, 10004]) {
      expect(byPr[number].state, String(number)).toBe('failure');
    }
    expect(byPr[10002].description).toContain(
      'V1 = V1__core.sql + V1_0__trailing_zero.sql',
    );
  });

  it('ignores paths outside watched source roots, and names that claim no version', async () => {
    const { posts } = await check([
      pr(10001, [
        'packages/managed-agent-server/verification/src/test/resources/db/migration/V53__fixture.sql',
        sql('V53__client.sql', 'packages/sdk-java/client'),
        sql('R__repeatable_view.sql'),
        sql('V53__wrong_suffix.java'),
        retiredJava('V53__wrong_suffix.sql'),
        sql('README.md'),
      ]),
    ]);
    expect(posts).toEqual([]);
  });

  it('treats a path main or another PR already adds as the same file, not a collision', async () => {
    // A commit that already landed (cherry-picked) and a stacked PR carrying
    // its parent's migration: each is one file once both land.
    const { byPr, posts } = await check([
      pr(10001, [
        sql('V53__workspace_roles.sql'),
        [sql('V1__core.sql'), 'MODIFIED'],
      ]),
      pr(10002, [sql('V60__parent.sql')]),
      pr(10003, [sql('V60__parent.sql'), sql('V61__child.sql')]),
    ]);
    expect(posts.map((post) => post.path.split('/').pop().slice(0, 5))).toEqual(
      ['10002', '10003'],
    );
    expect(byPr[10002].description).toBe('No collision with main');
    expect(byPr[10003].description).toBe('No collision with main');
  });

  it('ordering rejects reusing a deleted published version, and still fails collisions', async () => {
    const { byPr } = await check([
      pr(10001, [
        [sql('V53__workspace_roles.sql'), 'DELETED'],
        sql('V53__replacement.sql'),
      ]),
      pr(10002, [
        sql('V70__a.sql'),
        sql('V70__b.sql', SDK),
        // A main file the PR edits is still one file in the merge result.
        [sql('V53__workspace_roles.sql'), 'MODIFIED'],
        sql('V53__c.sql'),
      ]),
    ]);
    expect(byPr[10001]).toMatchObject({
      state: 'failure',
      description:
        'Out of order when merged into main: V53 is not above V53 (newest on main)',
    });
    expect(byPr[10002]).toMatchObject({
      state: 'failure',
      description:
        'Version collision when merged into main: V70 = V70__a.sql + V70__b.sql; V53 = V53__workspace_roles.sql + V53__c.sql',
    });
  });

  it('counts a renamed migration at its new path, and its old path still on main', async () => {
    // The API names only the new path. Renumbering main's V53 to a free
    // version passes; renaming it within V53 over-reports a collision with
    // the old path, which is the safe direction.
    const { byPr } = await check([
      pr(10001, [[sql('V60__workspace_roles.sql'), 'RENAMED']]),
      pr(10002, [[sql('V53__workspace_roles_v2.sql'), 'RENAMED']]),
    ]);
    expect(byPr[10001]).toMatchObject({
      state: 'success',
      description: 'No collision with main',
    });
    expect(byPr[10002].state).toBe('failure');
  });

  it("reads a migration listed past the first page of a PR's files", async () => {
    const { byPr, calls } = await check([
      pr(10001, ['a.md', 'b.md', 'c.md', 'd.md', sql('V53__late.sql')]),
    ]);
    expect(byPr[10001].state).toBe('failure');
    expect(calls.filter((args) => args[1] === 'graphql')).toHaveLength(3);
  });

  it('reports a PR whose file list the API cut short instead of passing it', async () => {
    const { byPr } = await check([
      pr(10001, ['a.md'], { changedFiles: 3001 }),
      pr(10002, [sql('V53__listed.sql')], { changedFiles: 3001 }),
    ]);
    expect(byPr[10001]).toMatchObject({
      state: 'error',
      description:
        'Could not list every changed file, so not checked against main',
    });
    // A collision among the files it did list is already certain.
    expect(byPr[10002].state).toBe('failure');
  });

  it('reports a PR whose files connection goes unreadable instead of crashing', async () => {
    const { byPr, lines } = await check([
      pr(10001, ['a.md'], { files: null }),
      pr(10002, ['a.md', 'b.md', 'c.md'], {
        changedFiles: 10253,
        filesNullFrom: 2,
      }),
      pr(10003, [sql('V53__listed.sql')]),
    ]);
    for (const number of [10001, 10002]) {
      expect(byPr[number]).toMatchObject({
        state: 'error',
        description:
          'Could not list every changed file, so not checked against main',
      });
    }
    expect(byPr[10003].state).toBe('failure');
    expect(lines.join('\n')).not.toContain('Read 100 extra file pages');
  });

  it('stops reading file lists after a run-wide page budget and reports the rest as not checked', async () => {
    const huge = Array.from({ length: 300 }, (_, i) => `docs/f${i}.md`);
    const { byPr, calls, lines } = await check([
      pr(10001, [...huge, sql('V53__last.sql')]),
      pr(10002, ['a.md', 'b.md', sql('V54__small.sql')]),
    ]);
    expect(calls.filter((args) => args[1] === 'graphql')).toHaveLength(101);
    expect(lines).toContain(
      'Read 100 extra file pages, the budget; PRs past it are reported as not checked.',
    );
    expect(byPr[10001].state).toBe('error');
    expect(byPr[10002].state).toBe('error');
  });

  it('writes only file-name characters a job log cannot parse as a command', async () => {
    const { byPr, lines } = await check([
      pr(10001, [sql(`V53__${'x'.repeat(150)}.sql`)]),
      pr(10002, [sql('V53__naïve\nname.sql')]),
      pr(10003, [sql('V53__##[add-matcher]x::error::y.sql')]),
      pr(10004, [retiredSql('V99__##[add-matcher]x::error::\ny.sql')]),
    ]);
    expect(byPr[10001].description).toHaveLength(140);
    expect(byPr[10001].description.endsWith('...')).toBe(true);
    expect(byPr[10002].description).toBe(
      'Version collision when merged into main: V53 = V53__workspace_roles.sql + V53__na?ve?name.sql',
    );
    expect(byPr[10003].description).toBe(
      'Version collision when merged into main: V53 = V53__workspace_roles.sql + V53__???add-matcher?x??error??y.sql',
    );
    expect(byPr[10004].description).toBe(
      'Migration outside db/managed-schema: V99__???add-matcher?x??error???y.sql',
    );
    for (const line of lines) {
      expect(line).not.toMatch(/::|##\[|\n/);
    }
  });

  it('leaves a head alone when its status already says the same', async () => {
    const description = 'No collision with main';
    const { posts, lines } = await check([
      pr(10001, [sql('V54__a.sql')], {
        current: { state: 'SUCCESS', description },
      }),
      pr(10002, [sql('V53__b.sql')], {
        current: { state: 'SUCCESS', description },
      }),
      // Same state, but another open PR now claims its version.
      pr(10003, [sql('V60__c.sql')], {
        current: { state: 'SUCCESS', description },
      }),
      pr(10004, [sql('V60__d.sql')]),
      // A status on a commit that is no longer the head says nothing.
      pr(10005, [sql('V56__e.sql')], {
        current: { state: 'SUCCESS', description },
        currentOid: 'c'.repeat(40),
      }),
      // Its migration landed on main at the same path: clear the failure.
      pr(10006, [sql('V53__workspace_roles.sql')], {
        current: { state: 'FAILURE', description: 'Version collision' },
      }),
    ]);
    expect(lines).toContain(`- #10001 success: ${description} (unchanged)`);
    expect(
      posts.map((post) => [post.path.slice(-40, -35), post.state]),
    ).toEqual([
      ['10002', 'failure'],
      ['10003', 'success'],
      ['10004', 'success'],
      ['10005', 'success'],
      ['10006', 'success'],
    ]);
  });

  it('posts nothing on a dry run but still reports', async () => {
    const { posts, lines } = await check(
      [pr(13325, [sql('V53__session_index.sql')])],
      { dryRun: true },
    );
    expect(posts).toEqual([]);
    expect(lines).toContain(
      '- #13325 failure: Version collision when merged into main: V53 = V53__workspace_roles.sql + V53__session_index.sql',
    );
  });

  it('keeps posting after one status fails, and counts the failure', async () => {
    const first = pr(10001, [sql('V53__a.sql')]);
    const { posts, failed, lines } = await check(
      [first, pr(10002, [sql('V54__b.sql')])],
      { failPost: [first.headRefOid] },
    );
    expect(failed).toBe(1);
    expect(posts.map((post) => post.state)).toEqual(['failure', 'success']);
    expect(lines).toContain(
      '  - could not set the status: HTTP 422: No commit found ;;error;;forged ##［group]x',
    );
  });

  it('posts nothing when the PR list cannot be read', async () => {
    const fake = fakeGh([pr(10001, [sql('V53__a.sql')])], {
      graphqlError: 'timeout',
    });
    await expect(
      run({
        root,
        modules: MODULES,
        repo: 'QwenLM/qwen-code',
        mainSha: MAIN_SHA,
        gh: fake.gh,
      }),
    ).rejects.toThrow('timeout');
    expect(fake.posts()).toEqual([]);
  });

  it('skips ordering but still detects duplicates with no published versions', () => {
    const [first, duplicate] = evaluate(
      MODULES,
      [],
      [
        pr(1, [sql('V1__first.sql')]),
        pr(2, [sql('V1__first.sql'), sql('V01_0__duplicate.sql', SDK)]),
      ],
    );
    expect(first).toMatchObject({ outOfOrder: [], collisions: [] });
    expect(duplicate).toMatchObject({
      outOfOrder: [],
      collisions: [{ version: '1' }],
    });
  });

  it('refuses to compare against an empty or missing main tree', () => {
    expect(() => mainMigrations(root, [...MODULES, 'packages/gone'])).toThrow(
      'packages/gone: no such Maven module directory',
    );
    expect(() => mainMigrations(root, [SDK])).toThrow(
      `found no migration under ${SDK}`,
    );
    expect(mainMigrations(root, MODULES).sort()).toEqual([
      sql('V1__core.sql'),
      sql('V53__workspace_roles.sql'),
    ]);
  });
});

// The CLI against a `gh` stub on PATH, in a git checkout: argument handling,
// the step summary, the exit status and the retry around a failed call.
describe.skipIf(process.platform === 'win32')(
  'check-flyway-open-prs CLI',
  () => {
    const GH_STUB = `const { appendFileSync, existsSync, readFileSync, writeFileSync } = require('node:fs');
appendFileSync(process.env.GH_LOG, JSON.stringify(process.argv.slice(2)) + '\\n');
const failures = Number(process.env.GH_FAILURES || 0);
const marker = process.env.GH_LOG + '.failed';
const failed = existsSync(marker) ? Number(readFileSync(marker, 'utf8')) : 0;
if (failed < failures) {
  writeFileSync(marker, String(failed + 1));
  process.stderr.write('HTTP 502: Bad Gateway\\n::error::forged ##[group]x');
  process.exit(1);
}
if (process.argv[3] !== 'graphql') {
  if (process.env.GH_POST_FAILS) { process.stderr.write('HTTP 422: No commit found'); process.exit(1); }
  process.stdout.write('{}');
  process.exit(0);
}
process.stdout.write(JSON.stringify({ data: { repository: { pullRequests: {
  pageInfo: { hasNextPage: false, endCursor: null },
  nodes: [{ number: 13654, headRefOid: '${'b'.repeat(40)}', changedFiles: 1,
    commits: { nodes: [{ commit: { oid: '${'b'.repeat(40)}', status: null } }] },
    files: { pageInfo: { hasNextPage: false, endCursor: null },
      nodes: [{ path: '${sql('V53__async.sql')}', changeType: 'ADDED' }] } }],
} } } }));
`;
    let head;
    beforeEach(() => {
      const git = (...args) =>
        execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
      git('init', '-q');
      git(
        '-c',
        'user.name=t',
        '-c',
        'user.email=t@t',
        'commit',
        '-q',
        '--allow-empty',
        '-m',
        'main',
      );
      head = git('rev-parse', 'HEAD');
    });

    const cli = (args, env = {}) => {
      const bin = join(root, 'bin');
      mkdirSync(bin, { recursive: true });
      // A .cjs body: an extensionless script under a "type": "module"
      // ancestor would load as ESM.
      writeFileSync(join(bin, 'gh.cjs'), GH_STUB);
      writeFileSync(
        join(bin, 'gh'),
        `#!/bin/sh\nexec "${process.execPath}" "$(dirname "$0")/gh.cjs" "$@"\n`,
      );
      chmodSync(join(bin, 'gh'), 0o755);
      const log = join(root, 'gh.log');
      const summary = join(root, 'summary.md');
      return promisify(execFile)(process.execPath, [script, ...args], {
        cwd: root,
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH}`,
          GH_LOG: log,
          GITHUB_REPOSITORY: 'QwenLM/qwen-code',
          GITHUB_SERVER_URL: 'https://github.com',
          GITHUB_RUN_ID: '7',
          GITHUB_STEP_SUMMARY: summary,
          ...env,
        },
      })
        .then(
          ({ stdout }) => ({ code: 0, stdout }),
          (error) => ({
            code: error.code,
            stdout: error.stdout,
            stderr: error.stderr,
          }),
        )
        .then((result) => ({
          ...result,
          calls: readFileSync(log, { encoding: 'utf8', flag: 'a+' })
            .split('\n')
            .filter(Boolean)
            .map((line) => JSON.parse(line)),
          summary: readFileSync(summary, { encoding: 'utf8', flag: 'a+' }),
        }));
    };

    it('posts one status per claiming PR and writes the step summary', async () => {
      const result = await cli([`./${SERVER}/`, SDK]);
      expect(result.code).toBe(0);
      expect(result.summary).toBe(
        [
          `### Flyway versions of open PRs against main@${head.slice(0, 7)}`,
          '',
          '- #13654 failure: Version collision when merged into main: V53 = V53__workspace_roles.sql + V53__async.sql',
          '',
        ].join('\n'),
      );
      const post = result.calls.find(
        (args) => args[0] === 'api' && args[2] === 'POST',
      );
      expect(post).toEqual([
        'api',
        '--method',
        'POST',
        `repos/QwenLM/qwen-code/statuses/${'b'.repeat(40)}`,
        '-f',
        'state=failure',
        '-f',
        `context=${STATUS_CONTEXT}`,
        '-f',
        'description=Version collision when merged into main: V53 = V53__workspace_roles.sql + V53__async.sql',
        '-f',
        'target_url=https://github.com/QwenLM/qwen-code/actions/runs/7',
      ]);
    });

    it('retries a failed call, and posts nothing on a dry run', async () => {
      const result = await cli(['--dry-run', SERVER, SDK], {
        GH_FAILURES: '1',
      });
      expect(result.code).toBe(0);
      expect(result.calls).toHaveLength(2);
      expect(result.calls.every((args) => args[1] === 'graphql')).toBe(true);
      expect(result.stdout).toContain('- #13654 failure:');
    });

    it('exits non-zero after three failed attempts', async () => {
      const result = await cli([SERVER, SDK], { GH_FAILURES: '3' });
      expect(result.code).toBe(1);
      expect(result.stderr).toContain(
        'HTTP 502: Bad Gateway ;;error;;forged ##［group]x',
      );
      expect(result.calls).toHaveLength(3);
    });

    it('exits non-zero when a status cannot be set', async () => {
      const result = await cli([SERVER, SDK], { GH_POST_FAILS: '1' });
      expect(result.code).toBe(1);
      expect(result.summary).toContain(
        '  - could not set the status: HTTP 422: No commit found',
      );
    });

    it('prints usage without modules or the repository', async () => {
      expect((await cli([])).code).toBe(2);
      expect((await cli([SERVER], { GITHUB_REPOSITORY: '' })).code).toBe(2);
    });
  },
);
