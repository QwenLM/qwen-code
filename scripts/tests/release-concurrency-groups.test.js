/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

const WORKFLOWS_DIR = '.github/workflows';

function listReleaseListenerWorkflows() {
  const listeners = [];
  for (const name of readdirSync(WORKFLOWS_DIR).sort()) {
    if (!name.endsWith('.yml') && !name.endsWith('.yaml')) continue;
    const path = join(WORKFLOWS_DIR, name);
    const doc = parse(readFileSync(path, 'utf8'));
    const on = doc?.on;
    const listensToRelease =
      on === 'release' ||
      (Array.isArray(on) && on.includes('release')) ||
      (on &&
        typeof on === 'object' &&
        Object.prototype.hasOwnProperty.call(on, 'release'));
    if (listensToRelease) {
      listeners.push({ name, path, doc });
    }
  }
  return listeners;
}

// Minimal evaluator for GitHub Actions expressions used in concurrency groups.
function evalActionsExpression(source, ctx) {
  const tokens = [];
  let i = 0;
  while (i < source.length) {
    const ch = source[i];
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (ch === "'") {
      let str = '';
      i += 1;
      while (i < source.length) {
        if (source[i] === "'" && source[i + 1] === "'") {
          str += "'";
          i += 2;
        } else if (source[i] === "'") {
          i += 1;
          break;
        } else {
          str += source[i];
          i += 1;
        }
      }
      tokens.push({ type: 'string', value: str });
      continue;
    }
    const two = source.slice(i, i + 2);
    if (two === '&&' || two === '||' || two === '==' || two === '!=') {
      tokens.push({ type: 'op', value: two });
      i += 2;
      continue;
    }
    if ('(),!.'.includes(ch)) {
      tokens.push({ type: 'punct', value: ch });
      i += 1;
      continue;
    }
    const ident = /^[A-Za-z_][A-Za-z0-9_-]*/.exec(source.slice(i));
    if (ident) {
      tokens.push({ type: 'ident', value: ident[0] });
      i += ident[0].length;
      continue;
    }
    const num = /^[0-9]+(?:\.[0-9]+)?/.exec(source.slice(i));
    if (num) {
      tokens.push({ type: 'number', value: Number(num[0]) });
      i += num[0].length;
      continue;
    }
    throw new Error(`Unexpected token at ${i} in expression: ${source}`);
  }

  let pos = 0;
  const peek = () => tokens[pos];
  const consume = (expected) => {
    const tok = tokens[pos];
    if (expected && tok?.value !== expected) {
      throw new Error(
        `Expected '${expected}', got '${tok?.value ?? 'EOF'}' in: ${source}`,
      );
    }
    pos += 1;
    return tok;
  };

  function isTruthy(val) {
    return Boolean(val);
  }

  function toActionsNumber(val) {
    if (val === null || val === undefined || val === '') return 0;
    if (typeof val === 'boolean') return val ? 1 : 0;
    if (typeof val === 'number') return val;
    if (typeof val === 'string') {
      const trimmed = val.trim();
      return trimmed === '' ? 0 : Number(trimmed);
    }
    return Number.NaN;
  }

  function actionsEqual(a, b) {
    if (typeof a === 'string' && typeof b === 'string') {
      return a.toLowerCase() === b.toLowerCase();
    }
    if (typeof a === typeof b) {
      return a === b;
    }
    return toActionsNumber(a) === toActionsNumber(b);
  }

  function parseOr() {
    let left = parseAnd();
    while (peek()?.type === 'op' && peek().value === '||') {
      consume('||');
      const right = parseAnd();
      left = isTruthy(left) ? left : right;
    }
    return left;
  }

  function parseAnd() {
    let left = parseEquality();
    while (peek()?.type === 'op' && peek().value === '&&') {
      consume('&&');
      const right = parseEquality();
      left = isTruthy(left) ? right : left;
    }
    return left;
  }

  function parseEquality() {
    let left = parseUnary();
    while (
      peek()?.type === 'op' &&
      (peek().value === '==' || peek().value === '!=')
    ) {
      const op = consume().value;
      const right = parseUnary();
      left =
        op === '==' ? actionsEqual(left, right) : !actionsEqual(left, right);
    }
    return left;
  }

  function parseUnary() {
    if (peek()?.type === 'punct' && peek().value === '!') {
      consume('!');
      return !isTruthy(parseUnary());
    }
    return parsePrimary();
  }

  function parsePrimary() {
    const tok = peek();
    if (!tok) {
      throw new Error(`Unexpected end of expression: ${source}`);
    }
    if (tok.type === 'string' || tok.type === 'number') {
      consume();
      return tok.value;
    }
    if (tok.type === 'punct' && tok.value === '(') {
      consume('(');
      const val = parseOr();
      consume(')');
      return val;
    }
    if (tok.type === 'ident') {
      consume();
      if (tok.value === 'true') return true;
      if (tok.value === 'false') return false;
      if (tok.value === 'null') return null;

      if (peek()?.type === 'punct' && peek().value === '(') {
        consume('(');
        const args = [];
        if (!(peek()?.type === 'punct' && peek().value === ')')) {
          args.push(parseOr());
          while (peek()?.type === 'punct' && peek().value === ',') {
            consume(',');
            args.push(parseOr());
          }
        }
        consume(')');
        return callBuiltin(tok.value, args);
      }

      let current = ctx[tok.value];
      while (peek()?.type === 'punct' && peek().value === '.') {
        consume('.');
        const prop = consume();
        current =
          current && typeof current === 'object' ? current[prop.value] : '';
      }
      return current === undefined ? '' : current;
    }
    throw new Error(`Unexpected token '${tok.value}' in: ${source}`);
  }

  function callBuiltin(name, args) {
    switch (name) {
      case 'startsWith':
        return String(args[0] ?? '')
          .toLowerCase()
          .startsWith(String(args[1] ?? '').toLowerCase());
      case 'endsWith':
        return String(args[0] ?? '')
          .toLowerCase()
          .endsWith(String(args[1] ?? '').toLowerCase());
      case 'contains':
        return Array.isArray(args[0])
          ? args[0].some((item) => actionsEqual(item, args[1]))
          : String(args[0] ?? '')
              .toLowerCase()
              .includes(String(args[1] ?? '').toLowerCase());
      case 'join': {
        const sep = args.length > 1 ? String(args[1] ?? '') : ',';
        return Array.isArray(args[0])
          ? args[0].map((v) => String(v ?? '')).join(sep)
          : String(args[0] ?? '');
      }
      case 'toJSON':
        return JSON.stringify(args[0]);
      case 'fromJSON':
        return JSON.parse(String(args[0] ?? 'null'));
      case 'format': {
        const [template, ...rest] = args;
        return String(template ?? '').replace(/\{(\d+)\}/g, (_m, idx) =>
          String(rest[Number(idx)] ?? ''),
        );
      }
      default:
        throw new Error(`Unsupported GitHub Actions function: ${name}`);
    }
  }

  const value = parseOr();
  if (pos !== tokens.length) {
    throw new Error(
      `Trailing token '${tokens[pos].value}' in expression: ${source}`,
    );
  }
  return value;
}

function evalTemplate(template, ctx) {
  return String(template).replace(/\$\{\{([\s\S]*?)\}\}/g, (_match, expr) => {
    const val = evalActionsExpression(expr.trim(), ctx);
    return val == null ? '' : String(val);
  });
}

function evalIfCondition(ifExpr, ctx) {
  const trimmed = String(ifExpr).trim();
  const unwrapped = trimmed.startsWith('${{')
    ? trimmed
        .replace(/^\$\{\{/, '')
        .replace(/\}\}$/, '')
        .trim()
    : trimmed;
  return Boolean(evalActionsExpression(unwrapped, ctx));
}

function releaseContext(
  workflowName,
  {
    tagName,
    prerelease = false,
    repository = 'QwenLM/qwen-code',
    runId = '1001',
    vars = {},
    needs = {},
  },
) {
  return {
    github: {
      workflow: workflowName,
      repository,
      event_name: 'release',
      run_id: runId,
      event: {
        release: {
          tag_name: tagName,
          prerelease,
        },
        inputs: {},
      },
    },
    inputs: {},
    vars,
    needs,
  };
}

function dispatchContext(
  workflowName,
  {
    inputs = {},
    repository = 'QwenLM/qwen-code',
    runId = '2002',
    vars = {},
    needs = {},
  },
) {
  return {
    github: {
      workflow: workflowName,
      repository,
      event_name: 'workflow_dispatch',
      run_id: runId,
      event: {
        release: {},
        inputs,
      },
    },
    inputs,
    vars,
    needs,
  };
}

function evalRel(doc, opts, expr = doc.concurrency.group) {
  return evalTemplate(expr, releaseContext(doc.name, opts));
}

function evalDisp(doc, opts, expr = doc.concurrency.group) {
  return evalTemplate(expr, dispatchContext(doc.name, opts));
}

const listeners = listReleaseListenerWorkflows();

describe('release-listening workflow concurrency groups', () => {
  it('discovers all workflows listening to release events', () => {
    const names = listeners.map((w) => w.name);
    expect(names).toEqual(
      expect.arrayContaining([
        'desktop-release.yml',
        'dsw-swe-verified-release.yml',
        'finalize-release.yml',
        'release-chrome-extension.yml',
        'release-sdk.yml',
        'release-vscode-companion.yml',
        'sync-release-to-oss.yml',
      ]),
    );
  });

  it.each(listeners)(
    '$name never shares a concurrency group between unrelated release tags',
    ({ doc }) => {
      expect(doc.concurrency).toBeDefined();
      expect(doc.concurrency['cancel-in-progress']).toBe(false);

      const workflowName = doc.name;
      const evalGroup = (opts) =>
        evalTemplate(
          doc.concurrency.group,
          releaseContext(workflowName, {
            vars: { RELEASE_DESKTOP_SYNC_PUBLISH: 'true' },
            ...opts,
          }),
        ).toLowerCase();

      const stableCli = evalGroup({ tagName: 'v0.32.0', prerelease: false });
      const unrelatedSamples = [
        { tagName: 'sdk-typescript-v0.1.61', prerelease: false },
        { tagName: 'desktop-v0.32.0', prerelease: false },
        { tagName: 'qwen-next-v1.0.0-beta.1', prerelease: true },
        { tagName: 'cua-driver-rs-v0.1.0', prerelease: false },
        { tagName: 'v0.32.0-preview.0', prerelease: true },
      ];

      expect(stableCli.length).toBeGreaterThan(0);

      const seen = new Map([[stableCli, 'v0.32.0']]);
      for (const sample of unrelatedSamples) {
        const group = evalGroup(sample);
        expect(group.length, sample.tagName).toBeGreaterThan(0);
        expect(
          seen.has(group),
          `${sample.tagName} collided in group "${group}" with ${seen.get(group)}`,
        ).toBe(false);
        seen.set(group, sample.tagName);
      }
    },
  );

  it('keeps cancel-in-progress: false and disjoint group names on every job-level concurrency block in release listeners', () => {
    for (const { name, doc } of listeners) {
      for (const [jobName, job] of Object.entries(doc.jobs ?? {})) {
        if (job?.concurrency) {
          expect(
            job.concurrency['cancel-in-progress'],
            `${name}:${jobName}`,
          ).toBe(false);
          for (const tag of ['v0.32.0', 'stable', 'dispatch']) {
            const ctx = releaseContext(doc.name, {
              tagName: tag,
              vars: { RELEASE_DESKTOP_SYNC_PUBLISH: 'true' },
              needs: {
                prepare: {
                  result: 'success',
                  outputs: {
                    is_stable: 'true',
                    is_dry_run: 'false',
                    already_published: 'false',
                  },
                },
                desktop_shell: { result: 'success', outputs: {} },
                build: { result: 'success', outputs: {} },
                verify_rpm_install: { result: 'success', outputs: {} },
                release_gate: {
                  result: 'success',
                  outputs: { should_run: 'true' },
                },
              },
            });
            const wfGroup = evalTemplate(
              doc.concurrency.group,
              ctx,
            ).toLowerCase();
            const jobGroup = evalTemplate(
              job.concurrency.group,
              ctx,
            ).toLowerCase();
            expect(
              jobGroup,
              `${name}:${jobName} collided with workflow group for tag ${tag}`,
            ).not.toBe(wfGroup);
          }
        }
      }
    }
  });

  it('serializes same-release manual dispatches and release events on tag-scoped workflows', () => {
    const byName = Object.fromEntries(listeners.map((w) => [w.name, w.doc]));

    // finalize-release.yml (model)
    {
      const doc = byName['finalize-release.yml'];
      const rel = evalRel(doc, { tagName: 'v0.32.0' });
      expect(evalDisp(doc, { inputs: { tag: 'v0.32.0' } })).toBe(rel);
      expect(evalRel(doc, { tagName: 'v0.32.1' })).not.toBe(rel);
    }

    // desktop-release.yml: release, draft, and clobber for same version serialize; skipped releases stay isolated
    {
      const doc = byName['desktop-release.yml'];
      const syncVars = { RELEASE_DESKTOP_SYNC_PUBLISH: 'true' };
      const rel = evalRel(doc, { tagName: 'v0.32.0', vars: syncVars });
      const draftNoV = evalDisp(doc, {
        inputs: {
          version: '0.32.0',
          dry_run: false,
          draft: true,
          clobber: false,
          verify_only: false,
        },
      });
      const clobberWithV = evalDisp(doc, {
        inputs: {
          version: 'v0.32.0',
          dry_run: false,
          draft: false,
          clobber: true,
          verify_only: false,
        },
      });
      expect(draftNoV).toBe(rel);
      expect(clobberWithV).toBe(rel);
      expect(evalRel(doc, { tagName: 'v0.32.0', vars: {} })).not.toBe(rel);
      expect(
        evalRel(doc, {
          tagName: 'v0.32.0',
          repository: 'someone/fork',
          vars: syncVars,
        }),
      ).not.toBe(rel);
      expect(evalRel(doc, { tagName: 'v0.32.1', vars: syncVars })).not.toBe(
        rel,
      );
      expect(
        evalDisp(doc, {
          inputs: { version: '0.32.0-verify.1', verify_only: true },
        }),
      ).not.toBe(rel);
      expect(
        evalDisp(doc, {
          inputs: { version: '0.32.0', dry_run: true, verify_only: false },
        }),
      ).not.toBe(rel);

      const pubGroup = doc.jobs.publish.concurrency?.group;
      expect(pubGroup).toBeDefined();
      const succeededNeeds = {
        prepare: { result: 'success', outputs: { already_published: 'false' } },
        desktop_shell: { result: 'success', outputs: {} },
        build: { result: 'success', outputs: {} },
        verify_rpm_install: { result: 'success', outputs: {} },
      };
      const stableFeedA = evalRel(
        doc,
        { tagName: 'v0.32.0', runId: '3001', needs: succeededNeeds },
        pubGroup,
      );
      const stableFeedB = evalDisp(
        doc,
        {
          runId: '3002',
          inputs: {
            version: '0.32.1',
            dry_run: false,
            draft: false,
            prerelease: false,
            verify_only: false,
          },
          needs: succeededNeeds,
        },
        pubGroup,
      );
      const draftPub = evalDisp(
        doc,
        {
          runId: '3003',
          inputs: {
            version: '0.32.1',
            dry_run: false,
            draft: true,
            prerelease: false,
            verify_only: false,
          },
          needs: succeededNeeds,
        },
        pubGroup,
      );
      const prereleasePub = evalDisp(
        doc,
        {
          runId: '3005',
          inputs: {
            version: '0.32.1-rc.1',
            dry_run: false,
            draft: false,
            prerelease: true,
            verify_only: false,
          },
          needs: succeededNeeds,
        },
        pubGroup,
      );
      const skippedPub = evalRel(
        doc,
        {
          tagName: 'qwen-next-v1.0.0-beta.1',
          prerelease: true,
          runId: '3004',
          needs: {
            prepare: { result: 'skipped', outputs: {} },
            desktop_shell: { result: 'skipped', outputs: {} },
            build: { result: 'skipped', outputs: {} },
            verify_rpm_install: { result: 'skipped', outputs: {} },
          },
        },
        pubGroup,
      );
      expect(stableFeedA).toBe(stableFeedB);
      expect(draftPub).not.toBe(stableFeedA);
      expect(prereleasePub).not.toBe(stableFeedA);
      expect(skippedPub).not.toBe(stableFeedA);
      expect(skippedPub).not.toBe(draftPub);
    }

    // release-vscode-companion.yml: same-version dispatches serialize; paused/fork releases and dry runs stay isolated
    {
      const doc = byName['release-vscode-companion.yml'];
      const rel = evalRel(doc, { tagName: 'v0.32.0' });
      expect(
        evalDisp(doc, {
          inputs: { version: '0.32.0', ref: 'main', dry_run: false },
        }),
      ).toBe(rel);
      expect(
        evalDisp(doc, {
          inputs: { version: 'v0.32.0', ref: 'main', dry_run: false },
        }),
      ).toBe(rel);
      expect(
        evalDisp(doc, {
          inputs: { version: '', ref: 'v0.32.0', dry_run: false },
        }),
      ).toBe(rel);
      expect(
        evalRel(doc, {
          tagName: 'v0.32.0',
          vars: { RELEASE_VSCODE_SYNC_PUBLISH: 'false' },
        }),
      ).not.toBe(rel);
      expect(
        evalRel(doc, { tagName: 'v0.32.0', repository: 'someone/fork' }),
      ).not.toBe(rel);
      expect(evalRel(doc, { tagName: 'v0.32.1' })).not.toBe(rel);
      expect(
        evalDisp(doc, {
          inputs: { version: 'v0.32.0', ref: 'main', dry_run: true },
          runId: '9999',
        }),
      ).not.toBe(rel);

      const pubGroup = doc.jobs.publish.concurrency?.group;
      expect(pubGroup).toBeDefined();
      const pubNeeds = (isDryRun) => ({
        prepare: { result: 'success', outputs: { is_dry_run: isDryRun } },
        build: { result: 'success', outputs: {} },
      });
      const pubA = evalRel(
        doc,
        { tagName: 'v0.32.0', runId: '4001', needs: pubNeeds('false') },
        pubGroup,
      );
      const pubB = evalDisp(
        doc,
        {
          runId: '4002',
          inputs: { version: '0.32.1', ref: 'main', dry_run: false },
          needs: pubNeeds('false'),
        },
        pubGroup,
      );
      const dryPub = evalDisp(
        doc,
        {
          runId: '4003',
          inputs: { version: '0.32.1', ref: 'main', dry_run: true },
          needs: pubNeeds('true'),
        },
        pubGroup,
      );
      const skippedPub = evalRel(
        doc,
        {
          tagName: 'qwen-next-v1.0.0-beta.1',
          prerelease: true,
          runId: '4004',
          needs: {
            prepare: { result: 'skipped', outputs: {} },
            build: { result: 'skipped', outputs: {} },
          },
        },
        pubGroup,
      );
      expect(pubA).toBe(pubB);
      expect(dryPub).not.toBe(pubA);
      expect(skippedPub).not.toBe(pubA);
      expect(skippedPub).not.toBe(dryPub);
    }

    // sync-release-to-oss.yml: tag-scoped at workflow level; only stable sync jobs serialize on shared OSS paths
    {
      const doc = byName['sync-release-to-oss.yml'];
      const rel = evalRel(doc, { tagName: 'v0.32.0' });
      expect(evalDisp(doc, { inputs: { tag: 'v0.32.0' } })).toBe(rel);
      expect(evalRel(doc, { tagName: 'v0.32.1' })).not.toBe(rel);

      const syncGroup = doc.jobs.sync.concurrency?.group;
      expect(syncGroup).toBeDefined();
      const stableA = evalRel(
        doc,
        {
          tagName: 'v0.32.0',
          needs: {
            prepare: { result: 'success', outputs: { is_stable: 'true' } },
          },
        },
        syncGroup,
      );
      const stableB = evalRel(
        doc,
        {
          tagName: 'v0.32.1',
          needs: {
            prepare: { result: 'success', outputs: { is_stable: 'true' } },
          },
        },
        syncGroup,
      );
      const preview = evalRel(
        doc,
        {
          tagName: 'v0.32.0-preview.0',
          prerelease: true,
          needs: {
            prepare: { result: 'success', outputs: { is_stable: 'false' } },
          },
        },
        syncGroup,
      );
      const skipped = evalRel(
        doc,
        {
          tagName: 'qwen-next-v1.0.0-beta.1',
          prerelease: true,
          needs: { prepare: { result: 'skipped', outputs: {} } },
        },
        syncGroup,
      );
      expect(stableA).toBe(stableB);
      expect(preview).not.toBe(stableA);
      expect(skipped).not.toBe(stableA);
      expect(skipped).not.toBe(preview);
    }

    // dsw-swe-verified-release.yml: tag-scoped at workflow level; only runnable benchmark dispatches serialize
    {
      const doc = byName['dsw-swe-verified-release.yml'];
      const rel = evalRel(doc, { tagName: 'v0.32.0' });
      expect(evalDisp(doc, { inputs: { release_tag: 'v0.32.0' } })).toBe(rel);
      expect(evalRel(doc, { tagName: 'v0.32.1' })).not.toBe(rel);

      const benchGroup = doc.jobs.benchmark.concurrency?.group;
      expect(benchGroup).toBeDefined();
      const runnableA = evalRel(
        doc,
        {
          tagName: 'v0.32.0',
          needs: {
            release_gate: {
              result: 'success',
              outputs: { should_run: 'true' },
            },
          },
        },
        benchGroup,
      );
      const runnableB = evalDisp(
        doc,
        {
          inputs: { release_tag: 'dsw-eas-tb-smoke-1' },
          needs: {
            release_gate: {
              result: 'success',
              outputs: { should_run: 'true' },
            },
          },
        },
        benchGroup,
      );
      const gatedOut = evalRel(
        doc,
        {
          tagName: 'qwen-next-v1.0.0-beta.1',
          prerelease: true,
          needs: {
            release_gate: {
              result: 'success',
              outputs: { should_run: 'false' },
            },
          },
        },
        benchGroup,
      );
      const skipped = evalRel(
        doc,
        {
          tagName: 'sdk-typescript-v0.1.61',
          needs: { release_gate: { result: 'skipped', outputs: {} } },
        },
        benchGroup,
      );
      expect(runnableA).toBe(runnableB);
      expect(gatedOut).not.toBe(runnableA);
      expect(skipped).not.toBe(runnableA);
      expect(skipped).not.toBe(gatedOut);
    }
  });

  it('serializes real publishes while isolating skipped events and dry runs in release-sdk and release-chrome-extension', () => {
    const byName = Object.fromEntries(listeners.map((w) => [w.name, w.doc]));

    // release-sdk.yml
    {
      const doc = byName['release-sdk.yml'];
      const stableRelA = evalRel(doc, { tagName: 'v0.32.0' });
      const stableRelB = evalRel(doc, { tagName: 'v0.32.1' });
      const stableDisp = evalDisp(doc, {
        inputs: {
          dry_run: false,
          create_nightly_release: false,
          create_preview_release: false,
        },
      });
      const nightly = evalDisp(doc, {
        inputs: { dry_run: false, create_nightly_release: true },
      });
      const preview = evalDisp(doc, {
        inputs: { dry_run: false, create_preview_release: true },
      });
      expect(stableRelA).toBe(stableRelB);
      expect(stableDisp).toBe(stableRelA);
      expect(
        evalRel(doc, {
          tagName: 'v0.32.0',
          vars: { RELEASE_SDK_SYNC_PUBLISH: 'false' },
        }),
      ).not.toBe(stableRelA);
      expect(
        evalRel(doc, { tagName: 'v0.32.0', repository: 'someone/fork' }),
      ).not.toBe(stableRelA);
      expect(
        evalDisp(doc, { inputs: { dry_run: true }, runId: '4444' }),
      ).not.toBe(stableRelA);
      expect(nightly).not.toBe(stableRelA);
      expect(preview).not.toBe(stableRelA);
      expect(nightly).not.toBe(preview);
    }

    // release-chrome-extension.yml
    {
      const doc = byName['release-chrome-extension.yml'];
      const stableRelA = evalRel(doc, { tagName: 'v0.32.0' });
      const stableRelB = evalRel(doc, { tagName: 'v0.32.1' });
      const stableDisp = evalDisp(doc, {
        inputs: { ref: 'main', dry_run: false, publish: true },
      });
      expect(stableRelA).toBe(stableRelB);
      expect(stableDisp).toBe(stableRelA);
      expect(
        evalRel(doc, {
          tagName: 'v0.32.0',
          vars: { RELEASE_CHROME_SYNC_PUBLISH: 'false' },
        }),
      ).not.toBe(stableRelA);
      expect(
        evalRel(doc, { tagName: 'v0.32.0', repository: 'someone/fork' }),
      ).not.toBe(stableRelA);
      expect(
        evalDisp(doc, {
          inputs: { ref: 'main', dry_run: true },
          runId: '5555',
        }),
      ).not.toBe(stableRelA);
    }
  });

  it('declares every needs.<job>.outputs.<name> referenced in job-level concurrency groups', () => {
    for (const { name, doc } of listeners) {
      for (const [jobName, job] of Object.entries(doc.jobs ?? {})) {
        const group = job?.concurrency?.group;
        if (!group) continue;
        const declaredNeeds = new Set(
          Array.isArray(job.needs) ? job.needs : job.needs ? [job.needs] : [],
        );
        for (const match of String(group).matchAll(
          /\bneeds\.([A-Za-z_][A-Za-z0-9_-]*)\.(?:outputs\.([A-Za-z_][A-Za-z0-9_-]*)|result)\b/g,
        )) {
          const [, upstreamJob, outputName] = match;
          expect(
            declaredNeeds.has(upstreamJob),
            `${name}:${jobName} references needs.${upstreamJob} without listing it in needs`,
          ).toBe(true);
          if (outputName) {
            expect(
              Object.prototype.hasOwnProperty.call(
                doc.jobs?.[upstreamJob]?.outputs ?? {},
                outputName,
              ),
              `${name}:${jobName} reads needs.${upstreamJob}.outputs.${outputName}, which is not declared in jobs.${upstreamJob}.outputs`,
            ).toBe(true);
          }
        }
      }
    }
  });

  it('keeps workflow-level skip routing aligned with the entry job if gate across release contexts', () => {
    const byName = Object.fromEntries(listeners.map((w) => [w.name, w.doc]));
    const guardedWorkflows = [
      {
        file: 'release-sdk.yml',
        entryJob: 'build',
        syncVar: 'RELEASE_SDK_SYNC_PUBLISH',
      },
      {
        file: 'release-chrome-extension.yml',
        entryJob: 'build',
        syncVar: 'RELEASE_CHROME_SYNC_PUBLISH',
      },
      {
        file: 'release-vscode-companion.yml',
        entryJob: 'prepare',
        syncVar: 'RELEASE_VSCODE_SYNC_PUBLISH',
      },
      {
        file: 'desktop-release.yml',
        entryJob: 'prepare',
        syncVar: 'RELEASE_DESKTOP_SYNC_PUBLISH',
      },
    ];

    for (const { file, entryJob, syncVar } of guardedWorkflows) {
      const doc = byName[file];
      const gateIf = doc.jobs[entryJob].if;
      for (const repository of ['QwenLM/qwen-code', 'someone/fork']) {
        for (const varVal of ['', 'true', 'false', 'FALSE']) {
          for (const tagName of [
            'v0.32.0',
            'sdk-typescript-v0.1.61',
            'qwen-next-v1.0.0-beta.1',
          ]) {
            for (const prerelease of [false, true]) {
              const ctx = releaseContext(doc.name, {
                repository,
                tagName,
                prerelease,
                vars: varVal ? { [syncVar]: varVal } : {},
              });
              const gateRuns = evalIfCondition(gateIf, ctx);
              const group = evalTemplate(doc.concurrency.group, ctx);
              const isSkipGroup = group.includes(`-skip-${tagName}`);
              expect(
                isSkipGroup,
                `${file} repo=${repository} ${syncVar}=${varVal} tag=${tagName} pre=${prerelease} gate=${gateRuns} group=${group}`,
              ).toBe(!gateRuns);
            }
          }
        }
      }
    }
  });
});
