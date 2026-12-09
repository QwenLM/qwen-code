import assert from 'node:assert/strict';
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const scriptsDir = dirname(fileURLToPath(import.meta.url));
const workflowsDir = join(scriptsDir, '..', 'workflows');
const ciWorkflowPath = join(workflowsDir, 'ci.yml');

const PERMISSION_RANK = Object.freeze({
  none: 0,
  read: 1,
  write: 2,
});

function stripComment(value) {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle) inDouble = !inDouble;
    else if (
      ch === '#' &&
      !inSingle &&
      !inDouble &&
      (i === 0 || /\s/.test(value[i - 1]))
    ) {
      return value.slice(0, i).trim();
    }
  }
  return value.trim();
}

function unquote(value) {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith("'") && trimmed.endsWith("'")) ||
    (trimmed.startsWith('"') && trimmed.endsWith('"'))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function parsePermissionLevel(raw, context) {
  const level = unquote(stripComment(raw));
  if (!Object.hasOwn(PERMISSION_RANK, level)) {
    throw new Error(`${context}: unsupported permission level '${level}'`);
  }
  return level;
}

function parseFlowPermissions(raw, context) {
  const inner = raw.slice(1, -1).trim();
  const scopes = {};
  if (!inner) return { kind: 'map', scopes };
  for (const part of inner.split(',')) {
    const idx = part.indexOf(':');
    if (idx < 0) {
      throw new Error(
        `${context}: unsupported flow permissions entry '${part}'`,
      );
    }
    const scope = unquote(part.slice(0, idx));
    const level = parsePermissionLevel(part.slice(idx + 1), context);
    scopes[scope] = level;
  }
  return { kind: 'map', scopes };
}

function parsePermissionsAt(lines, startIndex, indent, context) {
  const rest = stripComment(
    lines[startIndex].slice(indent).replace(/^(['"]?)permissions\1\s*:/, ''),
  );
  if (rest) {
    const value = unquote(rest);
    if (value === 'read-all' || value === 'write-all') {
      return { kind: 'all', level: value === 'write-all' ? 'write' : 'read' };
    }
    if (rest.startsWith('{') && rest.endsWith('}')) {
      return parseFlowPermissions(rest, context);
    }
    throw new Error(`${context}: unsupported permissions value '${rest}'`);
  }
  const scopes = {};
  for (let i = startIndex + 1; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim() || /^\s*#/.test(line)) continue;
    const lineIndent = line.match(/^ */)[0].length;
    if (lineIndent <= indent) break;
    const entry = line.slice(lineIndent);
    const match = /^(['"]?)([a-z0-9-]+)\1\s*:\s*(.+)$/.exec(entry);
    if (!match) {
      throw new Error(
        `${context}: unsupported permissions line '${entry.trim()}'`,
      );
    }
    scopes[match[2]] = parsePermissionLevel(match[3], context);
  }
  return { kind: 'map', scopes };
}

// Dependency-free parser for top-level permissions and per-job permissions/uses
// in two-space-indented GitHub Actions workflow files (runs in HELPER_TESTS_DEP_FREE
// so github_ci_only PRs cannot bypass it).
function parseWorkflowPermissions(source, file) {
  const lines = source.split(/\r?\n/);
  let topPermissions = null;
  const jobs = new Map();

  let inJobs = false;
  let currentJob = null;
  let blockScalarIndent = null;
  let inJobNestedBlock = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim()) continue;
    const indent = line.match(/^ */)[0].length;
    if (blockScalarIndent !== null) {
      if (indent > blockScalarIndent) continue;
      blockScalarIndent = null;
    }
    if (/^\s*#/.test(line)) continue;

    // Fail closed on explicit YAML node properties (tags `!`/`!!str` and
    // anchors `&a`) attached to the structural keys this parser consumes. A
    // tag or anchor on a key never reaches the per-key regexes below
    // (`!!str uses:` fails the `uses` key regex, `&a <job>:` fails the job
    // regex, `!!str jobs:` fails the top-level jobs regex), so the decorated
    // key would otherwise silently drop its caller or permission declaration
    // out of checked/skipped/errors instead of being reported.
    if (
      /^ {0,4}(?:[&!]\S*\s+)+(?:(['"]?)(?:jobs|permissions|uses)\1)\s*:/.test(
        line,
      ) ||
      (inJobs && /^ {2}(?:[&!]\S*\s+)+(?:(['"]?)[\w-]+\1)\s*:/.test(line))
    ) {
      throw new Error(
        `${file}: unsupported tag or anchor on mapping key '${stripComment(line).trim()}'`,
      );
    }

    // Fail closed on the structural keys this parser consumes when they appear
    // at an indentation it does not expect. A bare (non-list) `uses` or
    // `permissions` key at a shifted depth would otherwise drop its caller or
    // callee declaration out of checked/skipped/errors instead of being
    // validated, so a non-canonical workflow could silently slip past the
    // check. Step-level `uses` (no dash, indent >= 8) is intentionally exempt.
    if (inJobs) {
      const bareUses = /^(['"]?)uses\1\s*:/.test(line.slice(indent));
      if (
        bareUses &&
        ((indent === 6 && !inJobNestedBlock) || (indent === 4 && !currentJob))
      ) {
        throw new Error(
          `${file}: unsupported 'uses' indentation (${indent} spaces)${
            currentJob ? ` in job '${currentJob.name}'` : ''
          }`,
        );
      }
      const barePermissions = /^(['"]?)permissions\1\s*:/.test(
        line.slice(indent),
      );
      if (
        barePermissions &&
        ((indent === 6 && !inJobNestedBlock) || (indent === 4 && !currentJob))
      ) {
        throw new Error(
          `${file}: unsupported 'permissions' indentation (${indent} spaces)`,
        );
      }
    }

    if (indent === 0) {
      currentJob = null;
      inJobNestedBlock = false;
      const jobsMatch = /^(['"]?)jobs\1\s*:(.*)$/.exec(line);
      if (jobsMatch) {
        const jobsValue = stripComment(jobsMatch[2]);
        if (jobsValue) {
          throw new Error(
            `${file}: unsupported inline jobs mapping '${jobsValue}'`,
          );
        }
        inJobs = true;
      } else {
        inJobs = false;
      }
      if (/^(['"]?)permissions\1\s*:/.test(line)) {
        topPermissions = parsePermissionsAt(lines, i, 0, `${file} top-level`);
      }
      if (/:\s*[|>][+-]?\d*\s*(?:#.*)?$/.test(line)) {
        blockScalarIndent = indent;
      }
      continue;
    }

    if (!inJobs) {
      if (/:\s*[|>][+-]?\d*\s*(?:#.*)?$/.test(line)) {
        blockScalarIndent = indent;
      }
      continue;
    }

    if (indent === 2) {
      inJobNestedBlock = false;
      const jobMatch = /^ {2}(['"]?)([\w-]+)\1\s*:\s*(?:#.*)?$/.exec(line);
      if (jobMatch) {
        currentJob = { name: jobMatch[2], uses: null, permissions: null };
        jobs.set(currentJob.name, currentJob);
      } else {
        const inlineJob = /^ {2}(['"]?)([\w-]+)\1\s*:(.*)$/.exec(line);
        if (inlineJob) {
          throw new Error(
            `${file}: unsupported inline mapping for job '${inlineJob[2]}'`,
          );
        }
        // A `jobs:` entry this parser cannot recognise as a job key would
        // otherwise set `currentJob = null` and silently drop the job (and any
        // local reusable `uses` it declares) out of checked/skipped/errors.
        throw new Error(
          `${file}: unsupported job mapping '${stripComment(line).trim()}'`,
        );
      }
      continue;
    }

    if (indent === 4 && currentJob) {
      if (/^ {4}(['"]?)permissions\1\s*:/.test(line)) {
        inJobNestedBlock = false;
        currentJob.permissions = parsePermissionsAt(
          lines,
          i,
          4,
          `${file} job '${currentJob.name}'`,
        );
      } else if (/^ {4}(['"]?)uses\1\s*:/.test(line)) {
        inJobNestedBlock = false;
        const rawUses = stripComment(
          line.slice(4).replace(/^(['"]?)uses\1\s*:/, ''),
        );
        // Fail closed on `uses` shapes this dependency-free parser cannot
        // resolve: block scalars (`uses: >-` / `uses: |`), anchors/aliases
        // (`uses: *precheck`), and explicit tags (`uses: !!str ...`) are valid
        // YAML that GitHub folds into a real local call, but only the
        // indicator is captured here, so the value would otherwise silently
        // drop out of checked/skipped/errors.
        if (!rawUses || /^[|>&*!]/.test(rawUses)) {
          throw new Error(
            `${file}: unsupported uses value '${rawUses || ''}' in job '${currentJob.name}'`,
          );
        }
        currentJob.uses = unquote(rawUses);
        // A reusable workflow spelled in a non-local form (a pinned same-repo
        // `owner/repo/.github/workflows/x.yml@<ref>` or a remote reusable
        // workflow) resolves to a workflow whose permissions this checker
        // cannot read from the working tree, so dropping it would certify an
        // unverified caller. Fail closed.
        if (
          currentJob.uses.includes('.github/workflows/') &&
          !currentJob.uses.startsWith('./.github/workflows/')
        ) {
          throw new Error(
            `${file}: unsupported reusable workflow reference '${currentJob.uses}' in job '${currentJob.name}'`,
          );
        }
      } else {
        // `with`, `env`, `secrets`, `outputs` and `services` map arbitrary
        // child names, so a bare `uses`/`permissions` key at the next
        // indentation is a legit input, variable or service identifier, not a
        // shifted structural key.
        inJobNestedBlock =
          /^ {4}(['"]?)(?:with|env|secrets|outputs|services)\1\s*:/.test(line);
      }
    }
    if (inJobs && !currentJob && indent > 2) {
      // A job key (or job-level property) at a depth other than the two spaces
      // this parser models would otherwise set no job and silently drop the job
      // out of checked/skipped/errors. Fail closed instead.
      throw new Error(
        `${file}: unsupported job indentation (${indent} spaces) for '${stripComment(line).trim()}'`,
      );
    }
    if (/:\s*[|>][+-]?\d*\s*(?:#.*)?$/.test(line)) {
      blockScalarIndent = indent;
    }
  }

  return { topPermissions, jobs };
}

function mergeRequired(target, perm) {
  if (!perm) return;
  if (perm.kind === 'all') {
    if (
      !target.allLevel ||
      PERMISSION_RANK[perm.level] > PERMISSION_RANK[target.allLevel]
    ) {
      target.allLevel = perm.level;
    }
    return;
  }
  for (const [scope, level] of Object.entries(perm.scopes)) {
    if (
      PERMISSION_RANK[level] > PERMISSION_RANK[target.scopes[scope] ?? 'none']
    ) {
      target.scopes[scope] = level;
    }
  }
}

function checkReusableWorkflowPermissions(dir) {
  const parsed = new Map();
  for (const file of readdirSync(dir).sort()) {
    if (!/\.ya?ml$/.test(file)) continue;
    parsed.set(
      file,
      parseWorkflowPermissions(readFileSync(join(dir, file), 'utf8'), file),
    );
  }

  const requiredCache = new Map();
  function requiredFor(file, stack = new Set()) {
    if (requiredCache.has(file)) return requiredCache.get(file);
    if (stack.has(file)) return { allLevel: null, scopes: {} };
    const wf = parsed.get(file);
    if (!wf) {
      throw new Error(
        `Referenced local reusable workflow '${file}' does not exist`,
      );
    }
    stack.add(file);
    const req = { allLevel: null, scopes: {} };
    for (const job of wf.jobs.values()) {
      // Job-level permissions override (not augment) workflow-level defaults,
      // so a job only contributes its effective permission set.
      mergeRequired(req, job.permissions ?? wf.topPermissions);
      if (job.uses && job.uses.startsWith('./.github/workflows/')) {
        const nested = requiredFor(
          job.uses.slice('./.github/workflows/'.length),
          stack,
        );
        if (nested.allLevel) {
          mergeRequired(req, { kind: 'all', level: nested.allLevel });
        }
        mergeRequired(req, { kind: 'map', scopes: nested.scopes });
      }
    }
    stack.delete(file);
    requiredCache.set(file, req);
    return req;
  }

  const checked = [];
  const skipped = [];
  const errors = [];
  for (const [callerFile, wf] of parsed.entries()) {
    for (const job of wf.jobs.values()) {
      if (!job.uses || !job.uses.startsWith('./.github/workflows/')) continue;
      const calleeFile = job.uses.slice('./.github/workflows/'.length);

      const callerPerm = job.permissions ?? wf.topPermissions;
      // When neither the caller job nor the caller workflow sets explicit
      // `permissions`, GitHub applies the repository's default token scope
      // rather than restricting unlisted scopes to `none`. The checker cannot
      // see that default, so it reports the caller as unverified instead of
      // treating it as successfully checked.
      if (!callerPerm) {
        skipped.push(`${callerFile}:${job.name}->${calleeFile}`);
        continue;
      }
      checked.push(`${callerFile}:${job.name}->${calleeFile}`);

      const required = requiredFor(calleeFile);
      if (callerPerm.kind === 'all') {
        if (callerPerm.level === 'write') continue;
        if (required.allLevel === 'write') {
          errors.push(
            `${callerFile} (job '${job.name}') calls ${calleeFile}, which requires write-all, but caller only grants read-all`,
          );
        }
        for (const [scope, level] of Object.entries(required.scopes)) {
          if (PERMISSION_RANK[level] > PERMISSION_RANK.read) {
            errors.push(
              `${callerFile} (job '${job.name}') calls ${calleeFile}, which requires ${scope}: ${level}, but caller only grants read-all`,
            );
          }
        }
        continue;
      }

      if (required.allLevel) {
        errors.push(
          `${callerFile} (job '${job.name}') calls ${calleeFile}, which requires ${required.allLevel}-all, but caller declares an explicit permission map`,
        );
      }
      for (const [scope, level] of Object.entries(required.scopes)) {
        if (PERMISSION_RANK[level] === 0) continue;
        const granted = callerPerm.scopes[scope] ?? 'none';
        if (PERMISSION_RANK[granted] < PERMISSION_RANK[level]) {
          errors.push(
            `${callerFile} (job '${job.name}') calls ${calleeFile}, which requires ${scope}: ${level}, but caller only grants ${scope}: ${granted}`,
          );
        }
      }
    }
  }

  return { checked, skipped, errors };
}

// Independent enumeration of local reusable callers, computed from the raw
// workflow text rather than from `parseWorkflowPermissions`: a caller the
// parser silently drops leaves `checked` + `skipped` shorter than this count
// and fails the assertion below. The line scan skips block-scalar content,
// recognizes quoted `uses` keys and quoted values, and counts only the
// job-level `uses` key (four-space indent under `jobs:`); a `with:` input or
// `env:`/`secrets:`/`outputs:`/`services:` entry named `uses` at deeper indent
// is not a caller and must not inflate the population.
function countLocalReusableWorkflowCalls(dir) {
  let count = 0;
  for (const file of readdirSync(dir).sort()) {
    if (!/\.ya?ml$/.test(file)) continue;
    const lines = readFileSync(join(dir, file), 'utf8').split(/\r?\n/);
    let blockScalarIndent = null;
    for (const line of lines) {
      if (!line.trim()) continue;
      const indent = line.match(/^ */)[0].length;
      if (blockScalarIndent !== null) {
        if (indent > blockScalarIndent) continue;
        blockScalarIndent = null;
      }
      if (/^\s*#/.test(line)) continue;
      if (
        /^ {4}(["']?)uses\1\s*:\s*["']?\.\/\.github\/workflows\//.test(line)
      ) {
        count++;
      }
      if (/:\s*[|>][+-]?\d*\s*(?:#.*)?$/.test(line)) {
        blockScalarIndent = indent;
      }
    }
  }
  return count;
}

describe('reusable workflow permissions contract', () => {
  it('ensures every local reusable workflow caller grants a superset of callee permissions', () => {
    const { checked, skipped, errors } =
      checkReusableWorkflowPermissions(workflowsDir);
    assert.ok(
      checked.includes('qwen-triage.yml:approval-gate->approval-gate.yml'),
      'expected qwen-triage.yml -> approval-gate.yml call to be checked',
    );
    assert.ok(
      checked.includes(
        'release.yml:audio_capture_prebuilds->audio-capture-prebuilds.yml',
      ),
      'expected release.yml -> audio-capture-prebuilds.yml call to be checked',
    );
    assert.equal(
      checked.length + skipped.length,
      countLocalReusableWorkflowCalls(workflowsDir),
      'the sweep must visit every local reusable workflow caller; a shorter checked+skipped list means a caller was silently dropped',
    );
    assert.deepEqual(
      skipped,
      [],
      'every local reusable workflow caller must declare explicit permissions; unresolved callers cannot be verified against repository defaults',
    );
    assert.deepEqual(errors, []);
  });

  it('counts and checks a quoted uses mapping key identically to an unquoted one', (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'reusable-perms-quoted-uses-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    writeFileSync(
      join(dir, 'callee.yml'),
      [
        'on:',
        '  workflow_call:',
        'permissions:',
        "  contents: 'read'",
        'jobs:',
        '  gate:',
        '    runs-on: ubuntu-latest',
      ].join('\n') + '\n',
    );
    writeFileSync(
      join(dir, 'caller.yml'),
      [
        'on:',
        '  push:',
        'jobs:',
        '  caller:',
        '    permissions: { contents: read }',
        '    "uses": ./.github/workflows/callee.yml',
      ].join('\n') + '\n',
    );
    assert.equal(
      countLocalReusableWorkflowCalls(dir),
      1,
      'the coverage counter must recognize a quoted uses mapping key',
    );
    const { checked, skipped, errors } = checkReusableWorkflowPermissions(dir);
    assert.deepEqual(errors, []);
    assert.ok(
      checked.includes('caller.yml:caller->callee.yml'),
      'expected the quoted-uses caller to be checked',
    );
    assert.deepEqual(skipped, []);
  });

  it('does not count uses references inside block scalar step content', (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'reusable-perms-block-scalar-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    writeFileSync(
      join(dir, 'caller.yml'),
      [
        'on:',
        '  push:',
        'jobs:',
        '  build:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - run: |',
        '          echo "uses: ./.github/workflows/callee.yml"',
        '          uses: ./.github/workflows/callee.yml',
      ].join('\n') + '\n',
    );
    assert.equal(
      countLocalReusableWorkflowCalls(dir),
      0,
      'the coverage counter must ignore uses-shaped lines inside block scalars',
    );
  });

  it('skips uses-shaped content inside a job-level block scalar without dropping the real caller', (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'reusable-perms-job-block-scalar-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    writeFileSync(
      join(dir, 'leaf.yml'),
      [
        'on:',
        '  workflow_call:',
        'jobs:',
        '  gate:',
        '    runs-on: ubuntu-latest',
      ].join('\n') + '\n',
    );
    writeFileSync(
      join(dir, 'caller.yml'),
      [
        'on:',
        '  push:',
        'jobs:',
        '  build:',
        '    runs-on: ubuntu-latest',
        '    name: |',
        '      uses: ./.github/workflows/leaf.yml',
        '      permissions: write-all',
        '    permissions:',
        '      contents: read',
        '    uses: ./.github/workflows/leaf.yml',
      ].join('\n') + '\n',
    );
    const { checked, skipped, errors } = checkReusableWorkflowPermissions(dir);
    assert.deepEqual(errors, []);
    assert.deepEqual(skipped, []);
    assert.deepEqual(checked, ['caller.yml:build->leaf.yml']);
  });

  it('catches the #19687/#19721 startup_failure when a caller omits a permission added to the callee', (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'reusable-perms-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    writeFileSync(
      join(dir, 'approval-gate.yml'),
      [
        'on:',
        '  workflow_call:',
        'permissions:',
        "  contents: 'read'",
        "  pull-requests: 'read'",
        "  issues: 'read'",
        "  statuses: 'write'",
        'jobs:',
        '  gate:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - run: echo ok',
      ].join('\n') + '\n',
    );
    writeFileSync(
      join(dir, 'qwen-triage.yml'),
      [
        'on:',
        '  pull_request_target:',
        'permissions:',
        "  contents: 'read'",
        "  issues: 'write'",
        'jobs:',
        '  approval-gate:',
        '    permissions:',
        "      contents: 'read'",
        "      pull-requests: 'read'",
        "      statuses: 'write'",
        "    uses: './.github/workflows/approval-gate.yml'",
      ].join('\n') + '\n',
    );
    const { errors } = checkReusableWorkflowPermissions(dir);
    assert.equal(errors.length, 1);
    assert.match(
      errors[0],
      /qwen-triage\.yml \(job 'approval-gate'\) calls approval-gate\.yml, which requires issues: read, but caller only grants issues: none/,
    );
  });

  it('enforces callee job-level, nested reusable, and read-all/empty caller permission bounds', (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'reusable-perms-nested-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    writeFileSync(
      join(dir, 'leaf.yml'),
      [
        'on:',
        '  workflow_call:',
        'jobs:',
        '  post:',
        '    permissions:',
        '      statuses: write',
        '    runs-on: ubuntu-latest',
      ].join('\n') + '\n',
    );
    writeFileSync(
      join(dir, 'middle.yml'),
      [
        'on:',
        '  workflow_call:',
        'permissions:',
        '  contents: read',
        'jobs:',
        '  delegate:',
        '    permissions:',
        '      statuses: write',
        '    uses: ./.github/workflows/leaf.yml',
      ].join('\n') + '\n',
    );
    writeFileSync(
      join(dir, 'caller.yml'),
      [
        'on:',
        '  push:',
        'permissions: read-all',
        'jobs:',
        '  inherited_read_all:',
        '    uses: ./.github/workflows/middle.yml',
        '  explicit_empty:',
        '    permissions: {}',
        '    uses: ./.github/workflows/middle.yml',
        '  sufficient:',
        '    permissions: { contents: read, statuses: write }',
        '    uses: ./.github/workflows/middle.yml',
      ].join('\n') + '\n',
    );
    const { errors } = checkReusableWorkflowPermissions(dir);
    // `middle.yml`'s `delegate` job declares `permissions: { statuses: write }`,
    // which overrides the workflow-level `contents: read` rather than
    // augmenting it, so the callee only requires `statuses: write`.
    assert.equal(errors.length, 2);
    assert.ok(
      errors.some(
        (e) =>
          e.includes("job 'inherited_read_all'") &&
          e.includes('statuses: write'),
      ),
    );
    assert.ok(
      errors.some(
        (e) =>
          e.includes("job 'explicit_empty'") && e.includes('statuses: write'),
      ),
    );
    assert.ok(!errors.some((e) => e.includes("job 'sufficient'")));
  });

  it('aggregates a transitive callee permission through nested reusable workflows', (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'reusable-perms-transitive-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    writeFileSync(
      join(dir, 'leaf.yml'),
      [
        'on:',
        '  workflow_call:',
        'jobs:',
        '  post:',
        '    permissions:',
        '      statuses: write',
        '    runs-on: ubuntu-latest',
      ].join('\n') + '\n',
    );
    writeFileSync(
      join(dir, 'middle.yml'),
      [
        'on:',
        '  workflow_call:',
        'permissions:',
        '  contents: read',
        'jobs:',
        '  delegate:',
        '    uses: ./.github/workflows/leaf.yml',
      ].join('\n') + '\n',
    );
    writeFileSync(
      join(dir, 'caller.yml'),
      [
        'on:',
        '  push:',
        'jobs:',
        '  missing_transitive:',
        '    permissions: { contents: read }',
        '    uses: ./.github/workflows/middle.yml',
        '  sufficient:',
        '    permissions: { contents: read, statuses: write }',
        '    uses: ./.github/workflows/middle.yml',
      ].join('\n') + '\n',
    );
    const { errors } = checkReusableWorkflowPermissions(dir);
    // `statuses: write` is required only by leaf.yml and is not declared by
    // middle.yml; the caller must still grant it because the checker
    // aggregates transitive callee permissions.
    assert.ok(
      errors.some(
        (e) =>
          e.includes("job 'missing_transitive'") &&
          e.includes('statuses: write'),
      ),
    );
    assert.ok(!errors.some((e) => e.includes("job 'sufficient'")));
  });

  it('uses job-level precedence when a callee job narrows its workflow-level permissions', (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'reusable-perms-narrow-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    writeFileSync(
      join(dir, 'narrow-callee.yml'),
      [
        'on:',
        '  workflow_call:',
        'permissions:',
        '  contents: write',
        'jobs:',
        '  build:',
        '    permissions:',
        '      contents: read',
        '    runs-on: ubuntu-latest',
      ].join('\n') + '\n',
    );
    writeFileSync(
      join(dir, 'caller.yml'),
      [
        'on:',
        '  push:',
        'jobs:',
        '  sufficient_read:',
        '    permissions: { contents: read }',
        '    uses: ./.github/workflows/narrow-callee.yml',
        '  insufficient_none:',
        '    permissions: { contents: none }',
        '    uses: ./.github/workflows/narrow-callee.yml',
      ].join('\n') + '\n',
    );
    const { errors } = checkReusableWorkflowPermissions(dir);
    // The callee's only job narrows workflow-level `contents: write` down to
    // `read`, so a caller granting `read` is sufficient; only the caller
    // granting `none` is rejected.
    assert.equal(errors.length, 1);
    assert.ok(
      errors.some(
        (e) =>
          e.includes("job 'insufficient_none'") && e.includes('contents: read'),
      ),
    );
    assert.ok(!errors.some((e) => e.includes("job 'sufficient_read'")));
  });

  it('fails closed on unsupported inline job mappings instead of silently skipping them', (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'reusable-perms-inline-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    writeFileSync(
      join(dir, 'caller.yml'),
      [
        'on:',
        '  push:',
        'jobs:',
        '  inline: { uses: ./.github/workflows/leaf.yml }',
      ].join('\n') + '\n',
    );
    writeFileSync(
      join(dir, 'leaf.yml'),
      [
        'on:',
        '  workflow_call:',
        'jobs:',
        '  gate:',
        '    runs-on: ubuntu-latest',
      ].join('\n') + '\n',
    );
    assert.throws(
      () => checkReusableWorkflowPermissions(dir),
      /unsupported inline mapping for job 'inline'/,
    );
  });

  it('fails closed on unrecognized job mapping keys instead of silently dropping them', (t) => {
    const cases = [
      {
        label: 'dotted_job_key',
        caller: [
          'on:',
          '  push:',
          'jobs:',
          '  build.job:',
          '    runs-on: ubuntu-latest',
        ],
      },
      {
        label: 'quoted_job_key_with_space',
        caller: [
          'on:',
          '  push:',
          'jobs:',
          '  "build job":',
          '    runs-on: ubuntu-latest',
        ],
      },
    ];
    for (const { label, caller } of cases) {
      const dir = mkdtempSync(
        join(tmpdir(), `reusable-perms-job-key-${label}-`),
      );
      t.after(() => rmSync(dir, { recursive: true, force: true }));
      writeFileSync(join(dir, 'caller.yml'), caller.join('\n') + '\n');
      assert.throws(
        () => checkReusableWorkflowPermissions(dir),
        /unsupported job mapping/,
        `${label} should fail closed`,
      );
    }
  });

  it('reports callers without explicit permissions as unverified instead of checked', (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'reusable-perms-unverified-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    writeFileSync(
      join(dir, 'callee.yml'),
      [
        'on:',
        '  workflow_call:',
        'permissions:',
        "  contents: 'read'",
        'jobs:',
        '  gate:',
        '    runs-on: ubuntu-latest',
      ].join('\n') + '\n',
    );
    writeFileSync(
      join(dir, 'caller.yml'),
      [
        'on:',
        '  push:',
        'jobs:',
        '  unverified:',
        '    uses: ./.github/workflows/callee.yml',
      ].join('\n') + '\n',
    );
    const { checked, skipped, errors } = checkReusableWorkflowPermissions(dir);
    assert.deepEqual(errors, []);
    assert.ok(
      skipped.includes('caller.yml:unverified->callee.yml'),
      'expected the unverified caller to be reported as skipped',
    );
    assert.ok(
      !checked.includes('caller.yml:unverified->callee.yml'),
      'unverified caller must not be reported as checked',
    );
  });

  it('fails closed on uses values the dependency-free parser cannot resolve', (t) => {
    const cases = [
      ['folded_caller', ['    uses: >-', '      ./.github/workflows/leaf.yml']],
      ['alias_caller', ['    uses: *precheck']],
      ['tagged_caller', ['    uses: !!str ./.github/workflows/leaf.yml']],
    ];
    for (const [jobName, usesLines] of cases) {
      const dir = mkdtempSync(
        join(tmpdir(), `reusable-perms-uses-${jobName}-`),
      );
      t.after(() => rmSync(dir, { recursive: true, force: true }));
      writeFileSync(
        join(dir, 'leaf.yml'),
        [
          'on:',
          '  workflow_call:',
          'jobs:',
          '  gate:',
          '    runs-on: ubuntu-latest',
        ].join('\n') + '\n',
      );
      writeFileSync(
        join(dir, 'caller.yml'),
        ['on:', '  push:', 'jobs:', `  ${jobName}:`, ...usesLines].join('\n') +
          '\n',
      );
      assert.throws(
        () => checkReusableWorkflowPermissions(dir),
        /unsupported uses value/,
        `${jobName} should fail closed`,
      );
    }
  });

  it('fails closed on prototype-chain permission levels instead of accepting them', (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'reusable-perms-level-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    writeFileSync(
      join(dir, 'leaf.yml'),
      [
        'on:',
        '  workflow_call:',
        'permissions:',
        '  statuses: constructor',
        'jobs:',
        '  gate:',
        '    runs-on: ubuntu-latest',
      ].join('\n') + '\n',
    );
    writeFileSync(
      join(dir, 'caller.yml'),
      [
        'on:',
        '  push:',
        'permissions:',
        "  contents: 'read'",
        'jobs:',
        '  caller:',
        '    uses: ./.github/workflows/leaf.yml',
      ].join('\n') + '\n',
    );
    assert.throws(
      () => checkReusableWorkflowPermissions(dir),
      /unsupported permission level 'constructor'/,
    );
  });

  it('fails closed on pinned same-repo reusable workflow references', (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'reusable-perms-pinned-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    writeFileSync(
      join(dir, 'leaf.yml'),
      [
        'on:',
        '  workflow_call:',
        'permissions:',
        '  statuses: write',
        'jobs:',
        '  gate:',
        '    runs-on: ubuntu-latest',
      ].join('\n') + '\n',
    );
    writeFileSync(
      join(dir, 'caller.yml'),
      [
        'on:',
        '  push:',
        'jobs:',
        '  caller:',
        '    permissions:',
        '      contents: read',
        '    uses: QwenLM/qwen-code/.github/workflows/leaf.yml@abc',
      ].join('\n') + '\n',
    );
    assert.throws(
      () => checkReusableWorkflowPermissions(dir),
      /unsupported reusable workflow reference/,
    );
  });

  it('fails closed on permission and jobs shapes the parser cannot model', (t) => {
    const cases = [
      {
        label: 'bare_permissions_level',
        workflow: [
          'on:',
          '  push:',
          'permissions: read',
          'jobs:',
          '  build:',
          '    runs-on: ubuntu-latest',
        ],
        pattern: /unsupported permissions value 'read'/,
      },
      {
        label: 'list_permissions_line',
        workflow: [
          'on:',
          '  push:',
          'permissions:',
          '  - contents: read',
          'jobs:',
          '  build:',
          '    runs-on: ubuntu-latest',
        ],
        pattern: /unsupported permissions line/,
      },
      {
        label: 'inline_jobs_mapping',
        workflow: [
          'on:',
          '  push:',
          'jobs: { build: { runs-on: ubuntu-latest } }',
        ],
        pattern: /unsupported inline jobs mapping/,
      },
    ];
    for (const { label, workflow, pattern } of cases) {
      const dir = mkdtempSync(join(tmpdir(), `reusable-perms-shape-${label}-`));
      t.after(() => rmSync(dir, { recursive: true, force: true }));
      writeFileSync(join(dir, 'caller.yml'), workflow.join('\n') + '\n');
      assert.throws(
        () => checkReusableWorkflowPermissions(dir),
        pattern,
        `${label} should fail closed`,
      );
    }
  });

  it('fails closed on tagged mapping keys instead of silently dropping them', (t) => {
    const cases = [
      {
        label: 'tagged_uses_key',
        caller: [
          'on:',
          '  push:',
          'jobs:',
          '  caller:',
          '    !!str uses: ./.github/workflows/leaf.yml',
        ],
      },
      {
        label: 'tagged_job_key',
        caller: [
          'on:',
          '  push:',
          'jobs:',
          '  !!str caller:',
          '    uses: ./.github/workflows/leaf.yml',
        ],
      },
      {
        label: 'tagged_jobs_key',
        caller: [
          'on:',
          '  push:',
          '!!str jobs:',
          '  caller:',
          '    uses: ./.github/workflows/leaf.yml',
        ],
      },
      {
        label: 'tagged_permissions_key',
        caller: [
          'on:',
          '  push:',
          '!!str permissions: read-all',
          'jobs:',
          '  caller:',
          '    uses: ./.github/workflows/leaf.yml',
        ],
      },
    ];
    for (const { label, caller } of cases) {
      const dir = mkdtempSync(join(tmpdir(), `reusable-perms-key-${label}-`));
      t.after(() => rmSync(dir, { recursive: true, force: true }));
      writeFileSync(
        join(dir, 'leaf.yml'),
        [
          'on:',
          '  workflow_call:',
          'jobs:',
          '  gate:',
          '    runs-on: ubuntu-latest',
        ].join('\n') + '\n',
      );
      writeFileSync(join(dir, 'caller.yml'), caller.join('\n') + '\n');
      assert.throws(
        () => checkReusableWorkflowPermissions(dir),
        /unsupported tag or anchor on mapping key/,
        `${label} should fail closed`,
      );
    }
  });

  it('fails closed on anchored mapping keys instead of silently dropping them', (t) => {
    const cases = [
      {
        label: 'anchored_uses_key',
        caller: [
          'on:',
          '  push:',
          'jobs:',
          '  caller:',
          '    &a uses: ./.github/workflows/leaf.yml',
        ],
      },
      {
        label: 'anchored_job_key',
        caller: [
          'on:',
          '  push:',
          'jobs:',
          '  &a caller:',
          '    uses: ./.github/workflows/leaf.yml',
        ],
      },
      {
        label: 'anchored_jobs_key',
        caller: [
          'on:',
          '  push:',
          '&a jobs:',
          '  caller:',
          '    uses: ./.github/workflows/leaf.yml',
        ],
      },
    ];
    for (const { label, caller } of cases) {
      const dir = mkdtempSync(
        join(tmpdir(), `reusable-perms-anchor-${label}-`),
      );
      t.after(() => rmSync(dir, { recursive: true, force: true }));
      writeFileSync(
        join(dir, 'leaf.yml'),
        [
          'on:',
          '  workflow_call:',
          'jobs:',
          '  gate:',
          '    runs-on: ubuntu-latest',
        ].join('\n') + '\n',
      );
      writeFileSync(join(dir, 'caller.yml'), caller.join('\n') + '\n');
      assert.throws(
        () => checkReusableWorkflowPermissions(dir),
        /unsupported tag or anchor on mapping key/,
        `${label} should fail closed`,
      );
    }
  });

  it('fails closed on quoted node-property-prefixed mapping keys instead of silently dropping them', (t) => {
    const cases = [
      {
        label: 'tagged_quoted_jobs_key',
        caller: [
          'on:',
          '  push:',
          "!!str 'jobs':",
          '  caller:',
          '    permissions:',
          '      contents: read',
          '    uses: ./.github/workflows/leaf.yml',
        ],
      },
      {
        label: 'tagged_quoted_uses_key',
        caller: [
          'on:',
          '  push:',
          'jobs:',
          '  caller:',
          '    permissions:',
          '      contents: read',
          "    !!str 'uses': ./.github/workflows/leaf.yml",
        ],
      },
      {
        label: 'anchored_quoted_jobs_key',
        caller: [
          'on:',
          '  push:',
          "&a 'jobs':",
          '  caller:',
          '    permissions:',
          '      contents: read',
          '    uses: ./.github/workflows/leaf.yml',
        ],
      },
      {
        label: 'anchored_quoted_uses_key',
        caller: [
          'on:',
          '  push:',
          'jobs:',
          '  caller:',
          '    permissions:',
          '      contents: read',
          "    &a 'uses': ./.github/workflows/leaf.yml",
        ],
      },
      {
        label: 'tagged_quoted_permissions_key',
        caller: [
          'on:',
          '  push:',
          'permissions:',
          '  contents: write',
          'jobs:',
          '  caller:',
          "    !!str 'permissions':",
          '      contents: none',
          '    uses: ./.github/workflows/leaf.yml',
        ],
      },
      {
        label: 'anchored_quoted_permissions_key',
        caller: [
          'on:',
          '  push:',
          'permissions:',
          '  contents: write',
          'jobs:',
          '  caller:',
          "    &a 'permissions':",
          '      contents: none',
          '    uses: ./.github/workflows/leaf.yml',
        ],
      },
      {
        label: 'tagged_double_quoted_jobs_key',
        caller: [
          'on:',
          '  push:',
          '!!str "jobs":',
          '  caller:',
          '    permissions:',
          '      contents: read',
          '    uses: ./.github/workflows/leaf.yml',
        ],
      },
      {
        label: 'tagged_double_quoted_uses_key',
        caller: [
          'on:',
          '  push:',
          'jobs:',
          '  caller:',
          '    permissions:',
          '      contents: read',
          '    !!str "uses": ./.github/workflows/leaf.yml',
        ],
      },
      {
        label: 'tagged_double_quoted_permissions_key',
        caller: [
          'on:',
          '  push:',
          'permissions:',
          '  contents: write',
          'jobs:',
          '  caller:',
          '    !!str "permissions":',
          '      contents: none',
          '    uses: ./.github/workflows/leaf.yml',
        ],
      },
    ];
    for (const { label, caller } of cases) {
      const dir = mkdtempSync(
        join(tmpdir(), `reusable-perms-quoted-key-${label}-`),
      );
      t.after(() => rmSync(dir, { recursive: true, force: true }));
      writeFileSync(
        join(dir, 'leaf.yml'),
        [
          'on:',
          '  workflow_call:',
          'jobs:',
          '  gate:',
          '    runs-on: ubuntu-latest',
        ].join('\n') + '\n',
      );
      writeFileSync(join(dir, 'caller.yml'), caller.join('\n') + '\n');
      assert.throws(
        () => checkReusableWorkflowPermissions(dir),
        /unsupported tag or anchor on mapping key/,
        `${label} should fail closed`,
      );
    }
  });

  it('fails closed on structural keys at unexpected indentation instead of silently skipping them', (t) => {
    const cases = [
      {
        label: 'uses_shifted_to_indent_6',
        caller: [
          'on:',
          '  push:',
          'jobs:',
          '  caller:',
          '      uses: ./.github/workflows/leaf.yml',
        ],
        pattern: /unsupported 'uses' indentation \(6 spaces\)/,
      },
      {
        label: 'orphan_uses_at_indent_4',
        caller: [
          'on:',
          '  push:',
          'jobs:',
          '    uses: ./.github/workflows/leaf.yml',
        ],
        pattern: /unsupported 'uses' indentation \(4 spaces\)/,
      },
      {
        label: 'permissions_shifted_to_indent_6',
        caller: [
          'on:',
          '  push:',
          'jobs:',
          '  caller:',
          '      permissions: read-all',
        ],
        pattern: /unsupported 'permissions' indentation \(6 spaces\)/,
      },
      {
        label: 'orphan_permissions_at_indent_4',
        caller: ['on:', '  push:', 'jobs:', '    permissions: read-all'],
        pattern: /unsupported 'permissions' indentation \(4 spaces\)/,
      },
    ];
    for (const { label, caller, pattern } of cases) {
      const dir = mkdtempSync(
        join(tmpdir(), `reusable-perms-indent-${label}-`),
      );
      t.after(() => rmSync(dir, { recursive: true, force: true }));
      writeFileSync(
        join(dir, 'leaf.yml'),
        [
          'on:',
          '  workflow_call:',
          'jobs:',
          '  gate:',
          '    runs-on: ubuntu-latest',
        ].join('\n') + '\n',
      );
      writeFileSync(join(dir, 'caller.yml'), caller.join('\n') + '\n');
      assert.throws(
        () => checkReusableWorkflowPermissions(dir),
        pattern,
        `${label} should fail closed`,
      );
    }
  });

  it('ignores step-level action uses and with inputs that reuse structural key names', (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'reusable-perms-step-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    writeFileSync(
      join(dir, 'caller.yml'),
      [
        'on:',
        '  push:',
        'jobs:',
        '  build:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - name: example',
        '        uses: actions/checkout@v4',
        '        with:',
        '          permissions: read-all',
      ].join('\n') + '\n',
    );
    const { checked, skipped, errors } = checkReusableWorkflowPermissions(dir);
    assert.deepEqual(errors, []);
    assert.deepEqual(checked, []);
    assert.deepEqual(skipped, []);
  });

  it('ignores job-level with inputs and env vars that reuse structural key names', (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'reusable-perms-job-nested-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    writeFileSync(
      join(dir, 'callee.yml'),
      [
        'on:',
        '  workflow_call:',
        'jobs:',
        '  gate:',
        '    runs-on: ubuntu-latest',
      ].join('\n') + '\n',
    );
    writeFileSync(
      join(dir, 'caller.yml'),
      [
        'on:',
        '  push:',
        'jobs:',
        '  build:',
        '    uses: ./.github/workflows/callee.yml',
        '    with:',
        '      permissions: read-all',
        '    env:',
        '      uses: checkout',
      ].join('\n') + '\n',
    );
    const { checked, skipped, errors } = checkReusableWorkflowPermissions(dir);
    assert.deepEqual(errors, []);
    assert.deepEqual(checked, []);
    assert.deepEqual(skipped, ['caller.yml:build->callee.yml']);
  });

  it('counts only job-level uses keys, not with/env entries named uses, and reconciles checked+skipped against the population', (t) => {
    const dir = mkdtempSync(
      join(tmpdir(), 'reusable-perms-nested-uses-count-'),
    );
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    writeFileSync(
      join(dir, 'leaf.yml'),
      [
        'on:',
        '  workflow_call:',
        'jobs:',
        '  gate:',
        '    runs-on: ubuntu-latest',
      ].join('\n') + '\n',
    );
    writeFileSync(
      join(dir, 'caller.yml'),
      [
        'on:',
        '  push:',
        'jobs:',
        '  checked_caller:',
        '    permissions: { contents: read }',
        '    uses: ./.github/workflows/leaf.yml',
        '    with:',
        '      uses: ./.github/workflows/leaf.yml',
        '  unverified_caller:',
        '    uses: ./.github/workflows/leaf.yml',
        '    env:',
        '      uses: ./.github/workflows/leaf.yml',
      ].join('\n') + '\n',
    );
    assert.equal(
      countLocalReusableWorkflowCalls(dir),
      2,
      'the coverage counter must count only the two job-level uses keys, not the with/env keys named uses',
    );
    const { checked, skipped, errors } = checkReusableWorkflowPermissions(dir);
    assert.deepEqual(errors, []);
    assert.deepEqual(checked, ['caller.yml:checked_caller->leaf.yml']);
    assert.deepEqual(skipped, ['caller.yml:unverified_caller->leaf.yml']);
    assert.equal(
      checked.length + skipped.length,
      countLocalReusableWorkflowCalls(dir),
      'checked + skipped must reconcile with the raw caller population even when skipped is non-empty',
    );
  });

  it('ignores job-level service identifiers that reuse structural key names', (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'reusable-perms-service-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    writeFileSync(
      join(dir, 'caller.yml'),
      [
        'on:',
        '  push:',
        'jobs:',
        '  build:',
        '    runs-on: ubuntu-latest',
        '    services:',
        '      uses:',
        '        image: postgres:16',
        '      permissions:',
        '        image: redis:7',
      ].join('\n') + '\n',
    );
    const { checked, skipped, errors } = checkReusableWorkflowPermissions(dir);
    assert.deepEqual(errors, []);
    assert.deepEqual(checked, []);
    assert.deepEqual(skipped, []);
  });

  it('enforces read-all and write-all callee requirements, including transitive aggregation', (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'reusable-perms-alllevel-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    writeFileSync(
      join(dir, 'read-all-callee.yml'),
      [
        'on:',
        '  workflow_call:',
        'permissions: read-all',
        'jobs:',
        '  gate:',
        '    runs-on: ubuntu-latest',
      ].join('\n') + '\n',
    );
    writeFileSync(
      join(dir, 'write-all-leaf.yml'),
      [
        'on:',
        '  workflow_call:',
        'permissions: write-all',
        'jobs:',
        '  gate:',
        '    runs-on: ubuntu-latest',
      ].join('\n') + '\n',
    );
    writeFileSync(
      join(dir, 'middle.yml'),
      [
        'on:',
        '  workflow_call:',
        'permissions:',
        '  contents: read',
        'jobs:',
        '  delegate:',
        '    uses: ./.github/workflows/write-all-leaf.yml',
      ].join('\n') + '\n',
    );
    writeFileSync(
      join(dir, 'caller.yml'),
      [
        'on:',
        '  push:',
        'jobs:',
        '  read_all_callee:',
        '    permissions: { contents: read }',
        '    uses: ./.github/workflows/read-all-callee.yml',
        '  write_all_callee:',
        '    permissions: read-all',
        '    uses: ./.github/workflows/write-all-leaf.yml',
        '  transitive_write_all:',
        '    permissions: { contents: read }',
        '    uses: ./.github/workflows/middle.yml',
      ].join('\n') + '\n',
    );
    const { errors } = checkReusableWorkflowPermissions(dir);
    assert.ok(
      errors.some(
        (e) =>
          e.includes("job 'read_all_callee'") &&
          e.includes(
            'requires read-all, but caller declares an explicit permission map',
          ),
      ),
    );
    assert.ok(
      errors.some(
        (e) =>
          e.includes("job 'write_all_callee'") &&
          e.includes('requires write-all, but caller only grants read-all'),
      ),
    );
    assert.ok(
      errors.some(
        (e) =>
          e.includes("job 'transitive_write_all'") &&
          e.includes(
            'requires write-all, but caller declares an explicit permission map',
          ),
      ),
    );
  });

  it('accepts a read-all caller calling a read-only callee', (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'reusable-perms-read-all-ok-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    writeFileSync(
      join(dir, 'leaf.yml'),
      [
        'on:',
        '  workflow_call:',
        'permissions:',
        '  contents: read',
        'jobs:',
        '  gate:',
        '    runs-on: ubuntu-latest',
      ].join('\n') + '\n',
    );
    writeFileSync(
      join(dir, 'caller.yml'),
      [
        'on:',
        '  push:',
        'jobs:',
        '  reader:',
        '    permissions: read-all',
        '    uses: ./.github/workflows/leaf.yml',
      ].join('\n') + '\n',
    );
    const { checked, skipped, errors } = checkReusableWorkflowPermissions(dir);
    assert.deepEqual(errors, []);
    assert.ok(
      checked.includes('caller.yml:reader->leaf.yml'),
      'expected the read-all caller to be checked',
    );
    assert.deepEqual(skipped, []);
  });

  it('fails closed on a four-space-indented job instead of silently dropping its caller', (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'reusable-perms-four-space-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    writeFileSync(
      join(dir, 'leaf.yml'),
      [
        'on:',
        '  workflow_call:',
        'jobs:',
        '  gate:',
        '    runs-on: ubuntu-latest',
      ].join('\n') + '\n',
    );
    writeFileSync(
      join(dir, 'caller.yml'),
      [
        'on:',
        '  push:',
        'jobs:',
        '    caller:',
        '        permissions:',
        '            contents: read',
        '        uses: ./.github/workflows/leaf.yml',
      ].join('\n') + '\n',
    );
    assert.throws(
      () => checkReusableWorkflowPermissions(dir),
      /unsupported job indentation \(4 spaces\)/,
    );
  });

  it('fails closed when a caller references a missing local reusable workflow', (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'reusable-perms-missing-callee-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    writeFileSync(
      join(dir, 'caller.yml'),
      [
        'on:',
        '  push:',
        'jobs:',
        '  caller:',
        '    permissions: { contents: read }',
        '    uses: ./.github/workflows/nope.yml',
      ].join('\n') + '\n',
    );
    assert.throws(
      () => checkReusableWorkflowPermissions(dir),
      /Referenced local reusable workflow 'nope\.yml' does not exist/,
    );
  });

  it('fails closed on a flow permissions entry without a level', (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'reusable-perms-flow-entry-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    writeFileSync(
      join(dir, 'caller.yml'),
      [
        'on:',
        '  push:',
        'permissions: { contents }',
        'jobs:',
        '  build:',
        '    runs-on: ubuntu-latest',
      ].join('\n') + '\n',
    );
    assert.throws(
      () => checkReusableWorkflowPermissions(dir),
      /unsupported flow permissions entry 'contents'/,
    );
  });

  it('registers check-reusable-workflow-permissions.test.mjs in both HELPER_TESTS lists in ci.yml', () => {
    const ciYml = readFileSync(ciWorkflowPath, 'utf8');
    for (const key of ['HELPER_TESTS_DEP_FREE', 'HELPER_TESTS']) {
      const match = new RegExp(`^  ${key}:\\s*'([^']+)'`, 'm').exec(ciYml);
      assert.ok(match, `missing ${key} in ci.yml`);
      assert.ok(
        match[1]
          .split(/\s+/)
          .includes(
            '.github/scripts/check-reusable-workflow-permissions.test.mjs',
          ),
        `${key} must include .github/scripts/check-reusable-workflow-permissions.test.mjs`,
      );
    }
  });
});
