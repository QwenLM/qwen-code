/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  CONDITIONAL_SERVE_FEATURES,
  getAdvertisedServeFeatures,
  hostedPersonaServeFeatures,
  SERVE_CAPABILITY_REGISTRY,
  SERVE_PROTOCOL_VERSION,
} from './capabilities.js';

const START = '<!-- conditional-serve-features:start -->';
const END = '<!-- conditional-serve-features:end -->';

describe('conditional serve capability documentation', () => {
  it('documents exactly the conditional feature registry keys', async () => {
    const protocol = await readFile(
      resolve(process.cwd(), '../../docs/developers/qwen-serve-protocol.md'),
      'utf8',
    );
    const starts = protocol.split(START).length - 1;
    const ends = protocol.split(END).length - 1;
    expect({ starts, ends }).toEqual({ starts: 1, ends: 1 });

    const table = protocol.slice(
      protocol.indexOf(START) + START.length,
      protocol.indexOf(END),
    );
    const documented = [...table.matchAll(/^\|\s*`([^`]+)`\s*\|/gm)].map(
      ([, tag]) => tag,
    );
    expect(documented).toHaveLength(new Set(documented).size);
    expect([...documented].sort()).toEqual(
      [...CONDITIONAL_SERVE_FEATURES.keys()].sort(),
    );
  });

  it('keeps volatile capability totals out of the daemon index', async () => {
    const index = await readFile(
      resolve(process.cwd(), '../../docs/developers/daemon/00-index.md'),
      'utf8',
    );
    expect(index).toContain(
      `SERVE_PROTOCOL_VERSION = '${SERVE_PROTOCOL_VERSION}'`,
    );
    expect(index).not.toMatch(/\d+ (?:registered|conditional) tags/);
  });
});

it('advertises User Skill activation only when persistence is available', () => {
  expect(getAdvertisedServeFeatures()).not.toContain('user_skill_activation');
  expect(
    getAdvertisedServeFeatures(undefined, {
      userSkillActivationAvailable: true,
    }),
  ).toContain('user_skill_activation');
});

it('advertises runtime stop only with its complete management predicate', () => {
  expect(getAdvertisedServeFeatures()).not.toContain('workspace_runtime_stop');
  expect(
    getAdvertisedServeFeatures(undefined, { workspaceRuntimeAvailable: true }),
  ).not.toContain('workspace_runtime_stop');
  expect(
    getAdvertisedServeFeatures(undefined, {
      workspaceRuntimeStopAvailable: true,
    }),
  ).toContain('workspace_runtime_stop');
});

it('advertises workspace order only with persistent workspace storage', () => {
  expect(getAdvertisedServeFeatures()).not.toContain('workspace_order');
  expect(
    getAdvertisedServeFeatures(undefined, {
      persistentWorkspaceRegistrationAvailable: true,
    }),
  ).toContain('workspace_order');
});

it('advertises batched session catalogs for single and multiple workspaces', () => {
  expect(getAdvertisedServeFeatures()).toContain('session_catalog_batch');
  expect(
    getAdvertisedServeFeatures(undefined, { workspaceRuntimeAvailable: true }),
  ).toContain('session_catalog_batch');
});

it('advertises batched workspace live-state snapshots', () => {
  expect(getAdvertisedServeFeatures()).toContain(
    'workspace_session_live_state_batch',
  );
});

it('advertises batched autofix-pr watch listings', () => {
  expect(getAdvertisedServeFeatures()).toContain('autofix_pr_watches_batch');
});

it('derives the hosted persona tags from the registry, never a hand list', () => {
  // The Java client hard-refuses a Harness omitting
  // managed_session_journal_delta_v1, so the persona's wire list is
  // load-bearing: pin exactly these two, and pin the DERIVATION — a tag
  // joins the persona only by gating its Map entry on the hostedHarness
  // toggle, which is what each registry predicate already says.
  expect(hostedPersonaServeFeatures().sort()).toEqual([
    'hosted_harness_private_v1',
    'managed_session_journal_delta_v1',
  ]);
  const personaTagged = [...CONDITIONAL_SERVE_FEATURES.keys()]
    .filter(
      (feature) =>
        (
          SERVE_CAPABILITY_REGISTRY[feature] as
            | { hostedPersona?: boolean }
            | undefined
        )?.hostedPersona === true,
    )
    .sort();
  expect(personaTagged).toEqual([
    'hosted_harness_private_v1',
    'managed_session_journal_delta_v1',
  ]);
});
