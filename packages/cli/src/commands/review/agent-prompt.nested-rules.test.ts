/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

vi.mock('@qwen-code/serve/support/utils/stdioHelpers.js', () => ({
  writeStdoutLine: vi.fn(),
  writeStderrLine: vi.fn(),
  writeStderrLineSafe: vi.fn(),
}));

import {
  agentPromptCommand,
  buildChunkAgentPrompt,
  buildRoleBrief,
  buildWholeDiffBlock,
} from './agent-prompt.js';
import type { PlanReport } from './lib/report.js';
import { briefPath } from './lib/prompt-record.js';

const COMBINED_RULES = [
  '### From AGENTS.md\n\n## Code Review\n- root project rule',
  '### From packages/web-shell/AGENTS.md (applies to `packages/web-shell/**`)\n\n## Code Review\n- web-shell ux rule',
  '### From packages/managed-agent-server/AGENTS.md (applies to `packages/managed-agent-server/**`)\n\n## Code Review\n- managed-agent java rule',
].join('\n\n---\n\n');

const NESTED_ONLY_RULES =
  '### From packages/web-shell/AGENTS.md (applies to `packages/web-shell/**`)\n\n## Code Review\n- web-shell ux rule';

function makePlan(): PlanReport {
  return {
    diffPath: '.qwen/tmp/diff.txt',
    diffPathAbsolute: '/tmp/diff.txt',
    diffLines: 120,
    diffChars: 4000,
    srcDiffLines: 120,
    testDiffLines: 0,
    docsDiffLines: 0,
    generatedDiffLines: 0,
    wrapperSignal: false,
    chunks: [
      {
        id: 1,
        startLine: 1,
        endLine: 40,
        lines: 40,
        chars: 1200,
        maxLineChars: 80,
        oversized: false,
        files: [
          {
            path: 'packages/web-shell/client/App.tsx',
            newStart: 1,
            newEnd: 40,
          },
        ],
      },
      {
        id: 2,
        startLine: 41,
        endLine: 80,
        lines: 40,
        chars: 1200,
        maxLineChars: 80,
        oversized: false,
        files: [
          {
            path: 'packages/cli/src/moved.ts',
            newStart: 1,
            newEnd: 40,
          },
        ],
      },
      {
        id: 3,
        startLine: 81,
        endLine: 120,
        lines: 40,
        chars: 1200,
        maxLineChars: 80,
        oversized: false,
        files: [
          {
            path: 'packages/cli/src/plain.ts',
            newStart: 1,
            newEnd: 40,
          },
        ],
      },
    ],
    files: [
      {
        path: 'packages/web-shell/client/App.tsx',
        kind: 'source',
        hunks: [{ newStart: 1, newEnd: 40 }],
        addedRanges: [{ start: 1, end: 40 }],
        diffRange: { startLine: 1, endLine: 40 },
        addedLines: 40,
        removedLines: 0,
        changedLines: 40,
        preLines: 10,
        fileLines: 50,
        rewriteRatio: 0.8,
        heavy: true,
        binary: false,
      },
      {
        path: 'packages/cli/src/moved.ts',
        renameFrom: 'packages/managed-agent-server/Old.java',
        kind: 'source',
        hunks: [{ newStart: 1, newEnd: 40 }],
        addedRanges: [{ start: 1, end: 40 }],
        diffRange: { startLine: 41, endLine: 80 },
        addedLines: 40,
        removedLines: 0,
        changedLines: 40,
        preLines: 10,
        fileLines: 50,
        rewriteRatio: 0.8,
        heavy: true,
        binary: false,
      },
      {
        path: 'packages/cli/src/plain.ts',
        kind: 'source',
        hunks: [{ newStart: 1, newEnd: 40 }],
        addedLines: 40,
        removedLines: 0,
        changedLines: 40,
        preLines: 10,
        fileLines: 50,
        rewriteRatio: 0.8,
        heavy: false,
        binary: false,
      },
    ],
    budget: {
      inlineAngles: 3,
      sweep: false,
      candidateFloor: 3,
      specialistCap: 1,
      verifyShard: 8,
      reverseAuditRounds: 5,
      agentToolBudget: 25,
    },
    selection: {
      version: 1,
      digest: 'a'.repeat(64),
      diffBytes: 4000,
      chunkCount: 3,
      fileCount: 3,
    },
  } as unknown as PlanReport;
}

describe('agent-prompt nested project rule scoping', () => {
  it('scopes chunk agent briefs to their territory (including renameFrom)', () => {
    const plan = makePlan();

    const chunk1 = buildChunkAgentPrompt(plan, 1, COMBINED_RULES);
    expect(chunk1).toContain('- root project rule');
    expect(chunk1).toContain('- web-shell ux rule');
    expect(chunk1).toContain('User interfaces — usability and accessibility');
    expect(chunk1).not.toContain('- managed-agent java rule');

    const chunk2 = buildChunkAgentPrompt(plan, 2, COMBINED_RULES);
    expect(chunk2).toContain('- root project rule');
    expect(chunk2).toContain('- managed-agent java rule');
    expect(chunk2).not.toContain('- web-shell ux rule');
    expect(chunk2).not.toContain(
      'User interfaces — usability and accessibility',
    );

    const chunk3 = buildChunkAgentPrompt(plan, 3, COMBINED_RULES);
    expect(chunk3).toContain('- root project rule');
    expect(chunk3).not.toContain('- web-shell ux rule');
    expect(chunk3).not.toContain('- managed-agent java rule');
    expect(chunk3).not.toContain(
      'User interfaces — usability and accessibility',
    );
  });

  it('scopes invariant and per-chunk reverse-audit briefs while keeping verify unfiltered', () => {
    const plan = makePlan();

    const invWeb = buildRoleBrief(plan, 'invariant-a', {
      file: 'packages/web-shell/client/App.tsx',
      rules: COMBINED_RULES,
    });
    expect(invWeb).toContain('- root project rule');
    expect(invWeb).toContain('- web-shell ux rule');
    expect(invWeb).not.toContain('- managed-agent java rule');

    // File-scoped invariant brief retains the moved-from module's rules via renameFrom.
    const invMoved = buildRoleBrief(plan, 'invariant-a', {
      file: 'packages/cli/src/moved.ts',
      rules: COMBINED_RULES,
    });
    expect(invMoved).toContain('- root project rule');
    expect(invMoved).toContain('- managed-agent java rule');
    expect(invMoved).not.toContain('- web-shell ux rule');

    const revChunk3 = buildRoleBrief(plan, 'reverse-audit', {
      chunk: 3,
      rules: COMBINED_RULES,
    });
    expect(revChunk3).toContain('- root project rule');
    expect(revChunk3).not.toContain('- web-shell ux rule');
    expect(revChunk3).not.toContain('- managed-agent java rule');
    const uiTitle = 'User interfaces — usability and accessibility';
    expect(revChunk3).not.toContain(uiTitle);
    expect(buildRoleBrief(plan, 'reverse-audit', { chunk: 1 })).toContain(
      uiTitle,
    );
    expect(buildRoleBrief(plan, 'reverse-audit')).toContain(uiTitle);

    // Whole-diff finders keep moved-from module rules via renameFrom even when
    // only the renamed file remains in report.files.
    const renamedOnlyPlan: PlanReport = {
      ...plan,
      files: [plan.files[1]],
    };
    const role1aMoved = buildRoleBrief(renamedOnlyPlan, '1a', {
      rules: COMBINED_RULES,
    });
    expect(role1aMoved).toContain('- managed-agent java rule');
    expect(role1aMoved).not.toContain('- web-shell ux rule');

    const wholeDiffMoved = buildWholeDiffBlock(renamedOnlyPlan, COMBINED_RULES);
    expect(wholeDiffMoved).toContain('- managed-agent java rule');
    expect(wholeDiffMoved).not.toContain('- web-shell ux rule');

    // Whole-diff finders drop nested rules whose module is no longer in report.files
    // (e.g. after incremental narrowing).
    const narrowedPlan: PlanReport = {
      ...plan,
      files: [plan.files[0]],
    };
    const role1a = buildRoleBrief(narrowedPlan, '1a', {
      rules: COMBINED_RULES,
    });
    expect(role1a).toContain('- web-shell ux rule');
    expect(role1a).not.toContain('- managed-agent java rule');

    const wholeDiff = buildWholeDiffBlock(narrowedPlan, COMBINED_RULES);
    expect(wholeDiff).toContain('- web-shell ux rule');
    expect(wholeDiff).not.toContain('- managed-agent java rule');

    // Verifier keeps every loaded rule unfiltered so no cited finding loses its rule.
    const verifyBrief = buildRoleBrief(narrowedPlan, 'verify', {
      rules: COMBINED_RULES,
    });
    expect(verifyBrief).toContain('- web-shell ux rule');
    expect(verifyBrief).toContain('- managed-agent java rule');

    // Executors remain excluded from project rules.
    expect(buildRoleBrief(plan, '7', { rules: COMBINED_RULES })).not.toContain(
      '## Project rules',
    );
  });

  it('does not follow another rename that reuses the source path', () => {
    const plan = makePlan();
    const reused = {
      ...plan.files[0],
      path: plan.files[1].renameFrom!,
      renameFrom: plan.files[0].path,
    };
    const files = [plan.files[1], reused];
    const brief = buildChunkAgentPrompt({ ...plan, files }, 2, COMBINED_RULES);
    expect(brief).toContain('- managed-agent java rule');
    expect(brief).not.toContain('- web-shell ux rule');
  });

  it('omits Project rules on chunks with no matching nested rules while keeping downgrade guard on matching chunks', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ap-nested-rules-'));
    try {
      const planPath = join(dir, 'plan.json');
      const rulesPath = join(dir, 'rules.md');
      writeFileSync(planPath, JSON.stringify(makePlan()));
      writeFileSync(rulesPath, NESTED_ONLY_RULES);

      const handler = agentPromptCommand.handler as (argv: unknown) => void;
      handler({ plan: planPath, chunk: 1, rules: rulesPath });
      handler({ plan: planPath, chunk: 3, rules: rulesPath });

      expect(readFileSync(briefPath(planPath, 'chunk-1'), 'utf8')).toContain(
        '## Project rules',
      );
      expect(
        readFileSync(briefPath(planPath, 'chunk-3'), 'utf8'),
      ).not.toContain('## Project rules');

      // Rebuilding chunk-1 without --rules still refuses the rules downgrade.
      expect(() => handler({ plan: planPath, chunk: 1 })).toThrow(
        /without --rules would overwrite/,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
