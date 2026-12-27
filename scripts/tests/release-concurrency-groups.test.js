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
      case 'contains':
        return String(args[0] ?? '')
          .toLowerCase()
          .includes(String(args[1] ?? '').toLowerCase());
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
      const rel = evalTemplate(
        doc.concurrency.group,
        releaseContext(doc.name, { tagName: 'v0.32.0' }),
      );
      const disp = evalTemplate(
        doc.concurrency.group,
        dispatchContext(doc.name, { inputs: { tag: 'v0.32.0' } }),
      );
      const other = evalTemplate(
        doc.concurrency.group,
        releaseContext(doc.name, { tagName: 'v0.32.1' }),
      );
      expect(disp).toBe(rel);
      expect(other).not.toBe(rel);
    }

    // desktop-release.yml: release, draft, and clobber for same version (with or without leading v) serialize; skipped releases stay isolated
    {
      const doc = byName['desktop-release.yml'];
      const rel = evalTemplate(
        doc.concurrency.group,
        releaseContext(doc.name, {
          tagName: 'v0.32.0',
          vars: { RELEASE_DESKTOP_SYNC_PUBLISH: 'true' },
        }),
      );
      const pausedRel = evalTemplate(
        doc.concurrency.group,
        releaseContext(doc.name, {
          tagName: 'v0.32.0',
          vars: {},
        }),
      );
      const draftNoV = evalTemplate(
        doc.concurrency.group,
        dispatchContext(doc.name, {
          inputs: {
            version: '0.32.0',
            dry_run: false,
            draft: true,
            clobber: false,
            verify_only: false,
          },
        }),
      );
      const clobberWithV = evalTemplate(
        doc.concurrency.group,
        dispatchContext(doc.name, {
          inputs: {
            version: 'v0.32.0',
            dry_run: false,
            draft: false,
            clobber: true,
            verify_only: false,
          },
        }),
      );
      const other = evalTemplate(
        doc.concurrency.group,
        releaseContext(doc.name, {
          tagName: 'v0.32.1',
          vars: { RELEASE_DESKTOP_SYNC_PUBLISH: 'true' },
        }),
      );
      const verify = evalTemplate(
        doc.concurrency.group,
        dispatchContext(doc.name, {
          inputs: { version: '0.32.0-verify.1', verify_only: true },
        }),
      );
      const dry = evalTemplate(
        doc.concurrency.group,
        dispatchContext(doc.name, {
          inputs: { version: '0.32.0', dry_run: true, verify_only: false },
        }),
      );
      expect(draftNoV).toBe(rel);
      expect(clobberWithV).toBe(rel);
      expect(pausedRel).not.toBe(rel);
      expect(other).not.toBe(rel);
      expect(verify).not.toBe(rel);
      expect(dry).not.toBe(rel);

      const publishGroup = doc.jobs.publish.concurrency?.group;
      expect(publishGroup).toBeDefined();
      const succeededNeeds = {
        prepare: {
          result: 'success',
          outputs: { already_published: 'false' },
        },
        desktop_shell: { result: 'success', outputs: {} },
        build: { result: 'success', outputs: {} },
        verify_rpm_install: { result: 'success', outputs: {} },
      };
      const stableFeedA = evalTemplate(
        publishGroup,
        releaseContext(doc.name, {
          tagName: 'v0.32.0',
          runId: '3001',
          needs: succeededNeeds,
        }),
      );
      const stableFeedB = evalTemplate(
        publishGroup,
        dispatchContext(doc.name, {
          runId: '3002',
          inputs: {
            version: '0.32.1',
            dry_run: false,
            draft: false,
            prerelease: false,
            verify_only: false,
          },
          needs: succeededNeeds,
        }),
      );
      const draftPublish = evalTemplate(
        publishGroup,
        dispatchContext(doc.name, {
          runId: '3003',
          inputs: {
            version: '0.32.1',
            dry_run: false,
            draft: true,
            prerelease: false,
            verify_only: false,
          },
          needs: succeededNeeds,
        }),
      );
      const skippedPublish = evalTemplate(
        publishGroup,
        releaseContext(doc.name, {
          tagName: 'qwen-next-v1.0.0-beta.1',
          prerelease: true,
          runId: '3004',
          needs: {
            prepare: { result: 'skipped', outputs: {} },
            desktop_shell: { result: 'skipped', outputs: {} },
            build: { result: 'skipped', outputs: {} },
            verify_rpm_install: { result: 'skipped', outputs: {} },
          },
        }),
      );
      expect(stableFeedA).toBe(stableFeedB);
      expect(draftPublish).not.toBe(stableFeedA);
      expect(skippedPublish).not.toBe(stableFeedA);
      expect(skippedPublish).not.toBe(draftPublish);
    }

    // release-vscode-companion.yml: release and manual dispatch (with or without leading v, or via ref) serialize; paused releases stay isolated
    {
      const doc = byName['release-vscode-companion.yml'];
      const rel = evalTemplate(
        doc.concurrency.group,
        releaseContext(doc.name, { tagName: 'v0.32.0' }),
      );
      const pausedRel = evalTemplate(
        doc.concurrency.group,
        releaseContext(doc.name, {
          tagName: 'v0.32.0',
          vars: { RELEASE_VSCODE_SYNC_PUBLISH: 'false' },
        }),
      );
      const dispNoV = evalTemplate(
        doc.concurrency.group,
        dispatchContext(doc.name, {
          inputs: { version: '0.32.0', ref: 'main', dry_run: false },
        }),
      );
      const dispWithV = evalTemplate(
        doc.concurrency.group,
        dispatchContext(doc.name, {
          inputs: { version: 'v0.32.0', ref: 'main', dry_run: false },
        }),
      );
      const dispByRef = evalTemplate(
        doc.concurrency.group,
        dispatchContext(doc.name, {
          inputs: { version: '', ref: 'v0.32.0', dry_run: false },
        }),
      );
      const other = evalTemplate(
        doc.concurrency.group,
        releaseContext(doc.name, { tagName: 'v0.32.1' }),
      );
      const dry = evalTemplate(
        doc.concurrency.group,
        dispatchContext(doc.name, {
          inputs: { version: 'v0.32.0', ref: 'main', dry_run: true },
          runId: '9999',
        }),
      );
      expect(dispNoV).toBe(rel);
      expect(dispWithV).toBe(rel);
      expect(dispByRef).toBe(rel);
      expect(pausedRel).not.toBe(rel);
      expect(other).not.toBe(rel);
      expect(dry).not.toBe(rel);

      const publishGroup = doc.jobs.publish.concurrency?.group;
      expect(publishGroup).toBeDefined();
      const pubA = evalTemplate(
        publishGroup,
        releaseContext(doc.name, {
          tagName: 'v0.32.0',
          runId: '4001',
          needs: {
            prepare: { result: 'success', outputs: { is_dry_run: 'false' } },
            build: { result: 'success', outputs: {} },
          },
        }),
      );
      const pubB = evalTemplate(
        publishGroup,
        dispatchContext(doc.name, {
          runId: '4002',
          inputs: { version: '0.32.1', ref: 'main', dry_run: false },
          needs: {
            prepare: { result: 'success', outputs: { is_dry_run: 'false' } },
            build: { result: 'success', outputs: {} },
          },
        }),
      );
      const dryPub = evalTemplate(
        publishGroup,
        dispatchContext(doc.name, {
          runId: '4003',
          inputs: { version: '0.32.1', ref: 'main', dry_run: true },
          needs: {
            prepare: { result: 'success', outputs: { is_dry_run: 'true' } },
            build: { result: 'success', outputs: {} },
          },
        }),
      );
      const skippedPub = evalTemplate(
        publishGroup,
        releaseContext(doc.name, {
          tagName: 'qwen-next-v1.0.0-beta.1',
          prerelease: true,
          runId: '4004',
          needs: {
            prepare: { result: 'skipped', outputs: {} },
            build: { result: 'skipped', outputs: {} },
          },
        }),
      );
      expect(pubA).toBe(pubB);
      expect(dryPub).not.toBe(pubA);
      expect(skippedPub).not.toBe(pubA);
      expect(skippedPub).not.toBe(dryPub);
    }

    // sync-release-to-oss.yml: tag-scoped at workflow level; only stable sync jobs serialize on shared OSS latest/installation paths
    {
      const doc = byName['sync-release-to-oss.yml'];
      const rel = evalTemplate(
        doc.concurrency.group,
        releaseContext(doc.name, { tagName: 'v0.32.0' }),
      );
      const disp = evalTemplate(
        doc.concurrency.group,
        dispatchContext(doc.name, { inputs: { tag: 'v0.32.0' } }),
      );
      const other = evalTemplate(
        doc.concurrency.group,
        releaseContext(doc.name, { tagName: 'v0.32.1' }),
      );
      expect(disp).toBe(rel);
      expect(other).not.toBe(rel);

      const syncGroup = doc.jobs.sync.concurrency?.group;
      expect(syncGroup).toBeDefined();
      const stableA = evalTemplate(
        syncGroup,
        releaseContext(doc.name, {
          tagName: 'v0.32.0',
          needs: {
            prepare: { result: 'success', outputs: { is_stable: 'true' } },
          },
        }),
      );
      const stableB = evalTemplate(
        syncGroup,
        releaseContext(doc.name, {
          tagName: 'v0.32.1',
          needs: {
            prepare: { result: 'success', outputs: { is_stable: 'true' } },
          },
        }),
      );
      const preview = evalTemplate(
        syncGroup,
        releaseContext(doc.name, {
          tagName: 'v0.32.0-preview.0',
          prerelease: true,
          needs: {
            prepare: { result: 'success', outputs: { is_stable: 'false' } },
          },
        }),
      );
      const skipped = evalTemplate(
        syncGroup,
        releaseContext(doc.name, {
          tagName: 'qwen-next-v1.0.0-beta.1',
          prerelease: true,
          needs: { prepare: { result: 'skipped', outputs: {} } },
        }),
      );
      expect(stableA).toBe(stableB);
      expect(preview).not.toBe(stableA);
      expect(skipped).not.toBe(stableA);
      expect(skipped).not.toBe(preview);
    }

    // dsw-swe-verified-release.yml: tag-scoped at workflow level; only runnable benchmark dispatches serialize on the DSW host
    {
      const doc = byName['dsw-swe-verified-release.yml'];
      const rel = evalTemplate(
        doc.concurrency.group,
        releaseContext(doc.name, { tagName: 'v0.32.0' }),
      );
      const disp = evalTemplate(
        doc.concurrency.group,
        dispatchContext(doc.name, { inputs: { release_tag: 'v0.32.0' } }),
      );
      const other = evalTemplate(
        doc.concurrency.group,
        releaseContext(doc.name, { tagName: 'v0.32.1' }),
      );
      expect(disp).toBe(rel);
      expect(other).not.toBe(rel);

      const benchGroup = doc.jobs.benchmark.concurrency?.group;
      expect(benchGroup).toBeDefined();
      const runnableA = evalTemplate(
        benchGroup,
        releaseContext(doc.name, {
          tagName: 'v0.32.0',
          needs: {
            release_gate: {
              result: 'success',
              outputs: { should_run: 'true' },
            },
          },
        }),
      );
      const runnableB = evalTemplate(
        benchGroup,
        dispatchContext(doc.name, {
          inputs: { release_tag: 'dsw-eas-tb-smoke-1' },
          needs: {
            release_gate: {
              result: 'success',
              outputs: { should_run: 'true' },
            },
          },
        }),
      );
      const gatedOut = evalTemplate(
        benchGroup,
        releaseContext(doc.name, {
          tagName: 'qwen-next-v1.0.0-beta.1',
          prerelease: true,
          needs: {
            release_gate: {
              result: 'success',
              outputs: { should_run: 'false' },
            },
          },
        }),
      );
      const skipped = evalTemplate(
        benchGroup,
        releaseContext(doc.name, {
          tagName: 'sdk-typescript-v0.1.61',
          needs: { release_gate: { result: 'skipped', outputs: {} } },
        }),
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
      const stableRelA = evalTemplate(
        doc.concurrency.group,
        releaseContext(doc.name, { tagName: 'v0.32.0' }),
      );
      const stableRelB = evalTemplate(
        doc.concurrency.group,
        releaseContext(doc.name, { tagName: 'v0.32.1' }),
      );
      const stableDisp = evalTemplate(
        doc.concurrency.group,
        dispatchContext(doc.name, {
          inputs: {
            dry_run: false,
            create_nightly_release: false,
            create_preview_release: false,
          },
        }),
      );
      const pausedRel = evalTemplate(
        doc.concurrency.group,
        releaseContext(doc.name, {
          tagName: 'v0.32.0',
          vars: { RELEASE_SDK_SYNC_PUBLISH: 'false' },
        }),
      );
      const dryRun = evalTemplate(
        doc.concurrency.group,
        dispatchContext(doc.name, {
          inputs: { dry_run: true },
          runId: '4444',
        }),
      );
      const nightly = evalTemplate(
        doc.concurrency.group,
        dispatchContext(doc.name, {
          inputs: { dry_run: false, create_nightly_release: true },
        }),
      );
      const preview = evalTemplate(
        doc.concurrency.group,
        dispatchContext(doc.name, {
          inputs: { dry_run: false, create_preview_release: true },
        }),
      );
      expect(stableRelA).toBe(stableRelB);
      expect(stableDisp).toBe(stableRelA);
      expect(pausedRel).not.toBe(stableRelA);
      expect(dryRun).not.toBe(stableRelA);
      expect(nightly).not.toBe(stableRelA);
      expect(preview).not.toBe(stableRelA);
      expect(nightly).not.toBe(preview);
    }

    // release-chrome-extension.yml
    {
      const doc = byName['release-chrome-extension.yml'];
      const stableRelA = evalTemplate(
        doc.concurrency.group,
        releaseContext(doc.name, { tagName: 'v0.32.0' }),
      );
      const stableRelB = evalTemplate(
        doc.concurrency.group,
        releaseContext(doc.name, { tagName: 'v0.32.1' }),
      );
      const stableDisp = evalTemplate(
        doc.concurrency.group,
        dispatchContext(doc.name, {
          inputs: { ref: 'main', dry_run: false, publish: true },
        }),
      );
      const pausedRel = evalTemplate(
        doc.concurrency.group,
        releaseContext(doc.name, {
          tagName: 'v0.32.0',
          vars: { RELEASE_CHROME_SYNC_PUBLISH: 'false' },
        }),
      );
      const dryRun = evalTemplate(
        doc.concurrency.group,
        dispatchContext(doc.name, {
          inputs: { ref: 'main', dry_run: true },
          runId: '5555',
        }),
      );
      expect(stableRelA).toBe(stableRelB);
      expect(stableDisp).toBe(stableRelA);
      expect(pausedRel).not.toBe(stableRelA);
      expect(dryRun).not.toBe(stableRelA);
    }
  });
});
