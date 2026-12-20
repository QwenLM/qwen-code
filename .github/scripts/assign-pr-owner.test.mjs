// Guards for path-driven PR assignment. Load-bearing pieces with no other
// test: the pure functions that decide *whether* and *to whom* a PR is
// assigned, the one-assignment-per-PR idempotency, and the workflow
// invariants that keep the pull_request_target trigger safe (trusted-base
// checkout, repository guard, job-scoped permissions, step-scoped token).
import assert from 'node:assert/strict';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parse } from 'yaml';

import { loadPolicy } from './assign-issue-owner.mjs';
import {
  alreadyCovered,
  changedFiles,
  matchAreaByPath,
  matchedAreasByPath,
  pickPrOwner,
  skipPrReason,
} from './assign-pr-owner.mjs';

const scriptsDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(scriptsDir, '..', '..');
const script = join(scriptsDir, 'assign-pr-owner.mjs');
const policy = loadPolicy(
  readFileSync(join(repoRoot, '.github', 'issue-owners.json'), 'utf8'),
);
const tempDirs = [];

const corePr = {
  state: 'OPEN',
  isDraft: false,
  headRefOid: 'head-1',
  author: { login: 'some-contributor' },
  assignees: [],
  latestReviews: [],
};

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe('assign-pr-owner: pure routing', () => {
  it('routes module paths to their module area, everything else to the fallback', () => {
    const area = matchAreaByPath(policy, [{ path: 'packages/core/src/x.ts' }]);
    assert.equal(area?.name, 'core');
    const module = matchAreaByPath(policy, [
      { path: 'packages/core/src/skills/loader.ts' },
    ]);
    assert.equal(module?.name, 'core-skills');
    // A module entry overrides the coarser fallback even when the PR also
    // touches files only the fallback covers.
    const mixed = matchAreaByPath(policy, [
      { path: 'packages/core/src/index.ts' },
      { path: 'packages/core/src/goals/goal.ts' },
    ]);
    assert.equal(mixed?.name, 'core-goals');
  });

  it('routes a probe file under every mapped prefix back to its area', () => {
    // Fixed probe prefixes, deliberately independent of the policy: a typo'd
    // prefix in issue-owners.json must fail here instead of silently
    // rerouting that module's PRs to the generic fallback while the suite
    // stays green (the earlier tests only pinned core-skills and core-goals).
    // Probes derived from the policy itself would shift with the typo and
    // stay green, so the expected prefixes are spelled out.
    const probes = {
      core: ['packages/core/'],
      'core-goals': ['packages/core/src/goals/'],
      'core-agents': ['packages/core/src/agents/'],
      harness: ['packages/harness/', 'packages/qwen/'],
      ci: ['.github/', 'scripts/', 'integration-tests/'],
      'acp-bridge': ['packages/acp-bridge/'],
      'browser-use': ['packages/browser-use/'],
      channels: ['packages/channels/'],
      'cli-acp-integration': [
        'packages/cli/src/acp-integration/',
        'packages/serve/src/support/acp-integration/',
      ],
      'cli-serve': [
        'packages/cli/src/serve/',
        'packages/serve/src/support/serve/',
      ],
      'cli-ui': ['packages/cli/src/ui/', 'packages/serve/src/support/ui/'],
      'cli-opentui': ['packages/cli/src/ui/opentui/'],
      'core-auth': ['packages/core/src/auth/', 'packages/cli/src/auth/'],
      'core-config': [
        'packages/core/src/config/',
        'packages/cli/src/config/',
        'packages/serve/src/support/config/',
        'packages/settings/src/config/',
      ],
      'core-core': ['packages/core/src/core/'],
      'core-extensions': ['packages/core/src/extension/'],
      'core-hooks': ['packages/core/src/hooks/'],
      'core-managed-runtime': ['packages/core/src/managed-runtime/'],
      'core-mcp': ['packages/core/src/mcp/', 'packages/core/src/tools/mcp*'],
      'core-memory': ['packages/core/src/memory/'],
      'core-mods': ['packages/core/src/mods/'],
      'core-providers': [
        'packages/core/src/providers/',
        'packages/core/src/models/',
      ],
      'core-services': ['packages/core/src/services/'],
      'core-skills': ['packages/core/src/skills/'],
      'core-telemetry': ['packages/core/src/telemetry/'],
      'core-tools': ['packages/core/src/tools/'],
      'core-utils': ['packages/core/src/utils/'],
      'cua-driver': ['packages/cua-driver/'],
      desktop: ['packages/desktop/'],
      docs: ['docs/'],
      'managed-agent-server': ['packages/managed-agent-server/'],
      sdk: [
        'packages/sdk-typescript/',
        'packages/sdk-java/',
        'packages/sdk-python/',
      ],
      'vscode-ide-companion': ['packages/vscode-ide-companion/'],
      'web-shell': ['packages/web-shell/'],
    };
    const mapped = policy.areas.filter((area) => area.paths?.length);
    for (const area of mapped) {
      const prefixes = probes[area.name];
      assert.ok(prefixes, `area ${area.name} has no probe prefixes`);
      assert.deepEqual(
        area.paths,
        prefixes,
        `area ${area.name} changed its paths — update the probes`,
      );
      for (const prefix of prefixes) {
        assert.equal(
          matchedAreasByPath(policy, [
            { path: `${prefix.replace(/\*$/, '')}routing-probe.ts` },
          ])[0]?.name,
          area.name,
          `probe under ${prefix} does not route to ${area.name}`,
        );
      }
    }
    // Stale probes for areas that lost their paths list must fail too.
    assert.deepEqual(
      new Set(Object.keys(probes)),
      new Set(mapped.map((area) => area.name)),
    );
  });

  it('keeps the owners of CLI directories moved to the serve and settings packages', () => {
    // #19476 moves CLI modules to packages/serve/src/support/<dir> and
    // packages/settings/src/<dir>; a moved directory must stay with the area
    // of the CLI directory it came from.
    for (const area of policy.areas) {
      for (const prefix of area.paths ?? []) {
        const dir = /^packages\/cli\/src\/(.+\/)$/.exec(prefix)?.[1];
        if (!dir) continue;
        for (const moved of [
          `packages/serve/src/support/${dir}`,
          `packages/settings/src/${dir}`,
        ]) {
          if (!existsSync(join(repoRoot, moved))) continue;
          assert.equal(
            matchedAreasByPath(policy, [
              { path: `${moved}routing-probe.ts` },
            ])[0]?.name,
            area.name,
            `${moved} does not route to ${area.name}`,
          );
        }
      }
    }
  });

  it('never matches outside the mapped prefixes', () => {
    assert.equal(
      matchAreaByPath(policy, [{ path: 'packages/cli/src/x.ts' }]),
      null,
    );
    // A prefix string must be a directory prefix, not a substring.
    assert.equal(
      matchAreaByPath(policy, [{ path: 'packages/coredump/x.ts' }]),
      null,
    );
  });

  it('skips areas without a paths list instead of matching them', () => {
    // paths stays optional in loadPolicy, so a label-only area is valid
    // config; path routing must skip it rather than crash on the missing
    // list.
    const labelOnly = {
      name: 'label-only',
      labels: ['area: core'],
      owners: [policy.areas[0].owners[0]],
    };
    const synthetic = {
      requireLabels: [],
      skipLabels: [],
      areas: [labelOnly, ...policy.areas],
    };
    const area = matchAreaByPath(synthetic, [
      { path: 'packages/core/src/x.ts' },
    ]);
    assert.equal(area?.name, 'core');
    assert.equal(
      matchAreaByPath({ ...synthetic, areas: [labelOnly] }, [
        { path: 'packages/core/src/x.ts' },
      ]),
      null,
    );
  });

  it('skips closed, draft, and bot-authored PRs', () => {
    assert.equal(skipPrReason(corePr), null);
    assert.ok(skipPrReason({ ...corePr, state: 'MERGED' }));
    assert.ok(skipPrReason({ ...corePr, isDraft: true }));
    assert.ok(
      skipPrReason({ ...corePr, author: { login: 'qwen-code-ci-bot' } }),
    );
    assert.ok(
      skipPrReason({ ...corePr, author: { login: 'dependabot[bot]' } }),
    );
    // A deleted account exports as "author": null — skip with a reason,
    // never throw on the null dereference.
    assert.ok(skipPrReason({ ...corePr, author: null }));
  });

  it('treats a mapped assignee or reviewer as covered', () => {
    const owner = policy.areas[0].owners[0];
    assert.ok(
      alreadyCovered(policy, { ...corePr, assignees: [{ login: owner }] }),
    );
    assert.ok(
      alreadyCovered(policy, {
        ...corePr,
        latestReviews: [{ author: { login: owner }, state: 'APPROVED' }],
      }),
    );
    // Case-insensitively, and only for mapped owners.
    assert.ok(
      alreadyCovered(policy, {
        ...corePr,
        assignees: [{ login: owner.toUpperCase() }],
      }),
    );
    assert.equal(
      alreadyCovered(policy, {
        ...corePr,
        assignees: [{ login: 'random-person' }],
      }),
      false,
    );
    // A dismissed review is a removed review: it must not satisfy the
    // coverage gate, or a PR never assigned on open stays ownerless.
    assert.equal(
      alreadyCovered(policy, {
        ...corePr,
        latestReviews: [{ author: { login: owner }, state: 'DISMISSED' }],
      }),
      false,
    );
  });
});

describe('assign-pr-owner: weighted selection', () => {
  it('uses inverse issue-count weights with reachable interval boundaries', () => {
    const owners = ['a', 'b', 'c'];
    const loads = new Map([
      ['a', 0],
      ['b', 1],
      ['c', 1],
    ]);
    for (const [draw, expected] of [
      [0, 'a'],
      [0.5 - Number.EPSILON, 'a'],
      [0.5, 'b'],
      [0.75 - Number.EPSILON, 'b'],
      [0.75, 'c'],
      [1 - Number.EPSILON, 'c'],
    ]) {
      assert.equal(pickPrOwner(owners, loads, draw), expected);
    }
  });

  it('gives loads 0, 1, and 3 the independently calculated 4:2:1 ratio', () => {
    const owners = ['a', 'b', 'c'];
    const loads = new Map([
      ['a', 0],
      ['b', 1],
      ['c', 3],
    ]);
    const counts = { a: 0, b: 0, c: 0 };
    for (let index = 0; index < 700; index += 1) {
      counts[pickPrOwner(owners, loads, (index + 0.5) / 700)] += 1;
    }
    assert.deepEqual(counts, { a: 400, b: 200, c: 100 });
  });

  it('gives equal loads equal chances and keeps a single owner selectable', () => {
    const owners = ['a', 'b'];
    const loads = new Map(owners.map((owner) => [owner, 100]));
    assert.equal(pickPrOwner(owners, loads, 0), 'a');
    assert.equal(pickPrOwner(owners, loads, 0.5), 'b');
    assert.equal(pickPrOwner(['a'], loads, 0), 'a');
    assert.equal(pickPrOwner(['a'], loads, 1 - Number.EPSILON), 'a');
  });
});

// A test-only preload fixes the random draw for the real script entrypoint.
function runAssign(dryRun, options = {}) {
  const {
    prJson = JSON.stringify(corePr),
    // When set, the second `pr view` (the pre-write re-fetch) sees this PR
    // state instead of prJson, so a test can simulate the PR changing while
    // the run is in flight.
    prLatestJson = '',
    files = 'packages/core/src/foo.ts',
    // Raw filename list; overrides `files` when a test needs names a
    // newline-joined string cannot carry (git allows newlines in paths).
    fileList,
    previousFiles = [],
    zeroLoadOwner = 'DennisYu07',
    randomValue = 0.5,
    // What every collaborator permission lookup answers; 'error' fails the
    // lookup outright instead of answering.
    permission = 'write',
    // When set, this one login's lookup answers denyPerm instead, so a test
    // can drop a single owner out of the eligible set.
    denyLogin = '',
    denyPerm = 'read',
    editExit = 0,
    editErr = '',
    // What the assignees endpoint reports back: 'added' echoes the requested
    // login, 'lowercase' echoes it in another case, and 'dropped' models
    // GitHub silently ignoring an assignee it cannot accept.
    assignResult = 'added',
    // 'once' fails only the first issue-list lookup (the retry and every
    // later call succeed); 'always' fails every one.
    loadFail = '',
    loadErr = 'HTTP 502: Bad Gateway',
    expectExit = 0,
  } = options;
  const fileNames = fileList ?? files.split('\n').filter(Boolean);
  const dir = mkdtempSync(join(tmpdir(), 'assign-pr-owner-'));
  tempDirs.push(dir);
  const log = join(dir, 'gh.log');
  const gh = join(dir, 'gh');
  const randomPreload = join(dir, 'random.mjs');
  writeFileSync(
    randomPreload,
    `let draws = 0;
Math.random = () => {
  if (++draws > 1) throw new Error('second Math.random draw');
  return ${randomValue};
};
`,
  );
  writeFileSync(
    gh,
    `#!/bin/sh
printf '%s\\n' "$*" >> "$GH_STUB_LOG"
case "$*" in
  "pr view 77 "*)
    # The log line for this call is already appended, so the first view
    # counts 1 and the pre-write re-fetch counts 2.
    if [ -n "$GH_STUB_PR_LATEST" ] && [ "$(grep -c 'pr view' "$GH_STUB_LOG")" -gt 1 ]; then
      printf '%s' "$GH_STUB_PR_LATEST"
    else
      printf '%s' "$GH_STUB_PR"
    fi
    ;;
  *"pulls/77/files"*"previous_filename"*"@base64"*)
    printf '%s' "$GH_STUB_FILES_B64"
    if [ -n "$GH_STUB_PREVIOUS_FILES_B64" ]; then
      printf '\n%s' "$GH_STUB_PREVIOUS_FILES_B64"
    fi
    ;;
  *"pulls/77/files"*"@base64"*) printf '%s' "$GH_STUB_FILES_B64" ;;
  *"pulls/77/files"*) printf '%s' "$GH_STUB_FILES" ;;
  *"/collaborators/$GH_STUB_DENY_LOGIN/permission"*) printf '%s' "$GH_STUB_DENY_PERM" ;;
  *"/collaborators/"*"/permission"*)
    if [ "$GH_STUB_PERMISSION" = "error" ]; then
      printf '%s' 'permission lookup failed' >&2
      exit 1
    fi
    printf '%s' "$GH_STUB_PERMISSION"
    ;;
  *"issue list"*"--json number"*)
    # The log line for this call is already appended, so the first lookup
    # counts 1: 'once' fails exactly that one call, and its retry succeeds.
    if [ "$GH_STUB_LOAD_FAIL" = "always" ] || { [ "$GH_STUB_LOAD_FAIL" = "once" ] && [ "$(grep -c 'issue list' "$GH_STUB_LOG")" -le 1 ]; }; then
      printf '%s' "$GH_STUB_LOAD_ERR" >&2
      exit 1
    fi
    case "$*" in
      *"--assignee ${zeroLoadOwner}"*) printf '%s' '0' ;;
      *) printf '%s' '5' ;;
    esac
    ;;
  *"issues/77/assignees"*)
    if [ "$GH_STUB_EDIT_EXIT" != 0 ]; then
      printf '%s' "$GH_STUB_EDIT_ERR" >&2
      exit "$GH_STUB_EDIT_EXIT"
    fi
    # What the --jq filter prints: one login per assignee after the add.
    requested=""
    for arg in "$@"; do
      case "$arg" in
        "assignees[]="*) requested="$requested$(printf '%s' "$arg" | cut -d= -f2)
" ;;
      esac
    done
    echo 'someone-else'
    case "$GH_STUB_ASSIGN" in
      dropped) ;;
      partial) echo 'yiliang114' ;;
      lowercase) printf '%s' "$requested" | tr 'A-Z' 'a-z' ;;
      *) printf '%s' "$requested" ;;
    esac
    ;;
esac
`,
  );
  chmodSync(gh, 0o755);
  const result = spawnSync(
    process.execPath,
    ['--import', pathToFileURL(randomPreload).href, script],
    {
      cwd: repoRoot,
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${dir}:${process.env.PATH}`,
        GH_STUB_LOG: log,
        GH_STUB_PR: prJson,
        GH_STUB_PR_LATEST: prLatestJson,
        // What the legacy text-rendering filter would print: one filename per
        // line, so an embedded newline forges extra entries.
        GH_STUB_FILES: fileNames.join('\n'),
        // What the fixed `| @base64` filter prints: one base64 token per
        // filename, so an embedded newline stays inside one entry.
        GH_STUB_FILES_B64: fileNames
          .map((name) => Buffer.from(name, 'utf8').toString('base64'))
          .join('\n'),
        GH_STUB_PREVIOUS_FILES_B64: previousFiles
          .map((name) => Buffer.from(name, 'utf8').toString('base64'))
          .join('\n'),
        GH_STUB_PERMISSION: permission,
        // The stub's deny branch pattern-expands this login; '__none__' can
        // never collide with a real collaborator lookup.
        GH_STUB_DENY_LOGIN: denyLogin || '__none__',
        GH_STUB_DENY_PERM: denyPerm,
        GH_STUB_EDIT_EXIT: String(editExit),
        GH_STUB_EDIT_ERR: editErr,
        GH_STUB_ASSIGN: assignResult,
        GH_STUB_LOAD_FAIL: loadFail,
        GH_STUB_LOAD_ERR: loadErr,
        GITHUB_REPOSITORY: 'QwenLM/qwen-code',
        GITHUB_STEP_SUMMARY: '',
        PR_NUMBER: '77',
        DRY_RUN: String(dryRun),
      },
    },
  );
  assert.equal(result.status, expectExit, result.stderr);
  return {
    log: readFileSync(log, 'utf8'),
    stdout: result.stdout,
    stderr: result.stderr,
  };
}

// The assignment goes through the REST assignees endpoint, never
// `gh pr edit` (its projectCards lookup fails on older gh builds).
const ASSIGN_CALL = /issues\/77\/assignees/;
const assignCall = (login) =>
  new RegExp(
    `^api -X POST repos/QwenLM/qwen-code/issues/77/assignees -f assignees\\[\\]=${login} `,
    'm',
  );

describe('assign-pr-owner: apply boundary', () => {
  it('assigns the weighted candidate selected by the random draw', () => {
    const { log, stdout } = runAssign(false);
    assert.match(log, assignCall('DennisYu07'));
    assert.match(stdout, /assigned @DennisYu07/);
    assert.match(stdout, /Selection: draw 0\.5; loads /);
    assert.match(stdout, /DennisYu07:0/);
    assert.match(stdout, /zjunothing:5/);
    assert.match(stdout, /; unavailable: none/);
    // `gh pr edit` requests repository.pullRequest.projectCards, which
    // GitHub rejects on the gh builds the ECS runners carry.
    assert.doesNotMatch(log, /pr edit/);
  });

  it('can assign a busier owner instead of always selecting the minimum', () => {
    const { log, stdout } = runAssign(false, {
      randomValue: 0.9900000000000001,
    });
    assert.match(log, assignCall('zjunothing'));
    assert.match(stdout, /assigned @zjunothing \(5 open\)/);
    assert.match(stdout, /Selection: draw 0\.9900000000000001; loads /);
  });

  it('matches the returned assignee case-insensitively', () => {
    const { stdout } = runAssign(false, { assignResult: 'lowercase' });
    assert.match(stdout, /assigned @DennisYu07/);
  });

  it('does not claim an assignment GitHub silently dropped', () => {
    // The REST endpoint answers 201 and simply leaves out a login it cannot
    // assign, so the exit status alone would report a false success.
    const { log, stdout, stderr } = runAssign(false, {
      assignResult: 'dropped',
    });
    assert.match(log, assignCall('DennisYu07'));
    assert.doesNotMatch(stdout, /assigned @/);
    assert.match(
      stdout,
      /skipped — GitHub did not accept @DennisYu07 as an assignee/,
    );
    assert.match(stdout, /Selection: draw 0\.5; loads /);
    assert.match(stdout, /DennisYu07:0/);
    assert.match(stdout, /zjunothing:5/);
    assert.match(stdout, /; unavailable: none/);
    assert.match(stderr, /::warning::GitHub did not add @DennisYu07/);
  });

  it('performs no mutation in dry-run mode', () => {
    const { log, stdout } = runAssign(true);
    assert.doesNotMatch(log, ASSIGN_CALL);
    assert.match(stdout, /dry-run — would assign @DennisYu07/);
    assert.match(stdout, /Selection: draw 0\.5; loads /);
    assert.match(stdout, /DennisYu07:0/);
    assert.match(stdout, /; unavailable: none/);
  });

  it('never assigns the PR author to their own work', () => {
    const { log, stdout } = runAssign(false, {
      prJson: JSON.stringify({ ...corePr, author: { login: 'DennisYu07' } }),
      // This draw would select the zero-load author without the exclusion.
    });
    assert.doesNotMatch(log, assignCall('DennisYu07'));
    assert.match(stdout, /assigned @/);
  });

  it('skips gracefully when the PR author account was deleted', () => {
    // `gh pr view --json author` exports `"author": null` for deleted
    // accounts. Every later trigger (synchronize/reopened/ready_for_review/
    // manual) must skip with a clean exit instead of throwing on the null
    // dereference, which would run the assignment check red on every push.
    const { log, stdout } = runAssign(false, {
      prJson: JSON.stringify({ ...corePr, author: null }),
    });
    assert.doesNotMatch(log, ASSIGN_CALL);
    assert.match(stdout, /skipped — PR author account was deleted/);
  });

  it('no-ops once a mapped owner is already on the PR', () => {
    const owner = policy.areas[0].owners[0];
    const { log, stdout } = runAssign(false, {
      prJson: JSON.stringify({
        ...corePr,
        assignees: [{ login: owner }],
      }),
    });
    assert.doesNotMatch(log, ASSIGN_CALL);
    assert.match(stdout, /already on the PR/);
  });

  it('skips when no area path matches', () => {
    const { log, stdout } = runAssign(false, {
      files: 'packages/cli/src/index.ts',
    });
    assert.doesNotMatch(log, ASSIGN_CALL);
    assert.match(stdout, /no area path matched/);
  });

  it('re-checks coverage against the live PR immediately before the write', () => {
    // Up to ~30 sequential API calls sit between the opening snapshot and
    // the write; a mapped owner landing on the PR in that window must stop
    // the assignment instead of stacking a second one.
    const owner = policy.areas[0].owners[0];
    const { log, stdout } = runAssign(false, {
      prLatestJson: JSON.stringify({
        ...corePr,
        assignees: [{ login: owner }],
      }),
    });
    assert.doesNotMatch(log, ASSIGN_CALL);
    assert.match(stdout, /already on the PR/);
  });

  it('skips the write when the PR closes mid-run', () => {
    const { log, stdout } = runAssign(false, {
      prLatestJson: JSON.stringify({ ...corePr, state: 'MERGED' }),
    });
    assert.doesNotMatch(log, ASSIGN_CALL);
    assert.match(stdout, /skipped — PR is not open/);
  });

  it('skips the write when the PR head changes mid-run', () => {
    const { log, stdout } = runAssign(false, {
      prLatestJson: JSON.stringify({ ...corePr, headRefOid: 'head-2' }),
    });
    assert.equal((log.match(/headRefOid/g) ?? []).length, 2);
    assert.doesNotMatch(log, ASSIGN_CALL);
    assert.match(stdout, /skipped — PR head changed during routing/);
  });

  it('routes #20705 to managed runtime before serve and generic core', () => {
    const fileList = [
      'packages/cli/src/serve/managed-extension-cache.ts',
      'packages/core/src/managed-runtime/http-managed-session-store.ts',
      'packages/managed-agent-server/contracts/ExtensionPackages.java',
    ];
    const { log, stdout } = runAssign(false, { fileList });
    assert.match(log, assignCall('doudouOUC'));
    assert.doesNotMatch(log, /issue list/);
    assert.match(stdout, /Area: core-managed-runtime/);
  });

  it('uses different backup orders for CLI UI and OpenTUI', () => {
    for (const [files, first, second] of [
      ['packages/cli/src/ui/App.tsx', 'yiliang114', 'chiga0'],
      ['packages/cli/src/ui/opentui/App.tsx', 'chiga0', 'yiliang114'],
    ]) {
      assert.match(runAssign(false, { files }).log, assignCall('qqqys'));
      const prJson = JSON.stringify({ ...corePr, author: { login: 'qqqys' } });
      assert.match(runAssign(false, { files, prJson }).log, assignCall(first));
      assert.match(
        runAssign(false, { files, prJson, denyLogin: first }).log,
        assignCall(second),
      );
    }
  });

  it('tries backups in order when the primary authored the PR', () => {
    const options = {
      prJson: JSON.stringify({ ...corePr, author: { login: 'doudouOUC' } }),
      files: 'packages/managed-agent-server/src/Test.java',
    };
    assert.match(runAssign(false, options).log, assignCall('wenshao'));
    assert.match(
      runAssign(false, { ...options, denyLogin: 'wenshao' }).log,
      assignCall('yiliang114'),
    );
  });

  it('falls back to core only after exhausting the module backup', () => {
    const { log, stdout } = runAssign(false, {
      prJson: JSON.stringify({ ...corePr, author: { login: 'yiliang114' } }),
      denyLogin: 'wenshao',
      files: 'packages/core/src/skills/loader.ts',
    });
    assert.match(stdout, /falling back to core/);
    assert.match(log, assignCall('DennisYu07'));
  });

  it('assigns both Web Shell owners in one write and excludes the author', () => {
    const files = 'packages/web-shell/client/index.ts';
    const { log, stdout } = runAssign(false, { files });
    assert.match(log, /-f assignees\[\]=yiliang114 -f assignees\[\]=callmeYe/);
    assert.match(stdout, /assigned @yiliang114, @callmeYe/);
    const partial = runAssign(false, { files, assignResult: 'partial' });
    assert.match(partial.stdout, /partial — GitHub did not accept @callmeYe/);
    const single = runAssign(false, {
      files,
      prJson: JSON.stringify({ ...corePr, author: { login: 'callmeYe' } }),
    });
    assert.match(single.log, assignCall('yiliang114'));
    assert.doesNotMatch(single.log, /assignees\[\]=callmeYe/);
  });

  it('exits without assigning when no owner passes the push-access check', () => {
    // 'read' answers every lookup with a non-write permission; 'error' fails
    // the lookup outright (the canWrite catch branch). Both routes must land
    // on the same terminal skip with a clean exit — never a failed run, and
    // never a blind assignment past the collaborator check.
    for (const permission of ['read', 'error']) {
      const { log, stdout, stderr } = runAssign(false, { permission });
      assert.doesNotMatch(log, ASSIGN_CALL);
      assert.match(stdout, /no eligible owner for the matched areas/);
      if (permission === 'error') {
        assert.match(stderr, /Cannot verify push access/);
      }
    }
  });

  it('tolerates a read-only token instead of failing', () => {
    const { log, stdout } = runAssign(false, {
      editExit: 1,
      editErr: 'HTTP 403: Resource not accessible by integration',
    });
    assert.doesNotMatch(stdout, /assigned @/);
    assert.match(stdout, /token cannot assign/);
    assert.match(log, ASSIGN_CALL);
  });

  it('re-throws a non-permission assignment failure instead of swallowing it', () => {
    const { log } = runAssign(false, {
      editExit: 1,
      editErr: 'network error',
      expectExit: 1,
    });
    assert.match(log, ASSIGN_CALL);
  });

  it('skips gracefully when GitHub refuses agent-assignee edits for App tokens', () => {
    // A PR that already carries a coding-agent assignee can only change its
    // actor list through replaceActorsForAssignable, which GitHub refuses
    // for GitHub App installation tokens. That refusal must land on the
    // graceful skip — a rethrow here runs the assignment check red on the
    // contributor's own PR (@wenshao's F1).
    const { log, stdout } = runAssign(false, {
      editExit: 1,
      editErr:
        'GraphQL: Assigning agents is not supported with GitHub App installation tokens (HTTP 400)',
    });
    assert.doesNotMatch(stdout, /assigned @/);
    assert.match(
      stdout,
      /skipped — token cannot assign PRs with agent assignees/,
    );
    assert.match(log, ASSIGN_CALL);
  });

  it('tolerates a transient issue-list failure after one retry', () => {
    // One transient gh issue list failure hits the first load lookup; the
    // retry must recover the real load with no degraded fallback, and the
    // extra call must be visible in the log.
    const owners = policy.areas.find((area) => area.name === 'core').owners;
    const { log, stdout, stderr } = runAssign(false, { loadFail: 'once' });
    assert.equal((log.match(/issue list/g) ?? []).length, owners.length + 1);
    assert.doesNotMatch(stderr, /Cannot read open-issue load/);
    assert.match(log, assignCall('DennisYu07'));
    assert.match(stdout, /assigned @DennisYu07 \(0 open\)/);
    assert.match(stdout, /; unavailable: none/);
  });

  it('still draws an owner when every issue-list lookup fails', () => {
    // @wenshao's second failing run: issues disabled made every load lookup
    // throw and failed the check. All loads must degrade with a warning and
    // the equal-weight draw must still land an owner.
    const { log, stdout, stderr } = runAssign(false, { loadFail: 'always' });
    assert.match(stderr, /Cannot read open-issue load/);
    assert.match(log, assignCall('jifeng'));
    assert.match(stdout, /assigned @jifeng/);
    const owners = policy.areas.find((area) => area.name === 'core').owners;
    assert.ok(stdout.includes(`; unavailable: ${owners.join(', ')}`));
    for (const owner of owners) assert.ok(stdout.includes(`${owner}:0`));
  });
});

describe('assign-pr-owner: untrusted filename decoding', () => {
  it('includes both paths for renamed files', () => {
    const { log, stdout } = runAssign(false, {
      files: 'packages/cli/src/new.ts',
      previousFiles: ['packages/core/src/old.ts'],
    });
    assert.match(log, /previous_filename/);
    assert.match(log, assignCall('DennisYu07'));
    assert.match(stdout, /Area: core/);
  });

  it('keeps a newline inside a changed filename from forging a second path', () => {
    // Changed filenames are attacker-controlled on fork PRs, and git accepts
    // newlines in path components. Decoding each filename structurally must
    // keep "x<LF>packages/core/poc" one entry; splitting the rendered text
    // on newlines would turn it into a phantom "packages/core/poc" that a
    // fork author could use to steer which area owner gets assigned.
    const forged = 'x\npackages/core/poc';
    const fileNames = [forged, 'packages/core/src/foo.ts'];

    // Decode boundary, probed directly through a stub that renders what the
    // real files endpoint would for each jq filter.
    const dir = mkdtempSync(join(tmpdir(), 'assign-pr-owner-'));
    tempDirs.push(dir);
    const ghPath = join(dir, 'gh');
    writeFileSync(
      ghPath,
      `#!/bin/sh
case "$*" in
  *"pulls/77/files"*"@base64"*) printf '%s' '${fileNames
    .map((name) => Buffer.from(name, 'utf8').toString('base64'))
    .join('\n')}' ;;
  *"pulls/77/files"*) printf '%s' '${fileNames.join('\n')}' ;;
  *) printf 'unexpected gh call: %s\\n' "$*" >&2; exit 1 ;;
esac
`,
    );
    chmodSync(ghPath, 0o755);
    const prevPath = process.env.PATH;
    process.env.PATH = `${dir}:${prevPath}`;
    let decoded;
    try {
      decoded = changedFiles('QwenLM/qwen-code', 77);
    } finally {
      process.env.PATH = prevPath;
    }
    // The forged name arrives as exactly one entry, newline intact.
    assert.deepEqual(decoded, [
      { path: forged },
      { path: 'packages/core/src/foo.ts' },
    ]);
    // On its own it matches no area prefix...
    assert.equal(matchAreaByPath(policy, [decoded[0]]), null);
    // ...while the legit core file still routes the PR to core.
    assert.equal(matchAreaByPath(policy, decoded)?.name, 'core');

    // End to end: a PR carrying only the forged name is skipped instead of
    // being routed to core through the phantom split entry...
    const alone = runAssign(false, { fileList: [forged] });
    assert.doesNotMatch(alone.log, ASSIGN_CALL);
    assert.match(alone.stdout, /no area path matched/);
    // ...and adding a legit core file routes to core for that file's sake.
    const mixed = runAssign(false, { fileList: fileNames });
    assert.match(mixed.log, assignCall('DennisYu07'));
    assert.match(mixed.stdout, /Area: core/);
  });
});

const doc = parse(
  readFileSync(
    join(repoRoot, '.github', 'workflows', 'assign-pr-owner.yml'),
    'utf8',
  ),
);
// YAML 1.1 parses the bare key `on` as boolean true.
const triggers = doc.on ?? doc[true];
const assignJob = doc.jobs.assign;

describe('assign-pr-owner: workflow invariants', () => {
  it('runs only on the canonical repository', () => {
    assert.match(assignJob.if, /github\.repository == 'QwenLM\/qwen-code'/);
  });

  it('receives privileged PR events through Qwen Triage and never cancels in flight', () => {
    // pull_request_target is the whole safety case: fork PRs get owners
    // while the checkout stays on the trusted base. Flipping it to
    // pull_request makes the token read-only on fork PRs, and the
    // permission-tolerance catch then records a skip — routing silently
    // disabled for every fork PR with green checks. Dropping
    // ready_for_review leaves drafts ownerless after they are marked
    // ready, and cancel-in-progress would kill an in-flight assignment
    // mid-write on a synchronize burst.
    const triage = parse(
      readFileSync(
        join(repoRoot, '.github', 'workflows', 'qwen-triage.yml'),
        'utf8',
      ),
    );
    const caller = triage.jobs['assign-pr-owner'];
    const actions = ['opened', 'synchronize', 'reopened', 'ready_for_review'];
    assert.ok(Object.hasOwn(triggers, 'workflow_call'));
    assert.equal(triggers.pull_request_target, undefined);
    assert.equal(caller.uses, './.github/workflows/assign-pr-owner.yml');
    assert.equal(caller.permissions['pull-requests'], 'write');
    assert.match(caller.if, /github\.event_name == 'pull_request_target'/);
    assert.deepEqual(
      JSON.parse(caller.if.match(/fromJSON\('([^']+)'\)/)?.[1]),
      actions,
    );
    const callerActions = (triage.on ?? triage[true]).pull_request_target.types;
    for (const action of actions) {
      assert.ok(
        callerActions.includes(action),
        `Qwen Triage receives ${action}`,
      );
    }
    assert.equal(
      assignJob.concurrency.group,
      'assign-pr-owner-${{ github.event.pull_request.number || inputs.number }}',
    );
    assert.equal(assignJob.concurrency['cancel-in-progress'], false);
  });

  it('scopes the write permission to the job and the token to the step', () => {
    assert.equal(doc.permissions['pull-requests'], undefined);
    assert.equal(assignJob.permissions['pull-requests'], 'write');
    const runStep = assignJob.steps.find(
      (step) => step.name === 'Assign area owner',
    );
    assert.ok(runStep.env.GH_TOKEN);
    assert.equal(doc.env?.GH_TOKEN, undefined);
    assert.equal(
      assignJob.env,
      undefined,
      'job-level env exposes GH_TOKEN to every step',
    );
    // Same pin as the issue script: a hardcoded or dropped DRY_RUN turns
    // event-triggered runs into permanent no-ops, and breaking the
    // inputs.number fallback breaks every manual dispatch.
    assert.equal(
      runStep.env.PR_NUMBER,
      '${{ github.event.pull_request.number || inputs.number }}',
    );
    assert.equal(runStep.env.DRY_RUN, "${{ inputs.dry_run || 'false' }}");
  });

  it('checks out the trusted base, credential-free and sparse', () => {
    const checkout = assignJob.steps.find((step) =>
      step.uses?.startsWith('actions/checkout@'),
    );
    assert.match(checkout.with.ref, /pull_request\.base\.sha/);
    assert.equal(checkout.with['persist-credentials'], false);
    // All of .github/ carries everything the run step needs: both entry
    // scripts (the run step's guard skips without assign-pr-owner.mjs, and
    // it statically imports assign-issue-owner.mjs) plus issue-owners.json.
    // A narrower pattern relies on cone mode adding the direct children of
    // .github/, but git sparse-checkout set reuses the mode stored in the
    // workspace, and non-cone residue from another job drops the owner map.
    // File entries break on a reused ECS workspace — cone mode dies with
    // "is not a directory" once the index holds them as files.
    assert.equal(checkout.with['sparse-checkout'], '.github');
    assert.equal(checkout.with['sparse-checkout-cone-mode'], undefined);
    // Nothing from the PR head can execute: the checkout never follows it.
    assert.doesNotMatch(checkout.with.ref, /head\.sha/);
  });

  it('bootstrap-skips on a base without the script, before running node', () => {
    const runStep = assignJob.steps.find(
      (step) => step.name === 'Assign area owner',
    );
    // Pin the guard's shape and ordering: an inverted guard turns every run
    // into a silent no-op, a non-zero exit re-breaks the bootstrap PR's own
    // check, and a node call ahead of the guard fails on the base checkout.
    assert.match(
      runStep.run,
      /if \[ ! -f \.github\/scripts\/assign-pr-owner\.mjs \]; then[\s\S]*?exit 0[\s\S]*?fi[\s\S]*?node \.github\/scripts\/assign-pr-owner\.mjs\s*$/,
    );
  });

  it('restores pool workspace ownership before the checkout', () => {
    // #13245 routes trusted runs onto the shared ECS pool, where a prior
    // containerised job can leave root-owned files that fail the checkout.
    const names = assignJob.steps.map((step) => step.name);
    const heal = names.indexOf('Restore workspace ownership');
    const checkout = assignJob.steps.findIndex((step) =>
      step.uses?.startsWith('actions/checkout@'),
    );
    assert.ok(heal !== -1 && heal < checkout);
    assert.equal(
      assignJob.steps[heal].if,
      "${{ runner.environment == 'self-hosted' }}",
    );
  });

  it('defaults a manual dispatch to dry-run', () => {
    assert.equal(triggers.workflow_dispatch.inputs.dry_run.default, true);
  });
});
