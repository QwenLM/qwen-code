/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import {
  missingPlanCoverageEntry,
  buildCoverageOpener,
} from './coverage-disclosure.js';

describe('coverage-disclosure helpers', () => {
  it('pins the isolated-fork missing-plan entry, Chinese included', () => {
    expect(missingPlanCoverageEntry(true)).toEqual({
      subject: 'coverage',
      reason:
        'isolated fork publication omits untrusted container plan and ' +
        'transcript artifacts, so diff coverage, plan-backed ' +
        'deterministic gates, and incremental review anchors are ' +
        'intentionally not certified',
      subjectZh: '覆盖情况',
      reasonZh:
        '隔离 fork 发布不读取不可信容器内的 plan 与转录产物，因此有意不' +
        '认证 diff 覆盖范围、依赖 plan 的确定性门禁及增量评审锚点',
    });
  });

  it('pins the generic missing-plan entry, Chinese included', () => {
    expect(missingPlanCoverageEntry()).toEqual({
      subject: 'coverage',
      reason:
        'no plan was given, so this run cannot show that any of the diff ' +
        'was read',
      subjectZh: '覆盖情况',
      reasonZh: '未提供 plan，本次运行无法证明 diff 的任何部分被读过',
    });
    expect(missingPlanCoverageEntry(false)).toEqual(missingPlanCoverageEntry());
  });

  it('pins the isolated-fork opener, Chinese included', () => {
    expect(buildCoverageOpener(true, false, true)).toEqual({
      keep: 1,
      en: 'Isolated fork review — published as comment-only; coverage receipts and incremental anchors are intentionally withheld across the fork isolation boundary.',
      zh: '隔离 fork 评审 —— 仅以评论发布；跨 fork 隔离边界有意不采信覆盖凭证与增量锚点。',
    });
  });

  it('pins the generic nothing-certified opener, Chinese included', () => {
    expect(buildCoverageOpener(true, false)).toEqual({
      keep: 1,
      en: '⚠️ This run could not certify that any of this diff was reviewed.',
      zh: '⚠️ 本次运行无法证明这个 diff 的任何部分经过了审查。',
    });
  });

  it('pins the partial-gap opener, Chinese included', () => {
    expect(buildCoverageOpener(false, true)).toEqual({
      keep: 1,
      en: 'Partially reviewed — gaps disclosed.',
      zh: '仅完成部分审查，审查缺口已披露。',
    });
  });

  it('emits no opener when coverage is certified and no gaps remain', () => {
    expect(buildCoverageOpener(false, false)).toBeUndefined();
  });

  it('lets nothing-certified win over partial gaps', () => {
    expect(buildCoverageOpener(true, true)).toEqual({
      keep: 1,
      en: '⚠️ This run could not certify that any of this diff was reviewed.',
      zh: '⚠️ 本次运行无法证明这个 diff 的任何部分经过了审查。',
    });
  });
});
