import { describe, expect, it } from 'vitest';
import { getTranslator } from './i18n';
import { SIMPLIFIED_ONLY_GLYPHS } from './test/zh-tw-glyphs';

describe('goalStages workflow catalog parity', () => {
  it('localizes experimental.goalStages settings and workflow.goal.* copy in every shipped catalog', () => {
    const keys = [
      'settings.label.experimental.goalStages',
      'settings.description.experimental.goalStages',
      'workflow.goal.pause',
      'workflow.goal.resume',
      'workflow.goal.confirmContinue',
      'workflow.goal.dismissConfirmation',
      'workflow.goal.pendingAction',
      'workflow.goal.stageSummary',
      'workflow.goal.stageDeliverables',
      'workflow.goal.completedSummary',
      'workflow.goal.openStages',
      'workflow.goal.confirmContinuePrompt',
      'workflow.goal.emptyNoStages',
      'workflow.goal.inlineTitle',
      'workflow.goal.collapse',
      'workflow.goal.expand',
      'workflow.goal.fullscreenGraph',
      'workflow.goal.approvalBannerTitle',
      'workflow.goal.tabOverview',
      'workflow.goal.tabLog',
      'workflow.goal.tabGraph',
      'workflow.goal.tabMembers',
      'workflow.goal.eyebrow',
      'workflow.goal.live',
      'workflow.goal.showFull',
      'workflow.goal.showLess',
      'workflow.goal.runningNow',
      'workflow.goal.stagesHeading',
      'workflow.goal.logSearchPlaceholder',
      'workflow.goal.logEmpty',
      'workflow.goal.logLatest',
      'workflow.goal.timelineFirst',
      'workflow.goal.timelinePrev',
      'workflow.goal.timelinePlay',
      'workflow.goal.timelinePause',
      'workflow.goal.timelineNext',
      'workflow.goal.timelineJumpLive',
      'workflow.goal.legendCompleted',
      'workflow.goal.legendActive',
      'workflow.goal.legendAttention',
      'workflow.goal.membersWorking',
      'workflow.goal.membersStandingBy',
    ] as const;
    const vars = {
      completed: 3,
      deliverables: 2,
      pendingAction: 'Approve rollout',
    };
    for (const key of keys) {
      const en = getTranslator('en')(key, vars);
      expect(en).not.toBe(key);
      for (const language of ['zh-CN', 'zh-TW', 'ja', 'ru', 'ar'] as const) {
        const translated = getTranslator(language)(key, vars);
        expect(translated).not.toBe(key);
        expect(translated).not.toBe(en);
        if (language === 'zh-TW') {
          expect(`${key}: ${translated}`).not.toMatch(SIMPLIFIED_ONLY_GLYPHS);
        }
      }
    }
  });
});
