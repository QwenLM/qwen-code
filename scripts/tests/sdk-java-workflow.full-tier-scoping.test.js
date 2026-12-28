/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import { describe, expect, it } from 'vitest';

const workflow = readFileSync('.github/workflows/sdk-java.yml', 'utf8');

describe('sdk-java full-tier sub-module scoping', () => {
  const checks = parse(workflow);

  it('keeps every scoping input defaulted to the full suite', () => {
    // The lane conditions only restrict the fast tier or explicit sub-module
    // skip flags. Release, schedule, and dispatch use the full defaults, so
    // every lane validates the prepared release source.
    expect(checks.on.workflow_call.inputs.event_transport).toMatchObject({
      required: false,
      type: 'string',
      default: 'full',
    });
    expect(checks.on.workflow_call.inputs.hosted_shards).toMatchObject({
      required: false,
      type: 'string',
      default:
        '["workspace","runtime-relay","workflow-extensions","public-workspace"]',
    });
    expect(checks.on.workflow_call.inputs.hosted_failover).toMatchObject({
      required: false,
      type: 'string',
      default: 'full',
    });
    const allowedIfs = [
      undefined,
      "${{ inputs.tier != 'fast' }}",
      "${{ inputs.tier != 'fast' && inputs.hosted_shards != '[]' }}",
      "${{ inputs.tier != 'fast' && inputs.hosted_failover != 'skip' }}",
      "${{ inputs.tier != 'fast' && inputs.event_transport != 'skip' }}",
    ];
    for (const lane of Object.values(checks.jobs)) {
      expect(allowedIfs).toContain(lane.if);
    }
  });
});
