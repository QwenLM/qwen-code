/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export interface CoverageDisclosureEntry {
  subject: string;
  reason: string;
  subjectZh: string;
  reasonZh: string;
}

export interface CoverageOpener {
  keep: number;
  en: string;
  zh: string;
}

export function missingPlanCoverageEntry(
  isolatedForkPublication?: boolean,
): CoverageDisclosureEntry {
  if (isolatedForkPublication === true) {
    return {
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
    };
  }
  return {
    subject: 'coverage',
    reason:
      'no plan was given, so this run cannot show that any of the diff ' +
      'was read',
    subjectZh: '覆盖情况',
    reasonZh: '未提供 plan，本次运行无法证明 diff 的任何部分被读过',
  };
}

export function buildCoverageOpener(
  nothingCertified: boolean,
  hasCoverageGaps: boolean,
  isolatedForkPublication?: boolean,
): CoverageOpener | undefined {
  if (nothingCertified) {
    if (isolatedForkPublication === true) {
      return {
        keep: 1,
        en: 'Isolated fork review — published as comment-only; coverage receipts and incremental anchors are intentionally withheld across the fork isolation boundary.',
        zh: '隔离 fork 评审 —— 仅以评论发布；跨 fork 隔离边界有意不采信覆盖凭证与增量锚点。',
      };
    }
    return {
      keep: 1,
      en: '⚠️ This run could not certify that any of this diff was reviewed.',
      zh: '⚠️ 本次运行无法证明这个 diff 的任何部分经过了审查。',
    };
  }
  if (hasCoverageGaps) {
    return {
      keep: 1,
      en: 'Partially reviewed — gaps disclosed.',
      zh: '仅完成部分审查，审查缺口已披露。',
    };
  }
  return undefined;
}
