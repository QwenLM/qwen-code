import { describe, expect, it, vi } from 'vitest';
import { AUTO_MODE_MESSAGES } from '@qwen-code/qwen-code-core/permissions/auto-mode-messages.js';
import { formatSubscriptionQuotaDisplay } from '@qwen-code/qwen-code-core/utils/subscription-quota.js';
import {
  WEB_SHELL_LANGUAGES,
  LOCAL_FILES_MESSAGE_KEYS,
  RESTART_RECOVERY_MESSAGE_KEYS,
  CHAT_MESSAGE_KEYS,
  getTranslator,
  isRtlLanguage,
  languageDirection,
  languageLabel,
  browserLanguage,
  languageSettingToWebShellLanguage,
  normalizeLanguage,
} from './i18n';
import type { WebShellLanguage } from './i18n';
import { ZH_TW } from './i18n-zh-tw';
import { JA } from './i18n-ja';
import { AR } from './i18n-ar';
import { SIMPLIFIED_ONLY_GLYPHS } from './test/zh-tw-glyphs';
import { CHANNEL_METHOD_PLATFORMS } from './components/channels/channel-platform';
import { RU_PART6 } from './i18n-ru-part6';
import * as ruPart1Stub from './i18n-ru-part1.transcript-stub';
import * as ruPart2Stub from './i18n-ru-part2.transcript-stub';
import * as ruPart3Stub from './i18n-ru-part3.transcript-stub';
import * as ruPart4Stub from './i18n-ru-part4.transcript-stub';
import * as ruPart5Stub from './i18n-ru-part5.transcript-stub';
import * as ruPart6Stub from './i18n-ru-part6.transcript-stub';
import * as ruRemainderStub from './i18n-ru-remainder.transcript-stub';
import * as archivedSessionsStub from './components/sidebar/archived-sessions-messages.transcript-stub';
import * as prAttentionStub from './components/sidebar/pr-attention-messages.transcript-stub';
import { PR_ATTENTION_MESSAGES_EN } from './components/sidebar/pr-attention-messages';
import * as daemonStatusControlsStub from './components/dialogs/daemon-status-controls-messages.transcript-stub';
import { DAEMON_STATUS_CONTROLS_MESSAGES_EN } from './components/dialogs/daemon-status-controls-messages';
import * as daemonStatusStub from './components/dialogs/daemon-status-messages.transcript-stub';
import * as daemonStatusReal from './components/dialogs/daemon-status-messages';
import { DAEMON_STATUS_MESSAGES_EN } from './components/dialogs/daemon-status-messages';
import {
  READ_ALOUD_MESSAGES_AR,
  READ_ALOUD_MESSAGES_EN,
  READ_ALOUD_MESSAGES_JA,
  READ_ALOUD_MESSAGES_RU,
  READ_ALOUD_MESSAGES_ZH,
  READ_ALOUD_MESSAGES_ZH_TW,
} from './read-aloud/messages';
import * as workspaceRemovalStub from './components/workspaces/workspace-removal-messages.transcript-stub';
import { WORKSPACE_REMOVAL_MESSAGES_EN } from './components/workspaces/workspace-removal-messages';
import { ZH } from './i18n-zh-cn';
import { RU } from './i18n-ru';
import { RU_PART3 } from './i18n-ru-part3';
import { AR_INTERACTIVE_MESSAGES } from './i18n/ar-interactive';

// getTranslator returns the raw key when EN has no entry. SettingsMessage
// translateSettingText then substitutes the settingsSchema.ts description,
// which still says Enter accepts into the input buffer — wrong in Web Shell,
// where Enter accepts and submits (#9521). A missing EN override is therefore
// silent in the UI and in tests unless the catalog itself is pinned.
const FOLLOWUP_SETTING_KEYS = [
  'settings.label.ui.enableFollowupSuggestions',
  'settings.description.ui.enableFollowupSuggestions',
  'settings.label.ui.followupSuggestionCount',
  'settings.description.ui.followupSuggestionCount',
] as const;

// The panel's localization cases compare rendered text against the same
// translator lookup the component performs, so a missing zh entry falls back
// to EN on both sides and they stay green. Parity has to be asserted here,
// key by key, including the strings no panel case renders.
const WEIXIN_LOGIN_KEYS = [
  'title',
  'description',
  'loggedIn',
  'loggedOut',
  'login',
  'relogin',
  'logout',
  'refresh',
  'waiting',
  'preparing',
  'scanned',
  'ready',
  'expired',
  'error',
  'credentialsError',
  'unsupported',
  'restartHint',
  'userId',
  'savedAt',
  'qrAlt',
  'openUrl',
].map((suffix) => `channels.weixin.${suffix}`);

// The editor labels live in a different namespace, so the prefix above does
// not reach them. A missing zh `.description` falls back to the plugin's
// hardcoded English sentence rather than to a raw key, which is the silent
// degradation this table exists to catch.
const WEIXIN_EDITOR_KEYS = [
  'channels.editor.field.weixin.groupPolicy',
  'channels.editor.field.weixin.groupPolicy.description',
  'channels.editor.field.weixin.groupPolicy.option.disabled',
];

const BROWSER_NOTIFICATION_KEYS = [
  'label',
  'description',
  'prompt',
  'reply',
  'completed',
  'failed',
  'ended',
  'approval',
  'question',
  'allow',
  'enable',
  'helpEnabled',
  'helpWaiting',
  'helpWhen',
  'helpSystem',
  'helpMac',
  'helpWindows',
  'enabled',
  'disabled',
  'waiting',
  'denied',
  'unavailable',
  'requesting',
  'error',
  'temporary',
].map((suffix) => `browserNotifications.${suffix}`);

const SCHEDULED_TASK_DELIVERY_KEYS = [
  'channel',
  'addChannel',
  'chooseChannel',
  'removeChannel',
  'multiHint',
  'limit',
  'off',
  'hint',
  'unavailable',
  'discardChanges',
  'perRun',
  'required',
  'whitespace',
  'trimWhitespace',
  'loading',
  'loadingContacts',
  'channelsFailed',
  'noChannels',
  'targetUnavailable',
  'notObserved',
  'suggestion',
  'manual',
  'contactsFailed',
  'suggestionsHint',
  'type',
  'id',
  'user',
  'chat',
  'cardPrefix',
  'configuredGroupHint',
  'configuredEndpointHint',
  'endpoint',
  'configuredHint',
  'useConfiguredDestination',
  'differentConfiguredDestination',
].map((suffix) => `scheduledTasks.delivery.${suffix}`);

const OUTBOUND_CHANNEL_KEYS = [
  'method.title',
  'method.description',
  'method.applicationBot',
  'method.applicationBot.description',
  'method.webhook',
  'method.webhook.description',
  'status.readyToSend',
  'statusDescription.readyToSend',
  'statusDescription.notReadyToSend',
  'statusDescription.outbound',
  'editor.field.webhook.webhookUrl',
  'editor.field.webhook.webhookUrl.description',
  'editor.field.webhook.signingSecret',
  'editor.field.webhook.signingSecret.description',
  'platform.name.generic-webhook',
  'editor.field.genericWebhook.webhookUrl',
  'editor.field.genericWebhook.webhookUrl.description',
  'editor.field.genericWebhook.bearerToken',
  'editor.field.genericWebhook.bearerToken.description',
  'editor.field.genericWebhook.allowPrivateNetwork',
  'editor.field.genericWebhook.allowPrivateNetwork.description',
  'editor.field.genericWebhook.networkDescription',
].map((suffix) => `channels.${suffix}`);

describe('web-shell i18n catalog', () => {
  it.each([
    ['zh-Hant-HK', 'zh-TW'],
    ['en-GB', 'en'],
    ['de', 'ja'],
  ])('negotiates fr, %s, ja without skipping English', (second, expected) => {
    vi.stubGlobal('navigator', {
      language: 'fr',
      languages: ['fr', second, 'ja'],
    });
    try {
      expect(browserLanguage()).toBe(expected);
      expect(languageSettingToWebShellLanguage('auto')).toBe(expected);
    } finally {
      vi.unstubAllGlobals();
    }
  });
  it('falls back to navigator.language without a languages list', () => {
    try {
      vi.stubGlobal('navigator', { language: 'zh-CN', languages: [] });
      expect(browserLanguage()).toBe('zh-CN');
    } finally {
      vi.unstubAllGlobals();
    }
  });
  it('counts operations in compact summaries without changing expanded labels', () => {
    const en = getTranslator('en');
    const zh = getTranslator('zh-CN');
    const two = { count: 2, compact: 1 };
    expect(en('toolGroup.summary.readFiles', two)).toBe('2 file reads');
    expect(en('toolGroup.summary.readFiles', { count: 2 })).toBe(
      'Read files 2 times',
    );
    expect(en('toolGroup.summary.ranCommands', two)).toBe('2 commands');
    expect(en('toolGroup.summary.ranAgents', two)).toBe('2 agents');
    expect(en('toolGroup.summary.searched', two)).toBe('2 searches');
    expect(zh('toolGroup.summary.readFiles', two)).toBe('读取文件 2 次');
    expect(zh('toolGroup.summary.editedFiles', two)).toBe('编辑文件 2 次');
    expect(zh('toolGroup.summary.ranCommands', two)).toBe('执行命令 2 次');
    expect(zh('toolGroup.summary.searched', two)).toBe('搜索 2 次');
  });

  it('pluralises search progress totals in Russian and Arabic', () => {
    const cases = [
      [RU_PART3['sidebar.searchWorkspaceProgress'], 1, '1/1 рабочая область'],
      [RU_PART3['sidebar.searchWorkspaceProgress'], 2, '1/2 рабочие области'],
      [RU_PART3['sidebar.searchFileProgress'], 1, '1/1 файл'],
      [RU_PART3['sidebar.searchFileProgress'], 2, '1/2 файла'],
      [
        AR_INTERACTIVE_MESSAGES['sidebar.searchWorkspaceProgress'],
        1,
        '1/1 مساحة عمل',
      ],
      [
        AR_INTERACTIVE_MESSAGES['sidebar.searchWorkspaceProgress'],
        2,
        '1/2 مساحتا عمل',
      ],
      [AR_INTERACTIVE_MESSAGES['sidebar.searchFileProgress'], 1, '1/1 ملف'],
      [AR_INTERACTIVE_MESSAGES['sidebar.searchFileProgress'], 2, '1/2 ملفين'],
    ] as const;
    for (const [message, total, expected] of cases) {
      expect(typeof message).toBe('function');
      expect(message({ completed: 1, scanned: 1, total })).toBe(expected);
      expect(message({ completed: 1, scanned: 1, total: String(total) })).toBe(
        expected,
      );
    }
  });

  it.each([
    ['sessionsOverview.restoreWorktree', 'Восстановить снимок'],
    [
      'sessionsOverview.restoreWorktreeUnavailable',
      'Снимок недоступен для этого рабочего пространства',
    ],
    ['sessionsOverview.restoringWorktree', 'Восстановление…'],
    [
      'sessionsOverview.restoreWorktreeFailed',
      'Не удалось восстановить снимок',
    ],
  ] as const)(
    'provides the Russian %s entry through the locale resolver',
    (key, expected) => {
      expect(getTranslator('ru')(key)).toBe(expected);
      expect(RU_PART6[key]).toBe(expected);
    },
  );

  it.each([
    ['en', 'Brand name', 'Brand logo'],
    ['zh-CN', '品牌名称', '品牌 Logo'],
    ['zh-TW', '品牌名稱', '品牌 Logo'],
    ['ru', 'Название бренда', 'Логотип бренда'],
    ['ar', 'اسم العلامة التجارية', 'شعار العلامة التجارية'],
    ['ja', 'ブランド名', 'ブランドロゴ'],
  ] as const)('localizes brand settings in %s', (locale, name, logo) => {
    const t = getTranslator(locale);
    expect(t('settings.label.ui.brand.name')).toBe(name);
    expect(t('settings.label.ui.brand.logoPath')).toBe(logo);
    expect(t('settings.description.ui.brand.name')).toContain('80');
    expect(t('settings.description.ui.brand.logoPath')).toContain(
      'brand/team.svg',
    );
  });

  it('provides the traditional Chinese retention setting', () => {
    expect(getTranslator('zh-TW')('settings.label.worktree.maxRetained')).toBe(
      '保留的會話 Worktree 上限',
    );
    expect(
      getTranslator('zh-TW')('settings.description.worktree.maxRetained'),
    ).toContain('設為 0 只關閉自動清掃，不禁止明確復原快照');
  });

  it('localizes the font-scale controls in zh-TW through the shared catalog spread', () => {
    expect(getTranslator('zh-TW')('fontScale.option.standard')).toBe('標準');
    expect(getTranslator('zh-TW')('settings.label.ui.fontSize')).toBe(
      '字體大小',
    );
    expect(getTranslator('zh-TW')('fontScale.groupLabel')).toBe('字體大小選項');
  });

  it('labels the incremental session expansion with its count in both locales', () => {
    expect(getTranslator('en')('sidebar.showMoreSessions', { count: 10 })).toBe(
      'Show 10 more',
    );
    expect(
      getTranslator('zh-CN')('sidebar.showMoreSessions', { count: 10 }),
    ).toBe('再显示 10 个');
    expect(
      getTranslator('zh-CN')('sidebar.showMoreSessions', { count: 3 }),
    ).toBe('再显示 3 个');
  });

  it('labels the context-remaining tool in both Chinese catalogs', () => {
    expect(getTranslator('zh-CN')('toolName.get_context_remaining')).toBe(
      '查询剩余上下文',
    );
    expect(getTranslator('zh-TW')('toolName.get_context_remaining')).toBe(
      '查詢剩餘上下文',
    );
  });

  it('translates the too-large preview notice wherever the activity row is localized', () => {
    // The row renders previewFailed/previewRetry in zh-TW and ar; an untranslated
    // previewTooLarge falls back to EN inside an otherwise translated sidebar.
    const en = getTranslator('en')('activity.previewTooLarge');
    expect(en).toBe('Preview unavailable: transcript too large');
    for (const language of ['zh-CN', 'zh-TW', 'ru', 'ar', 'ja'] as const) {
      expect(getTranslator(language)('activity.previewTooLarge')).not.toBe(en);
    }
  });

  it('localizes the AI rename affordance and failure notices in every catalog', () => {
    // Compare against the EN string, not the raw key: the translator falls
    // back to EN for a missing entry, so renaming/deleting a locale key would
    // otherwise pass a raw-key comparison while stranding English mid-surface.
    const keys = [
      'sidebar.renameAiSuggest',
      'sidebar.renameAiSuggesting',
      'sidebar.renameAiSuggestEmpty',
      'sidebar.renameAiSuggestTooLarge',
      'sidebar.renameAiSuggestNoModel',
      'sidebar.renameAiSuggestRateLimited',
      'sidebar.renameAiSuggestAuthError',
      'sidebar.renameAiSuggestNetworkError',
      'sidebar.renameAiSuggestTimeout',
      'sidebar.renameAiSuggestInvalidResponse',
      'sidebar.renameAiSuggestFailed',
    ] as const;
    for (const key of keys) {
      const en = getTranslator('en')(key);
      expect(en).not.toBe(key);
      for (const language of ['zh-CN', 'zh-TW', 'ru', 'ar', 'ja'] as const) {
        expect(getTranslator(language)(key)).not.toBe(en);
      }
    }
  });

  it.each(['zh-CN', 'zh-TW', 'ru', 'ar', 'ja'] as const)(
    'translates the side-task quote keys in %s',
    (language) => {
      const en = getTranslator('en');
      const t = getTranslator(language);
      for (const key of [
        'sideTask.quoteToMain',
        'sideTask.quoteSource',
        'sideTask.quoteBlocked',
      ] as const) {
        const enText = en(key, { title: 'T' });
        expect(t(key, { title: 'T' })).toBeTruthy();
        expect(t(key, { title: 'T' })).not.toBe(enText);
      }
    },
  );

  it('localizes the scheduled-task workspace host-lock hint', () => {
    expect(getTranslator('en')('scheduledTasks.workspaceFixedByHost')).toBe(
      'Fixed by host',
    );
    expect(getTranslator('zh-CN')('scheduledTasks.workspaceFixedByHost')).toBe(
      '由宿主固定',
    );
  });

  it('localizes the Goals workspace picker label in every catalog that translates the dialog', () => {
    // The ru catalog translates the whole Goals dialog; leaving the picker
    // label English would strand one untranslated string mid-surface.
    const en = getTranslator('en')('goals.workspace');
    expect(en).toBe('Workspace');
    expect(getTranslator('zh-CN')('goals.workspace')).not.toBe(en);
    expect(getTranslator('ru')('goals.workspace')).not.toBe(en);
    // Compare against the EN string, not the raw key: the translator falls
    // back to EN for a missing entry, so a raw-key comparison would pass
    // even if the zh/ru entry were deleted.
    const enSkipped = getTranslator('en')('goals.workspacesSkipped', {
      count: 2,
    });
    for (const language of ['zh-CN', 'ru'] as const) {
      expect(
        getTranslator(language)('goals.workspacesSkipped', { count: 2 }),
      ).not.toBe(enSkipped);
    }
    // Full-string pins: the noun must agree with the count AND the predicate
    // must be grammatical for every count. The impersonal "Не показано: N …"
    // form avoids the neuter-vs-feminine clash a quantified singular subject
    // would create ("1 рабочая область не показано" is ungrammatical).
    expect(getTranslator('ru')('goals.workspacesSkipped', { count: 1 })).toBe(
      'Не показано: 1 рабочая область (нет доверия или удалённый доступ).',
    );
    expect(getTranslator('ru')('goals.workspacesSkipped', { count: 5 })).toBe(
      'Не показано: 5 рабочих областей (нет доверия или удалённый доступ).',
    );
    // zh terminology must match the catalog: the sibling scheduled-task
    // error spells the same condition 不受信任, not the clipped 未受信.
    const zh = getTranslator('zh-CN');
    expect(zh('goals.workspacesSkipped', { count: 2 })).toBe(
      '有 2 个工作区未显示（不受信任或远程）。',
    );
    expect(zh('goals.error.workspaceUnavailable')).toBe(
      '所选工作区不可用或不受信任。',
    );
    const enUnavailable = getTranslator('en')(
      'goals.error.workspaceUnavailable',
    );
    for (const language of ['zh-CN', 'ru'] as const) {
      expect(
        getTranslator(language)('goals.error.workspaceUnavailable'),
      ).not.toBe(enUnavailable);
    }
  });

  it('localizes the Goals-page affordance and budget-row labels in every catalog', () => {
    // The budget rows render these labels in all three locales; a missing
    // zh/ru entry would silently fall back to EN mid-surface. Full-string
    // pins, not just != EN, so a wrong translation reds too.
    expect(getTranslator('en')('goals.viewAll')).toBe('View all goals');
    expect(getTranslator('zh-CN')('goals.viewAll')).toBe('查看全部目标');
    expect(getTranslator('ru')('goals.viewAll')).toBe('Все цели');
    expect(getTranslator('en')('goals.budget.turns')).toBe('Turns');
    expect(getTranslator('zh-CN')('goals.budget.turns')).toBe('轮数');
    expect(getTranslator('ru')('goals.budget.turns')).toBe('Ходы');
    expect(getTranslator('en')('goals.budget.tokens')).toBe('Tokens');
    expect(getTranslator('zh-CN')('goals.budget.tokens')).toBe('Token 数');
    expect(getTranslator('ru')('goals.budget.tokens')).toBe('Токены');
    expect(getTranslator('en')('goals.budget.time')).toBe('Active time');
    expect(getTranslator('zh-CN')('goals.budget.time')).toBe('活跃时长');
    expect(getTranslator('ru')('goals.budget.time')).toBe('Активное время');
  });

  it('localizes the sidebar goal marker label in every catalog', () => {
    // The marker's accessible name composes the localized status word with
    // the objective; a missing zh/ru entry would fall back to EN mid-label.
    for (const [language, expected] of [
      ['en', 'Goal: Paused — ship it'],
      ['zh-CN', '目标：已暂停 — ship it'],
      ['ru', 'Цель: Пауза — ship it'],
    ] as const) {
      const t = getTranslator(language);
      expect(
        t('sidebar.sessionGoal', {
          status: t('goal.status.paused'),
          objective: 'ship it',
        }),
      ).toBe(expected);
    }
  });

  it.each(WEB_SHELL_LANGUAGES)(
    'keeps every scheduled-task delivery translation in %s',
    async (language) => {
      if (language !== 'en') {
        // The test harness loads catalogs eagerly. Read the production lazy
        // catalog's own keys to detect missing copy despite English fallback.
        const { lazyCatalogs } =
          await vi.importActual<typeof import('./i18n-catalogs.js')>(
            './i18n-catalogs.js',
          );
        const catalog = await lazyCatalogs.get(language)?.();
        expect(
          SCHEDULED_TASK_DELIVERY_KEYS.filter(
            (key) => !catalog || !Object.hasOwn(catalog, key),
          ),
        ).toEqual([]);
      }

      const t = getTranslator(language);
      const en = getTranslator('en');
      for (const key of SCHEDULED_TASK_DELIVERY_KEYS) {
        const value = t(key);
        expect(value).not.toBe(key);
        if (language !== 'en') expect(value).not.toBe(en(key));
      }
      expect(
        t('scheduledTasks.delivery.removeChannel', { channel: 'release-bot' }),
      ).toContain('release-bot');
      expect(t('scheduledTasks.delivery.limit', { count: 16 })).toContain('16');
      if (language === 'zh-CN') {
        expect(t('scheduledTasks.delivery.perRun')).toContain(
          '每次新会话不支持频道投递',
        );
      }
    },
  );

  it('keeps the outbound Channel translations in both locales', () => {
    const en = getTranslator('en');
    const zh = getTranslator('zh-CN');
    for (const key of OUTBOUND_CHANNEL_KEYS) {
      expect(en(key)).not.toBe(key);
      expect(zh(key)).not.toBe(key);
      expect(zh(key)).not.toBe(en(key));
    }
  });

  it('keeps the daemon-status SSE admission label translated in every shipped locale', () => {
    // The status dialog renders this label in every shipped locale. The
    // translator falls back to EN per key, so a deleted non-EN entry would
    // silently show English mid-surface — compare against en(key), not the
    // raw key (issue #17554 review R1-3).
    const key = 'daemon.transport.sseAdmission';
    const en = getTranslator('en')(key);
    expect(en).not.toBe(key);
    for (const language of ['zh-CN', 'zh-TW', 'ru', 'ar', 'ja'] as const) {
      const value = getTranslator(language)(key);
      expect(value).not.toBe(key);
      expect(value).not.toBe(en);
    }
    expect(getTranslator('zh-TW')(key)).toBe('SSE 准入（佔用 / 上限）');
    expect(getTranslator('ar')(key)).toBe('قبول SSE (المستخدم / الحد)');
  });

  it.each(WEB_SHELL_LANGUAGES)(
    'localizes empty panel states in %s',
    async (language) => {
      const { lazyCatalogs } =
        await vi.importActual<typeof import('./i18n-catalogs.js')>(
          './i18n-catalogs.js',
        );
      const catalog = await lazyCatalogs.get(language)?.();
      for (const key of [
        'sessionsOverview.empty',
        'sessionsOverview.noData',
        'changeOverview.emptyUncommitted',
        'changes.scopeTurn',
        'changes.unifiedDescription',
      ]) {
        const text = getTranslator(language)(key);
        expect(text).not.toBe(key);
        if (language !== 'en') {
          expect(catalog?.[key]).toBe(text);
          expect(text).not.toBe(getTranslator('en')(key));
        }
      }
    },
  );

  it('keeps every change-overview translation in both locales', () => {
    const en = getTranslator('en');
    const zh = getTranslator('zh-CN');
    const keys = [
      'changeOverview.title',
      'changeOverview.uncommitted',
      'changeOverview.loading',
      'changeOverview.notGit',
      'changeOverview.loadFailed',
      'changeOverview.empty',
      'changeOverview.files',
      'changeOverview.prUnavailable',
      'changeOverview.prUnavailableCli',
      'changeOverview.prUnavailableRoute',
      'changeOverview.refresh',
      'changeOverview.openPr',
      'changeOverview.description',
      'changeOverview.hiddenFiles',
      'changeOverview.hiddenCommits',
    ];
    for (const key of keys) {
      // zh against en, not against the key: the translator falls back to EN
      // per key, so a deleted zh entry would otherwise pass silently.
      expect(en(key, { count: 2 })).not.toBe(key);
      expect(zh(key, { count: 2 })).not.toBe(key);
      expect(zh(key, { count: 2 })).not.toBe(en(key, { count: 2 }));
    }
  });

  it('pluralises the change-overview count strings at count 1', () => {
    const en = getTranslator('en');
    expect(en('changeOverview.files', { count: 1 })).toBe('1 file');
    expect(en('changeOverview.files', { count: 2 })).toBe('2 files');
    expect(en('changeOverview.hiddenFiles', { count: 1 })).toBe(
      '…and 1 more file',
    );
    expect(en('changeOverview.hiddenFiles', { count: 3 })).toBe(
      '…and 3 more files',
    );
  });

  it.each(WEB_SHELL_LANGUAGES)(
    'keeps shared connection and webhook copy platform-neutral in %s',
    (language) => {
      const t = getTranslator(language);
      for (const key of [
        'channels.method.title',
        'channels.method.description',
        'channels.method.webhook.description',
        'channels.editor.field.webhook.webhookUrl.description',
        'channels.editor.field.webhook.signingSecret.description',
      ]) {
        expect(t(key)).not.toBe(key);
        expect(t(key)).not.toMatch(/DingTalk|钉钉|Feishu|飞书|WeCom|企业微信/i);
      }
      for (const key of [
        'channels.method.title',
        'channels.method.description',
      ]) {
        expect(t(key, { platform: 'Example platform' })).toContain(
          'Example platform',
        );
      }
    },
  );

  it('defines names for every grouped channel platform', () => {
    for (const platform of new Set(Object.values(CHANNEL_METHOD_PLATFORMS))) {
      if (!platform) continue;
      const key = `channels.platform.name.${platform.type}`;
      for (const language of WEB_SHELL_LANGUAGES) {
        expect(getTranslator(language)(key)).not.toBe(key);
      }
    }
  });

  it.each([
    { type: 'dingtalk', english: 'DingTalk', chinese: '钉钉' },
    { type: 'feishu', english: 'Feishu', chinese: '飞书' },
    { type: 'wecom', english: 'WeCom', chinese: '企业微信' },
  ])('localizes $type in the connection chooser', (platform) => {
    for (const language of ['en', 'zh-CN'] as const) {
      const t = getTranslator(language);
      const name = t(`channels.platform.name.${platform.type}`);
      expect(name).toBe(
        language === 'zh-CN' ? platform.chinese : platform.english,
      );
      expect(t('channels.method.title', { platform: name })).toContain(name);
      expect(t('channels.method.description', { platform: name })).toContain(
        name,
      );
    }
  });

  it('keeps the channel range message spacing in both locales', () => {
    const en = getTranslator('en');
    const zh = getTranslator('zh-CN');
    const key = 'channels.editor.validation.outOfRange';

    // The exclusive-floor shapes predate the inclusive bound. Folding the
    // lower clause into one variable moved a space inside the interpolation
    // and silently changed these two existing zh strings; pin them verbatim.
    expect(zh(key, { min: 0, max: 86_400_000 })).toBe(
      '请输入大于 0 且不超过 86400000 的数字。',
    );
    expect(zh(key, { min: 0 })).toBe('请输入大于 0 的数字。');
    expect(zh(key, { max: 4 })).toBe('请输入不超过 4 的数字。');
    expect(en(key, { min: 0, max: 86_400_000 })).toBe(
      'Enter a number greater than 0 and at most 86400000.',
    );

    // The inclusive floor is worded differently but padded the same way.
    expect(zh(key, { minInclusive: 0, max: 5000 })).toBe(
      '请输入不小于 0 且不超过 5000 的数字。',
    );
    expect(zh(key, { minInclusive: 0 })).toBe('请输入不小于 0 的数字。');
    expect(en(key, { minInclusive: 0, max: 5000 })).toBe(
      'Enter a number at least 0 and at most 5000.',
    );
  });

  it('keeps every WeChat login translation in both locales', () => {
    const en = getTranslator('en');
    const zh = getTranslator('zh-CN');
    for (const key of [...WEIXIN_LOGIN_KEYS, ...WEIXIN_EDITOR_KEYS]) {
      const vars = { id: 'wx-user-1', time: '2026-11-09 10:00' };
      expect(en(key, vars)).not.toBe(key);
      expect(zh(key, vars)).not.toBe(key);
      // zh against en, not zh against the key: the translator falls back to
      // EN per key, so a deleted zh entry would otherwise pass both checks.
      expect(zh(key, vars)).not.toBe(en(key, vars));
    }
  });

  it.each(WEB_SHELL_LANGUAGES)(
    'translates every AUTO reason and preserves diagnostics in %s',
    (language) => {
      const t = getTranslator(language);
      const en = getTranslator('en');
      const vars = { detail: ' (timeout)' };
      for (const [reason, template] of Object.entries(AUTO_MODE_MESSAGES)) {
        const key = `approval.autoMode.${reason}`;
        const value = t(key, vars);
        expect(value).not.toBe(key);
        if (language !== 'en') expect(value).not.toBe(en(key, vars));
        if (template.includes('{{detail}}')) {
          expect(value).toContain('(timeout)');
        }
      }
    },
  );

  it.each(WEB_SHELL_LANGUAGES)(
    'only recommends switching to Default outside Plan in %s',
    (language) => {
      const t = getTranslator(language);
      const defaultMode = {
        en: 'Default Mode',
        'zh-CN': '默认模式',
        'zh-TW': '預設模式',
        ru: 'режим по умолчанию',
        ar: 'الوضع الافتراضي',
        ja: 'デフォルトモード',
      }[language];
      const plan = t('approval.autoMode.plan_classifier_unavailable', {
        detail: ' (timeout)',
      });
      expect(plan).toContain('(timeout)');
      expect(plan).not.toContain(defaultMode);
      expect(t('approval.autoMode.classifier_unavailable')).toContain(
        defaultMode,
      );
    },
  );

  it('keeps every browser notification translation in both locales', () => {
    const en = getTranslator('en');
    const zh = getTranslator('zh-CN');
    for (const key of BROWSER_NOTIFICATION_KEYS) {
      const english = en(key, { text: 'Task' });
      const chinese = zh(key, { text: 'Task' });
      expect(english).not.toBe(key);
      expect(chinese).not.toBe(key);
      expect(chinese).not.toBe(english);
    }
    expect(en('browserNotifications.prompt', { text: 'Task' })).toBe(
      'Prompt: Task',
    );
    expect(zh('browserNotifications.reply', { text: 'Task' })).toBe(
      '回复：Task',
    );
  });

  it('keeps every read-aloud translation across all five locales', () => {
    const keys = Object.keys(READ_ALOUD_MESSAGES_EN);
    expect(keys.length).toBeGreaterThan(10);
    for (const catalog of [
      READ_ALOUD_MESSAGES_ZH,
      READ_ALOUD_MESSAGES_ZH_TW,
      READ_ALOUD_MESSAGES_RU,
      READ_ALOUD_MESSAGES_AR,
      READ_ALOUD_MESSAGES_JA,
    ]) {
      expect(Object.keys(catalog).sort()).toEqual([...keys].sort());
    }
    const en = getTranslator('en');
    const zh = getTranslator('zh-CN');
    for (const key of keys) {
      const english = en(key, { count: 3 });
      const chinese = zh(key, { count: 3 });
      expect(english).not.toBe(key);
      expect(chinese).not.toBe(key);
      expect(chinese).not.toBe(english);
    }
    expect(READ_ALOUD_MESSAGES_RU['readAloud.play']).toBe('Прочитать вслух');
  });

  it('keeps every local files translation in both locales (R1-11)', () => {
    const en = getTranslator('en');
    const zh = getTranslator('zh-CN');
    // The enumeration itself is load-bearing: the loop below cannot observe
    // its own source being replaced by the old hardcoded subset, so pin keys
    // outside that subset here.
    expect(LOCAL_FILES_MESSAGE_KEYS).toContain('localFiles.status.connected');
    expect(LOCAL_FILES_MESSAGE_KEYS).toContain(
      'localFiles.blocker.unsupportedDaemon',
    );
    // Derived from the EN catalog, not a hardcoded subset: a new localFiles
    // key enters the parity check automatically. The vars bag feeds the
    // function-valued entries (tools/gestureToast/insecureContext); string
    // entries ignore it.
    const vars = { count: 2, name: 'proj', localPort: 8080 };
    for (const key of LOCAL_FILES_MESSAGE_KEYS) {
      expect(en(key, vars)).not.toBe(key);
      expect(zh(key, vars)).not.toBe(key);
      // zh against en, not zh against the key: the translator falls back to EN
      // per key, so a deleted zh entry (or one pasted with the EN text) would
      // otherwise pass. Several of these are never rendered by a panel case.
      expect(zh(key, vars)).not.toBe(en(key, vars));
    }
    // Both locales must interpolate the directory name, not drop it (R4-4).
    expect(en('localFiles.gestureToast', vars)).toContain('proj');
    expect(zh('localFiles.gestureToast', vars)).toContain('proj');
    // The insecure-context instruction is function-valued too: pin its
    // local-port branch in both locales, naming the same address.
    const portVars = { localPort: 8080 };
    const enPort = en('localFiles.blocker.insecureContext', portVars);
    const zhPort = zh('localFiles.blocker.insecureContext', portVars);
    expect(enPort).toContain('http://localhost:8080');
    expect(zhPort).toContain('http://localhost:8080');
    expect(zhPort).not.toBe(enPort);
    const jaPort = getTranslator('ja')(
      'localFiles.blocker.insecureContext',
      portVars,
    );
    expect(jaPort).toContain('http://localhost:8080');
    expect(jaPort).not.toBe(enPort);
  });

  it('keeps the chat.* composer error strings localized in every catalog', () => {
    const en = getTranslator('en');
    // Derived from the EN catalog, not a hardcoded subset, so a new chat.* key
    // enters the parity check automatically; pin one known key so the derivation
    // cannot quietly be replaced by a subset.
    expect(CHAT_MESSAGE_KEYS).toContain('chat.failedToSend');
    // Compare against the EN value, not the raw key: the translator falls back
    // to EN per key, so a deleted entry (or one pasted with the EN text) would
    // otherwise silently degrade to English.
    for (const language of ['zh-CN', 'zh-TW', 'ru', 'ar', 'ja'] as const) {
      const translator = getTranslator(language);
      for (const key of CHAT_MESSAGE_KEYS) {
        expect(translator(key)).not.toBe(key);
        expect(translator(key)).not.toBe(en(key));
      }
    }
  });

  it('localizes the sidebar continuation badge in Arabic', () => {
    // The badge arrived from main after the Arabic catalog was split; a
    // missing entry falls back to EN inside an otherwise RTL label.
    const t = getTranslator('ar');
    expect(t('sidebar.continuationNeeded')).toBe('يلزم متابعة التنفيذ');
    expect(t('sidebar.continuationNeededShort')).toBe('متابعة');
  });

  it.each([
    [
      'en',
      "You've used up your weekly credits. Your credits are expected to reset in 2 days and 1 hour. Please try again after the reset.",
    ],
    ['zh-CN', '周额度已用完，预计将于2天 1小时后恢复，请在额度恢复后重试。'],
    [
      'ru',
      'Недельный лимит кредитов исчерпан. Ожидается сброс через 2 дня и 1 час. Повторите попытку после сброса.',
    ],
    [
      'ar',
      'لقد استنفدت رصيدك الأسبوعي ومن المتوقع إعادة تعيين رصيدك خلال يومين وساعة واحدة. يُرجى المحاولة مرة أخرى بعد إعادة التعيين.',
    ],
  ] as const)(
    'formats quota data through the %s catalog',
    (language, expected) => {
      const now = Date.parse('2026-11-04T00:00:00Z');
      const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
      try {
        expect(
          formatSubscriptionQuotaDisplay(
            {
              type: 'subscription_quota',
              memberType: 'pro',
              resetAt: now / 1000 + 49 * 3600,
            },
            getTranslator(language),
          ),
        ).toBe(expected);
      } finally {
        clock.mockRestore();
      }
    },
  );

  it('explains missing rewind identities in both locales', () => {
    expect(getTranslator('en')('rewind.identityUnavailable')).toContain(
      'no prompt identity',
    );
    expect(getTranslator('zh-CN')('rewind.identityUnavailable')).toContain(
      '身份',
    );
  });

  it('pluralizes deletion counts and explains unsupported sessions in both locales', () => {
    const en = getTranslator('en');
    expect(en('messageDelete.selected', { count: 1 })).toBe('1 group selected');
    expect(en('messageDelete.selected', { count: 2 })).toBe(
      '2 groups selected',
    );
    expect(en('messageDelete.confirmTitle', { count: 1 })).toBe(
      'Delete 1 message group?',
    );
    expect(en('messageDelete.confirmTitle', { count: 2 })).toBe(
      'Delete 2 message groups?',
    );
    expect(en('messageDelete.unsupported')).toBe(
      'Deleting saved messages is not supported for this session.',
    );
    expect(getTranslator('zh-CN')('messageDelete.unsupported')).toBe(
      '此会话不支持删除已保存的消息。',
    );
    expect(getTranslator('zh-CN')('messageDelete.selected', { count: 2 })).toBe(
      '已选 2 组',
    );
  });

  it('keeps task cancellation and elapsed-time copy available in both locales', () => {
    const en = getTranslator('en');
    const zh = getTranslator('zh-CN');
    expect(en('managed.tasks.title')).toBe('Session tasks');
    expect(zh('managed.tasks.title')).toBe('会话任务');
    expect(en('managed.tasks.cancel.stopping')).toBe(
      'Stop requested. Waiting for the task to end.',
    );
    expect(zh('managed.tasks.cancel.stopping')).toBe(
      '停止请求已送达，等待任务结束。',
    );
    expect(en('managed.tasks.seconds', { seconds: 12 })).toBe('12 seconds');
    expect(zh('managed.tasks.seconds', { seconds: 12 })).toBe('12 秒');
  });

  it('localizes the streaming elapsed time and explains the token estimate', () => {
    const en = getTranslator('en');
    const zh = getTranslator('zh-CN');
    expect(en('stream.duration', { hours: 0, minutes: 0, seconds: 52 })).toBe(
      '52s',
    );
    expect(en('stream.duration', { hours: 0, minutes: 1, seconds: 5 })).toBe(
      '1m 5s',
    );
    expect(en('stream.duration', { hours: 1, minutes: 2, seconds: 3 })).toBe(
      '1h 2m 3s',
    );
    expect(en('stream.duration', { hours: 0, minutes: 0, seconds: 0 })).toBe(
      '0s',
    );
    expect(zh('stream.duration', { hours: 0, minutes: 0, seconds: 52 })).toBe(
      '52秒',
    );
    expect(zh('stream.duration', { hours: 0, minutes: 1, seconds: 5 })).toBe(
      '1分5秒',
    );
    expect(zh('stream.duration', { hours: 1, minutes: 2, seconds: 3 })).toBe(
      '1小时2分3秒',
    );
    expect(zh('stream.duration', { hours: 0, minutes: 0, seconds: 0 })).toBe(
      '0秒',
    );
    const tw = getTranslator('zh-TW');
    expect(tw('stream.duration', { hours: 0, minutes: 0, seconds: 52 })).toBe(
      '52秒',
    );
    expect(tw('stream.duration', { hours: 0, minutes: 1, seconds: 5 })).toBe(
      '1分5秒',
    );
    expect(tw('stream.duration', { hours: 1, minutes: 2, seconds: 3 })).toBe(
      '1小時2分3秒',
    );
    // The zh hint spells out the press verb, progressing into the armed copy.
    expect(zh('stream.cancel')).toBe('按 Esc 取消');
    expect(tw('stream.cancel')).toBe('按 Esc 取消');
    // Content assertions: a missing zh entry would silently fall back to EN.
    expect(en('stream.tokensEstimate')).toContain('Estimated output tokens');
    expect(zh('stream.tokensEstimate')).toContain('估算的输出 token');
    expect(zh('stream.tokensEstimate')).not.toBe(en('stream.tokensEstimate'));
    expect(tw('stream.tokensEstimate')).toContain('估算的輸出 token');
    const ru = getTranslator('ru');
    expect(ru('stream.duration', { hours: 0, minutes: 1, seconds: 5 })).toBe(
      '1 мин 5 с',
    );
    expect(ru('stream.duration', { hours: 1, minutes: 2, seconds: 3 })).toBe(
      '1 ч 2 мин 3 с',
    );
    expect(ru('stream.duration', { hours: 0, minutes: 0, seconds: 0 })).toBe(
      '0 с',
    );
    expect(ru('stream.tokensEstimate')).toContain('оценка выходных токенов');
  });

  it('keeps filter translations available and pluralizes record counts', () => {
    const en = getTranslator('en');
    expect(en('trajectory.filter.search')).toBe('Search loaded records…');
    expect(getTranslator('zh-CN')('trajectory.filter.search')).toBe(
      '搜索已加载记录…',
    );
    expect(en('trajectory.filter.count', { count: 1 })).toBe('1 match');
    expect(en('trajectory.filter.count', { count: 2 })).toBe('2 matches');
    expect(en('trajectory.filter.truncated', { count: 1 })).toContain(
      '(1 record)',
    );
    expect(en('trajectory.filter.truncated', { count: 2 })).toContain(
      '(2 records)',
    );
  });
  it('keeps the follow-up suggestion setting copy overridden in EN', () => {
    const t = getTranslator('en');
    for (const key of FOLLOWUP_SETTING_KEYS) {
      expect(t(key)).not.toBe(key);
    }
  });

  // The daemon validates a saved voice only while Live Voice is on; the copy
  // must not promise an unconditional check, in either locale.
  it('states the provider-validation condition on the voice hint', () => {
    expect(getTranslator('en')('settings.liveSetup.voiceHint')).toContain(
      'when Live Voice is on',
    );
    expect(getTranslator('zh-CN')('settings.liveSetup.voiceHint')).toContain(
      '开启 Live Voice 时',
    );
  });

  it('carries the next-call hint in both locales', () => {
    // Content assertions, not just presence: a missing zh-CN entry falls
    // back to the EN copy, which a not-the-key check cannot catch.
    expect(getTranslator('en')('settings.liveSetup.appliesNextCall')).toContain(
      'next call',
    );
    expect(
      getTranslator('zh-CN')('settings.liveSetup.appliesNextCall'),
    ).toContain('下一次通话');
  });

  // The model hint points at the picker's custom entry by name; keep the two
  // strings in step in both locales.
  it('names the custom model entry in the model hint', () => {
    for (const language of ['en', 'zh-CN'] as const) {
      const t = getTranslator(language);
      expect(t('settings.liveSetup.modelHint')).toContain(
        t('settings.liveSetup.modelCustom'),
      );
    }
  });

  // A locale outside the shipped union (the provider is typed, but the
  // runtime value is not checked) must resolve from the EN table: content
  // assertions, so a mutation of the EN entry itself is caught.
  it('falls back to EN for a language outside the shipped union', () => {
    const t = getTranslator('fr' as unknown as WebShellLanguage);
    expect(t('managed.tasks.title')).toBe('Session tasks');
    expect(t('trajectory.filter.search')).toBe('Search loaded records…');
    expect(t('messageDelete.selected', { count: 2 })).toBe('2 groups selected');
    expect(t('welcome.prompt')).not.toBe('welcome.prompt');
  });
});

// ru is a full shipped catalog. These pins guard the normalizer branches,
// Goal pluralisation, and that chrome keys resolve from RU rather than EN.
describe('web-shell ru locale', () => {
  it.each([
    'scheduledTasks.delivery.configuredEndpointHint',
    'scheduledTasks.delivery.endpoint',
    'channels.editor.field.genericWebhook.webhookUrl',
    'channels.editor.field.genericWebhook.webhookUrl.description',
    'channels.editor.field.genericWebhook.bearerToken',
    'channels.editor.field.genericWebhook.bearerToken.description',
    'channels.editor.field.genericWebhook.allowPrivateNetwork',
    'channels.editor.field.genericWebhook.allowPrivateNetwork.description',
    'channels.editor.field.genericWebhook.networkDescription',
  ])('localizes Generic Webhook copy in Russian: %s', (key) => {
    const translated = getTranslator('ru')(key);
    expect(translated).not.toBe(key);
    expect(translated).not.toBe(getTranslator('en')(key));
  });

  it('keeps the Generic Webhook platform name unchanged in Russian', () => {
    expect(RU_PART6['channels.platform.name.generic-webhook']).toBe(
      'Generic Webhook',
    );
    expect(getTranslator('ru')('channels.platform.name.generic-webhook')).toBe(
      'Generic Webhook',
    );
  });

  it('normalizes ru spellings to ru and leaves the en/zh mappings untouched', () => {
    for (const value of [
      'ru',
      'ru-ru',
      'ru_ru',
      'russian',
      'русский',
      'RU',
      ' RU-RU ',
      // Region-qualified Russian must not fall through to en.
      'ru-UA',
      'ru-KZ',
      'ru-BY',
      'ru-MD',
    ]) {
      expect(normalizeLanguage(value)).toBe('ru');
    }
    expect(normalizeLanguage('en')).toBe('en');
    expect(normalizeLanguage('EN-US')).toBe('en');
    expect(normalizeLanguage('zh')).toBe('zh-CN');
    expect(normalizeLanguage('zh-cn')).toBe('zh-CN');
    expect(normalizeLanguage('zh_cn')).toBe('zh-CN');
    expect(normalizeLanguage('zh-TW')).toBe('zh-TW');
    expect(normalizeLanguage('zh_TW')).toBe('zh-TW');
    expect(normalizeLanguage('zh-Hant')).toBe('zh-TW');
    expect(normalizeLanguage('zh-HK')).toBe('zh-TW');
    // Region- and script-qualified Traditional tags reach the same catalog.
    for (const value of ['zh-MO', 'zh-Hant-TW', 'zh-hk-x', 'zh-mo-x']) {
      expect(normalizeLanguage(value)).toBe('zh-TW');
    }
    // Unrelated locales still collapse to en (fr is not shipped).
    expect(normalizeLanguage('fr-FR')).toBe('en');
    expect(normalizeLanguage('ja-JP')).toBe('ja');
    expect(normalizeLanguage(undefined)).toBe('en');
  });

  it('maps daemon language settings to ru, underscore and region forms included', () => {
    for (const value of [
      'ru',
      'ru-ru',
      'ru_ru',
      'russian',
      'русский',
      'RU',
      'ru-UA',
    ]) {
      expect(languageSettingToWebShellLanguage(value)).toBe('ru');
    }
    expect(languageSettingToWebShellLanguage('zh')).toBe('zh-CN');
    expect(languageSettingToWebShellLanguage('zh-TW')).toBe('zh-TW');
    expect(languageSettingToWebShellLanguage('zh_HK')).toBe('zh-TW');
    expect(languageSettingToWebShellLanguage('en')).toBe('en');
    expect(languageSettingToWebShellLanguage('fr')).toBeUndefined();
    expect(languageSettingToWebShellLanguage('ja')).toBe('ja');
    expect(languageSettingToWebShellLanguage('ja-JP')).toBe('ja');
  });

  it('lists ru, ar, and ja in the picker with their native labels', () => {
    expect(WEB_SHELL_LANGUAGES).toEqual([
      'en',
      'zh-CN',
      'zh-TW',
      'ru',
      'ar',
      'ja',
    ] as const);
    expect(languageLabel('ru')).toBe('Русский [ru]');
    expect(languageLabel('ar')).toBe('العربية [ar]');
    expect(languageLabel('ja')).toBe('日本語 [ja]');
  });

  it('lists every shipped language in the /language error and usage copy', () => {
    // The /language gate, help and completions derive from WEB_SHELL_LANGUAGES;
    // the error/usage copy must carry the same set, in every locale.
    const en = getTranslator('en');
    for (const language of WEB_SHELL_LANGUAGES) {
      const t = getTranslator(language);
      expect(t('language.invalid')).toContain('en, zh-CN, zh-TW, ru, ar, ja');
      expect(t('language.usage')).toContain('en|zh-CN|zh-TW|ru|ar|ja');
      expect(t('language.usage')).toContain('[--project|--global]');
      if (language !== 'en') {
        // The EN copy derives from the same list, so containment alone is
        // satisfied by the fallback; each locale must carry its own copy.
        expect(t('language.invalid')).not.toBe(en('language.invalid'));
        expect(t('language.usage')).not.toBe(en('language.usage'));
      }
    }
  });

  it('translates sidebar multiselect delete and select-all copy across every shipped language', () => {
    const en = getTranslator('en');
    const checks: Array<{
      key: string;
      vars?: Record<string, string | number>;
      includes?: string;
    }> = [
      { key: 'sidebar.selectAll' },
      { key: 'sidebar.deselectAll' },
      {
        key: 'sidebar.selectAllInWorkspace',
        vars: { name: 'demo' },
        includes: 'demo',
      },
      {
        key: 'sidebar.deselectAllInWorkspace',
        vars: { name: 'demo' },
        includes: 'demo',
      },
      {
        key: 'sidebar.bulkDeleteConfirmTitle',
        vars: { count: 5 },
        includes: '5',
      },
      {
        key: 'sidebar.bulkDeleteConfirmDescription',
        vars: { count: 5 },
        includes: '5',
      },
      { key: 'sidebar.bulkDeleteIncludesCurrent' },
      {
        key: 'sidebar.bulkDeleteSkippedNote',
        vars: { count: 5 },
        includes: '5',
      },
    ];
    for (const language of WEB_SHELL_LANGUAGES) {
      const t = getTranslator(language);
      for (const { key, vars, includes } of checks) {
        const value = t(key, vars);
        expect(value).not.toBe(key);
        if (language !== 'en') {
          expect(value).not.toBe(en(key, vars));
        }
        if (includes !== undefined) {
          expect(value).toContain(includes);
        }
      }
    }
    const ru = getTranslator('ru');
    expect(ru('sidebar.bulkDeleteConfirmDescription', { count: 1 })).toContain(
      '1 выбранная сессия',
    );
  });

  it('normalizes Arabic locale tags and settings without colliding with prefix neighbors', () => {
    for (const value of [
      'ar',
      'AR',
      'ar-SA',
      'ar-EG',
      'ar_sa',
      'arabic',
      'العربية',
      'عربي',
    ]) {
      expect(normalizeLanguage(value)).toBe('ar');
      expect(languageSettingToWebShellLanguage(value)).toBe('ar');
    }
    for (const nonArabic of ['armenian', 'aragonese']) {
      expect(normalizeLanguage(nonArabic)).toBe('en');
      expect(languageSettingToWebShellLanguage(nonArabic)).toBeUndefined();
      expect(isRtlLanguage(nonArabic)).toBe(false);
      expect(languageDirection(nonArabic)).toBe('ltr');
    }
    expect(isRtlLanguage('ar')).toBe(true);
    expect(isRtlLanguage('ar-SA')).toBe(true);
    expect(languageDirection('ar')).toBe('rtl');
    expect(languageDirection('ar-EG')).toBe('rtl');
    expect(isRtlLanguage('en')).toBe(false);
    expect(languageDirection('en')).toBe('ltr');
    expect(languageDirection('zh-CN')).toBe('ltr');
  });

  it('pluralizes Arabic transcript and interactive counters across all six CLDR forms', () => {
    const t = getTranslator('ar');
    expect(t('{{count}} days', { count: 0 })).toBe('0 أيام');
    expect(t('{{count}} days', { count: 1 })).toBe('يوم واحد');
    expect(t('{{count}} days', { count: 2 })).toBe('يومين');
    expect(t('{{count}} hours', { count: 2 })).toBe('ساعتين');
    expect(t('{{count}} days', { count: 3 })).toBe('3 أيام');
    expect(t('{{count}} days', { count: 11 })).toBe('11 يوماً');
    expect(t('{{count}} days', { count: 100 })).toBe('100 يوم');
    expect(t('{{count}} days', { count: 102 })).toBe('102 يوم');
    expect(t('{{count}} days', { count: 103 })).toBe('103 أيام');
    expect(t('{{count}} days', { count: 111 })).toBe('111 يوماً');

    expect(t('goal.turns', { count: 0 })).toBe('0 جولات');
    expect(t('goal.turns', { count: 1 })).toBe('جولة واحدة');
    expect(t('goal.turns', { count: 2 })).toBe('جولتان');
    expect(t('goal.turns', { count: 5 })).toBe('5 جولات');
    expect(t('goal.turns', { count: 15 })).toBe('15 جولة');
    expect(t('goal.turns', { count: 100 })).toBe('100 جولة');

    expect(t('goals.count', { count: 0 })).toBe('0 أهداف نشطة');
    expect(t('goals.count', { count: 1 })).toBe('هدف نشط واحد');
    expect(t('goals.count', { count: 2 })).toBe('هدفان نشطان');
    expect(t('goals.count', { count: 3 })).toBe('3 أهداف نشطة');
    expect(t('goals.count', { count: 11 })).toBe('11 هدفًا نشطًا');
    expect(t('goals.count', { count: 100 })).toBe('100 هدف نشط');

    expect(t('goals.dropped', { count: 1 })).toBe(
      'تعذر الوصول إلى جلسة واحدة — أي أهداف تشغّلها مفقودة من هذه القائمة.',
    );
    expect(t('goals.dropped', { count: 2 })).toBe(
      'تعذر الوصول إلى جلستين — أي أهداف تشغّلها مفقودة من هذه القائمة.',
    );
    expect(t('goal.tokens', { used: 42 })).toBe('42 رمز');
    expect(t('goal.tokensOfBudget', { used: 10, budget: 20 })).toBe(
      '10 / 20 رمز',
    );
  });

  it('labels the cached-token figure with the cache term, not the timer', () => {
    const t = getTranslator('ar');
    expect(
      t('tokenUsage.bar.detailTokens', {
        total: 9,
        input: 5,
        cached: 3,
        output: 4,
      }),
    ).toBe('الإجمالي 9 · الإدخال 5 (الذاكرة المؤقتة 3) · الإخراج 4');
  });

  it('localizes activity grouping options in Russian', () => {
    const ru = getTranslator('ru');
    const en = getTranslator('en');
    for (const key of [
      'sidebar.groupBy',
      'sidebar.groupWorkspace',
      'sidebar.groupActivityDate',
      'sidebar.groupThisWeek',
      'sidebar.groupLast30Days',
      'sidebar.groupOlder',
      'sidebar.recentConversations',
    ]) {
      expect(ru(key)).not.toBe(en(key));
    }
    expect(en('sidebar.recentConversations')).toBe('Recent conversations');
    expect(getTranslator('zh-CN')('sidebar.recentConversations')).toBe(
      '最近对话',
    );
    expect(ru('sidebar.recentConversations')).toBe('Недавние разговоры');
  });

  it('pluralises turn counters the Russian way', () => {
    const t = getTranslator('ru');
    expect(t('goal.turns', { count: 1 })).toBe('1 ход');
    expect(t('goal.turns', { count: 2 })).toBe('2 хода');
    expect(t('goal.turns', { count: 5 })).toBe('5 ходов');
    expect(t('goal.turns', { count: 11 })).toBe('11 ходов');
    expect(t('goal.turns', { count: 21 })).toBe('21 ход');
    // The budget side pluralises on the budget, not the used count.
    expect(t('goal.turnsOfBudget', { count: 1, budget: 1 })).toBe('1 / 1 ход');
    expect(t('goal.turnsOfBudget', { count: 1, budget: 2 })).toBe('1 / 2 хода');
    expect(t('goal.turnsOfBudget', { count: 3, budget: 11 })).toBe(
      '3 / 11 ходов',
    );
  });

  it('pluralises token spend the Russian way', () => {
    const t = getTranslator('ru');
    expect(t('goal.tokens', { used: 1 })).toBe('1 токен');
    expect(t('goal.tokens', { used: 3 })).toBe('3 токена');
    expect(t('goal.tokens', { used: 5 })).toBe('5 токенов');
    expect(t('goal.tokens', { used: 11 })).toBe('11 токенов');
    expect(t('goal.tokens', { used: 21 })).toBe('21 токен');
  });

  it('pluralises the token budget on the budget, not the used count', () => {
    const t = getTranslator('ru');
    // Plain numbers: production's abbreviated shape (>= 1000 → '1.2k')
    // coerces to NaN on both arms and would test the coercion, not the
    // operand.
    expect(t('goal.tokensOfBudget', { used: 1, budget: 2 })).toBe(
      '1 / 2 токена',
    );
    expect(t('goal.tokensOfBudget', { used: 3, budget: 11 })).toBe(
      '3 / 11 токенов',
    );
  });

  it('pluralises the goals counter the Russian way', () => {
    const t = getTranslator('ru');
    expect(t('goals.count', { count: 1 })).toBe('1 активная цель');
    expect(t('goals.count', { count: 2 })).toBe('2 активные цели');
    expect(t('goals.count', { count: 5 })).toBe('5 активных целей');
    expect(t('goals.count', { count: 11 })).toBe('11 активных целей');
    expect(t('goals.count', { count: 21 })).toBe('21 активная цель');
  });

  it('renders goals.dropped with the session count and the right plural', () => {
    const t = getTranslator('ru');
    expect(t('goals.dropped', { count: 3 })).toBe(
      'не удалось связаться с 3 сессиями — цели, которые они выполняли, отсутствуют в этом списке.',
    );
    expect(t('goals.dropped', { count: 5 })).toBe(
      'не удалось связаться с 5 сессиями — цели, которые они выполняли, отсутствуют в этом списке.',
    );
    expect(t('goals.dropped', { count: 1 })).toBe(
      'не удалось связаться с 1 сессией — цели, которые они выполняли, отсутствуют в этом списке.',
    );
    // 21 ends in 1: the one-form (instrumental singular) must apply.
    expect(t('goals.dropped', { count: 21 })).toBe(
      'не удалось связаться с 21 сессией — цели, которые они выполняли, отсутствуют в этом списке.',
    );
  });

  it('renders the Goal card from the ru catalog, not from EN', () => {
    const t = getTranslator('ru');
    const en = getTranslator('en');
    expect(t('goal.blocked')).toBe('Цель заблокирована');
    expect(t('goal.lastCheck')).toBe('Последняя проверка');
    expect(t('goal.status.blocked')).toBe('Заблокирована');
    expect(t('goals.title')).toBe('Цели');
    expect(t('goals.empty')).toBe(
      'Нет активных целей. Задайте: /goal <условие>.',
    );
    expect(t('goal.blocked')).not.toBe(en('goal.blocked'));
  });

  it.each([
    ['ui.disableWorkflowKeywordTrigger', ['workflow', 'ultracode', 'SDK']],
    ['privacy.usageStatisticsEnabled', ['обновление каталога models.dev']],
    [
      'policy.permissionStrategy',
      ['анонимен', 'X-Qwen-Client-Id', 'outcome:"cancelled"'],
    ],
    [
      'experimental.sessionWorkflow',
      ['По умолчанию выключено', 'подтверждения'],
    ],
    [
      'experimental.emitToolUseSummaries',
      ['интерактивном CLI', 'QWEN_CODE_EMIT_TOOL_USE_SUMMARIES=0'],
    ],
    [
      'tools.toolSearch.threshold',
      ['tools.eager', 'CodeModeOnly', 'tools.visible'],
    ],
  ])('preserves settings schema details in Russian for %s', (key, details) => {
    const t = getTranslator('ru');
    const description = t(`settings.description.${key}`);
    for (const detail of details) {
      expect(description).toContain(detail);
    }
  });

  it('renders chrome from the ru catalog, not from EN', () => {
    const t = getTranslator('ru');
    const en = getTranslator('en');
    expect(t('welcome.prompt')).toBe('Что вы хотите сделать?');
    expect(t('session.new')).toBe('Новая сессия');
    expect(t('sidebar.project')).toBe('Рабочие области');
    expect(t('settings.category.General')).toBe('Общие');
    expect(t('settings.category.Review')).toBe('Ревью');
    expect(t('settings.localControl.openDaemonStatus')).toBe(
      'Состояние демона',
    );
    expect(t('settings.localControl.openConnections')).toBe(
      'Удалённый доступ и подключения',
    );
    expect(t('settings.localControl.openInSettings')).toBe(
      'Открыть Local Control в настройках',
    );
    expect(t('settings.label.ui.theme')).toBe('Тема');
    expect(t('hooks.status.success')).toBe('Успешно');
    expect(t('hooks.status.running')).not.toBe(en('hooks.status.running'));
    expect(t('sidebar.recentSessions')).toBe('Недавние');
    expect(t('activity.title')).toBe('Активность');
    expect(
      t(
        'channels.editor.field.github.boundSessionActions.optionDescription.mention',
      ),
    ).toBe('Вас @упомянули в комментарии');
    expect(t('capacityChoice.capacity', { used: 1, limit: 2 })).not.toBe(
      en('capacityChoice.capacity', { used: 1, limit: 2 }),
    );
    // Unknown in every catalog: the key itself, as in all locales.
    expect(t('no.such.key')).toBe('no.such.key');
  });

  it('drops the Russian catalog from the transcript build', () => {
    expect(Object.keys(ruPart1Stub)).toEqual(['RU_PART1']);
    expect(Object.keys(ruPart2Stub)).toEqual(['RU_PART2']);
    expect(Object.keys(ruPart3Stub)).toEqual(['RU_PART3']);
    expect(Object.keys(ruPart4Stub)).toEqual(['RU_PART4']);
    expect(Object.keys(ruPart5Stub)).toEqual(['RU_PART5']);
    expect(Object.keys(ruPart6Stub)).toEqual(['RU_PART6']);
    expect(ruPart1Stub.RU_PART1).toEqual({});
    expect(ruPart2Stub.RU_PART2).toEqual({});
    expect(ruPart3Stub.RU_PART3).toEqual({});
    expect(ruPart4Stub.RU_PART4).toEqual({});
    expect(ruPart5Stub.RU_PART5).toEqual({});
    expect(ruPart6Stub.RU_PART6).toEqual({});
    expect(Object.keys(ruRemainderStub)).toEqual(['RU_REMAINDER']);
    expect(ruRemainderStub.RU_REMAINDER).toEqual({});
  });
});

describe('web-shell zh-TW locale', () => {
  it('uses Taiwan Traditional Chinese instead of the Simplified catalog', () => {
    const tw = getTranslator('zh-TW');
    const zh = getTranslator('zh-CN');
    expect(tw('files.title')).toBe('檔案');
    expect(zh('files.title')).toBe('文件');
    expect(tw('files.delete')).toBe('刪除檔案');
    expect(tw('managed.approval.failed')).toContain('審批回答');
    expect(
      tw(
        "You've used up your weekly credits.{{reset}} Please try again after the reset.",
        { reset: '' },
      ),
    ).toContain('週額度');
    expect(languageLabel('zh-TW')).toBe('繁體中文 [zh-TW]');
    expect(tw('language.invalid')).toContain('zh-TW');
  });

  it('resolves the Simplified script and region tags the Traditional side honours', () => {
    for (const tag of [
      'zh-Hans',
      'zh-Hans-CN',
      'zh_SG',
      'zh-sg-x',
      'zh-cn-x',
    ]) {
      expect(normalizeLanguage(tag)).toBe('zh-CN');
      expect(languageSettingToWebShellLanguage(tag)).toBe('zh-CN');
    }
    // Script wins over region: zh-Hant-CN stays Traditional.
    expect(normalizeLanguage('zh-Hant-CN')).toBe('zh-TW');
    expect(languageSettingToWebShellLanguage('zh-Hant-CN')).toBe('zh-TW');
  });

  it('covers every restart-recovery message key without relying on fallbacks', () => {
    expect(
      Object.keys(ZH_TW)
        .filter((key) => key.startsWith('restartRecovery.'))
        .sort(),
    ).toEqual([...RESTART_RECOVERY_MESSAGE_KEYS].sort());
    expect(
      Object.keys(ZH)
        .filter((key) => key.startsWith('restartRecovery.'))
        .sort(),
    ).toEqual([...RESTART_RECOVERY_MESSAGE_KEYS].sort());
    expect(
      Object.keys(RU)
        .filter((key) => key.startsWith('restartRecovery.'))
        .sort(),
    ).toEqual([...RESTART_RECOVERY_MESSAGE_KEYS].sort());
    for (const key of RESTART_RECOVERY_MESSAGE_KEYS) {
      expect(getTranslator('en')(key)).not.toBe(key);
      expect(getTranslator('zh-CN')(key)).not.toBe(key);
      expect(getTranslator('zh-TW')(key)).not.toBe(key);
      expect(getTranslator('ru')(key)).not.toBe(key);
    }
    for (const key of [
      'restartRecovery.dismiss',
      'restartRecovery.dismissAll',
      'restartRecovery.dismissFailed',
      'restartRecovery.dismissBatchStopped',
    ]) {
      expect(AR_INTERACTIVE_MESSAGES[key]).toBeTruthy();
      expect(getTranslator('ar')(key)).not.toBe(key);
    }
  });

  it.each(['zh-CN', 'zh-TW', 'ru', 'ar', 'ja'] as const)(
    'localizes the chapter name and turn count in %s',
    (language) => {
      const t = getTranslator(language);
      const en = getTranslator('en');
      expect(t('timeline.chapter')).not.toBe(en('timeline.chapter'));
      expect(t('timeline.chapterTurns', { count: 12 })).not.toBe(
        en('timeline.chapterTurns', { count: 12 }),
      );
      expect(t('timeline.bookmarked')).not.toBe(en('timeline.bookmarked'));
      expect(t('timeline.addBookmark')).not.toBe(en('timeline.addBookmark'));
      expect(t('timeline.removeBookmark')).not.toBe(
        en('timeline.removeBookmark'),
      );
      expect(t('timeline.bookmarkToggle')).not.toBe(
        en('timeline.bookmarkToggle'),
      );
      expect(t('timeline.bookmarksCount', { count: 3 })).not.toBe(
        en('timeline.bookmarksCount', { count: 3 }),
      );
      expect(t('timeline.filterBookmarks')).not.toBe(
        en('timeline.filterBookmarks'),
      );
      expect(t('timeline.showAllTurns')).not.toBe(en('timeline.showAllTurns'));
      expect(t('timeline.bookmarkUpdateFailed')).not.toBe(
        en('timeline.bookmarkUpdateFailed'),
      );
    },
  );

  it('carries no Simplified-only vocabulary in any entry', () => {
    for (const [key, value] of Object.entries(ZH_TW)) {
      const text = typeof value === 'function' ? value({}) : value;
      expect(`${key}: ${text}`).not.toMatch(SIMPLIFIED_ONLY_GLYPHS);
    }
  });

  it('translates the surfaces that would otherwise stay English', () => {
    const tw = getTranslator('zh-TW');
    const ru = getTranslator('ru');
    const en = getTranslator('en');
    for (const key of [
      'sidebar.gitCloneJobGone',
      'channels.editor.field.github.prCommentWatch',
      'channels.editor.field.github.prCommentWatch.description',
      'sidebar.liveVoicePending',
      'memory.lastDream',
      'memory.savedIn',
      'managed.artifactLibrary.title',
      'managed.artifactLibrary.description',
      'managed.artifactLibrary.empty',
      'managed.artifactLibrary.unavailable',
      'managed.artifactLibrary.workspaceGone',
      'managed.artifactLibrary.loadFailed',
      'managed.artifactLibrary.unavailableBadge',
      'managed.artifactLibrary.sessionFallback',
      'managed.artifactLibrary.refresh',
      'managed.artifactLibrary.close',
      'userMessage.automatic.title',
      'workspaceArtifactLibrary.title',
      'workspaceArtifactLibrary.description',
      'workspaceArtifactLibrary.type',
      'workspaceArtifactLibrary.allTypes',
      'workspaceArtifactLibrary.web',
      'workspaceArtifactLibrary.document',
      'workspaceArtifactLibrary.image',
      'workspaceArtifactLibrary.table',
      'workspaceArtifactLibrary.media',
      'workspaceArtifactLibrary.other',
      'workspaceArtifactLibrary.source',
      'workspaceArtifactLibrary.allSessions',
      'workspaceArtifactLibrary.state',
      'workspaceArtifactLibrary.allStates',
      'workspaceArtifactLibrary.sort',
      'workspaceArtifactLibrary.time',
      'workspaceArtifactLibrary.name',
      'workspaceArtifactLibrary.size',
      'workspaceArtifactLibrary.results',
      'workspaceArtifactLibrary.filterPlaceholder',
      'workspaceArtifactLibrary.scanning',
      'workspaceArtifactLibrary.enumerationComplete',
      'workspaceArtifactLibrary.finishedWithErrors',
      'workspaceArtifactLibrary.partialBanner',
      'workspaceArtifactLibrary.empty',
      'workspaceArtifactLibrary.filterEmpty',
      'workspaceArtifactLibrary.persistenceUnavailable',
      'workspaceArtifactLibrary.runtimeUnavailable',
      'workspaceArtifactLibrary.loadFailed',
      'workspaceArtifactLibrary.sessionErrorsTitle',
      'workspaceArtifactLibrary.sessionFallback',
      'workspaceArtifactLibrary.archivedBadge',
      'workspaceArtifactLibrary.activeBadge',
      'workspaceArtifactLibrary.openSession',
      'workspaceArtifactLibrary.jumpToPreview',
      'workspaceArtifactLibrary.loadMore',
      'workspaceArtifactLibrary.refresh',
      'workspaceArtifactLibrary.retry',
    ]) {
      expect(tw(key, { path: '/w' })).not.toBe(en(key, { path: '/w' }));
    }
    expect(getTranslator('zh-CN')('userMessage.automatic.title')).toBe(
      '自动触发',
    );
    expect(ru('userMessage.automatic.title')).toBe(
      'Автоматическое срабатывание',
    );
    expect(tw('userMessage.automatic.title')).toBe('自動觸發');
    expect(tw('sidebar.liveVoicePending')).toBe('語音通話');
    expect(tw('memory.savedIn', { path: '/w' })).toBe('已儲存於 /w');
    expect(getTranslator('zh-CN')('memory.menu')).toBe('记忆');
    expect(tw('memory.menu')).toBe('記憶');
    expect(getTranslator('zh-CN')('managed.install.skillsTitle')).toBe(
      '托管技能',
    );
    expect(tw('managed.install.skillsTitle')).toBe('託管技能');
    expect(getTranslator('zh-CN')('managed.extensions.title')).toBe('托管扩展');
    expect(tw('managed.extensions.title')).toBe('託管擴充');
    expect(getTranslator('zh-CN')('local.memory')).toBe('管理记忆');
    expect(tw('local.memory')).toBe('管理記憶');
    expect(getTranslator('zh-CN')('contextUsage.memoryFiles')).toBe('记忆文件');
    expect(tw('contextUsage.memoryFiles')).toBe('記憶檔案');
    expect(
      getTranslator('zh-CN')('sidebar.removeWorkspaceMemoryTasks', {
        count: 2,
      }),
    ).toBe('记忆任务：2');
    expect(tw('sidebar.removeWorkspaceMemoryTasks', { count: 2 })).toBe(
      '記憶任務：2',
    );
    expect(
      tw('channels.editor.field.genericWebhook.bearerToken.description'),
    ).toBe('可選，於 Authorization 標頭中傳送。接收服務不需要認證時可留空。');
  });

  it('covers every Simplified Chinese catalog key in Traditional Chinese', () => {
    const missing = Object.keys(ZH).filter((key) => !(key in ZH_TW));
    expect(missing).toEqual([]);
  });

  it('names the column axis 欄, the row axis 行 and the machine 電腦', () => {
    const tw = getTranslator('zh-TW');
    expect(tw('markdownTable.freezeFirstColumn')).toBe('凍結首欄');
    expect(tw('markdownTable.unfreezeFirstColumn')).toBe('取消凍結首欄');
    expect(tw('markdownTable.hideColumn')).toBe('隱藏欄');
    expect(tw('markdownTable.showHiddenColumns', { count: 2 })).toBe(
      '顯示 2 個隱藏欄',
    );
    expect(tw('markdownTable.column', { index: 3 })).toBe('第 3 欄');
    expect(tw('markdownTable.resizeColumn', { column: 'A' })).toBe(
      '調整 A 欄寬',
    );
    expect(tw('markdownTable.rows', { count: 10 })).toBe('共10行');
    expect(tw('workspaceHost.thisComputer')).toBe('這臺電腦');
    expect(tw('daemon.connection.saved')).toBe('已連線的電腦');
  });

  it('reports only the table truncation that happened', () => {
    const tw = getTranslator('zh-TW');
    const shape = {
      visibleRows: 5,
      totalRows: 10,
      visibleColumns: 3,
      totalColumns: 3,
    };
    expect(tw('echartsChart.tableNotice', { ...shape, omittedRows: 5 })).toBe(
      '顯示 5/10 行',
    );
    expect(
      tw('echartsChart.tableNotice', { ...shape, omittedColumns: 2 }),
    ).toBe('顯示 3/3 欄');
    expect(
      tw('echartsChart.tableNotice', {
        ...shape,
        omittedRows: 5,
        omittedColumns: 2,
      }),
    ).toBe('顯示 5/10 行，3/3 欄');
  });
});

// The catalog checks above pin named key lists, so newly added keys are not
// swept automatically. The touch follow-up keys are pinned here across every
// shipped catalog: a missing entry would silently fall back to EN in the UI.
const TOUCH_FOLLOWUP_KEYS = [
  'composerMobile.acceptFollowup',
  'composerMobile.dismissFollowup',
  'composerMobile.caretUp',
  'composerMobile.caretDown',
  'composerMobile.caretRight',
  'composerMobile.insertSlash',
  'composerMobile.insertAt',
  'composerMobile.collapseComposer',
  'composerMobile.expandComposer',
  'composerMobile.expandComposerWithDraft',
  'composerMobile.expandComposerRunning',
  'composerMobile.expandComposerRunningWithDraft',
] as const;

const MOBILE_COLLAPSE_KEYS = [
  'composerMobile.collapseComposer',
  'composerMobile.expandComposer',
  'composerMobile.expandComposerWithDraft',
  'composerMobile.expandComposerRunning',
  'composerMobile.expandComposerRunningWithDraft',
] as const;

describe('touch follow-up catalog parity', () => {
  it('carries the touch follow-up and mobile collapse keys in every shipped catalog', () => {
    for (const key of TOUCH_FOLLOWUP_KEYS) {
      const en = getTranslator('en')(key);
      expect(en).not.toBe(key);
      for (const language of ['zh-CN', 'zh-TW', 'ru'] as const) {
        const translated = getTranslator(language)(key);
        expect(translated).not.toBe(key);
        expect(translated).not.toBe(en);
      }
    }
    for (const key of MOBILE_COLLAPSE_KEYS) {
      const en = getTranslator('en')(key);
      for (const language of ['zh-CN', 'zh-TW', 'ru', 'ar', 'ja'] as const) {
        const translated = getTranslator(language)(key);
        expect(translated).not.toBe(key);
        expect(translated).not.toBe(en);
        if (language === 'zh-TW') {
          expect(`${key}: ${translated}`).not.toMatch(SIMPLIFIED_ONLY_GLYPHS);
        }
      }
    }
  });
});

it('localizes managed.gitChanges keys in every non-EN full managed catalog', () => {
  const keys = Object.keys(ZH).filter((k) => k.includes('gitChanges'));
  const catalogs = { 'zh-CN': ZH, 'zh-TW': ZH_TW, ja: JA, ru: RU, ar: AR };
  expect(keys).toHaveLength(9);
  const enT = getTranslator('en');
  for (const key of keys) {
    const vars = { base: 'abc1234', count: 7 };
    const en = enT(key, vars);
    for (const [lang, catalog] of Object.entries(catalogs)) {
      expect(Object.hasOwn(catalog, key), `${lang}:${key}`).toBe(true);
      const text = getTranslator(lang as WebShellLanguage)(key, vars);
      expect(text).not.toBe(en);
      expect(text).not.toBe(key);
      if (key.endsWith('summary')) expect(text).toContain('abc1234');
      if (key.endsWith('summary')) expect(text).toContain('7');
      if (lang === 'zh-TW') expect(text).not.toMatch(SIMPLIFIED_ONLY_GLYPHS);
    }
  }
  const sKey = 'managed.gitChanges.summary';
  expect(enT(sKey, { base: 'b', count: 1 })).toMatch(/· 1 file$/);
  expect(enT(sKey, { base: 'b', count: 7 })).toMatch(/· 7 files$/);
});

const SETTINGS_NAV_KEYS = [
  'settings.category.Review',
  'settings.localControl.openDaemonStatus',
  'settings.localControl.openConnections',
  'settings.localControl.openInSettings',
] as const;

const MODEL_SHORTCUT_KEYS = [
  'model.favorites',
  'model.recent',
  'model.pin',
  'model.unpin',
  'model.alias',
  'model.samples',
  'model.success',
  'model.ttft',
] as const;

describe('model shortcut catalog parity', () => {
  it('carries the favorite and shortcut labels in every shipped catalog', () => {
    for (const key of MODEL_SHORTCUT_KEYS) {
      const en = getTranslator('en')(key);
      expect(en).not.toBe(key);
      for (const language of ['zh-CN', 'zh-TW', 'ru', 'ar', 'ja'] as const) {
        const translated = getTranslator(language)(key);
        expect(translated).not.toBe(key);
        expect(translated).not.toBe(en);
        if (language === 'zh-TW') {
          expect(`${key}: ${translated}`).not.toMatch(SIMPLIFIED_ONLY_GLYPHS);
        }
      }
    }
  });
});

describe('send command catalog parity', () => {
  const SEND_REFUSAL_KEYS = [
    'send.commandCase',
    'send.managedNewOnly',
    'send.managedUnavailable',
    'send.managedInvalid',
  ] as const;

  it('localizes every /send refusal in each shipped catalog', () => {
    for (const key of SEND_REFUSAL_KEYS) {
      const en = getTranslator('en')(key);
      expect(en).not.toBe(key);
      for (const language of ['zh-CN', 'zh-TW', 'ru', 'ar', 'ja'] as const) {
        const translated = getTranslator(language)(key);
        expect(translated).not.toBe(key);
        expect(translated).not.toBe(en);
      }
    }
  });
});

describe('settings navigation catalog parity', () => {
  it('carries the Review category and Daemon cross-link labels in every shipped catalog', () => {
    for (const key of SETTINGS_NAV_KEYS) {
      const en = getTranslator('en')(key);
      expect(en).not.toBe(key);
      for (const language of ['zh-CN', 'zh-TW', 'ru', 'ar', 'ja'] as const) {
        const translated = getTranslator(language)(key);
        expect(translated).not.toBe(key);
        expect(translated).not.toBe(en);
        if (language === 'zh-TW') {
          expect(`${key}: ${translated}`).not.toMatch(SIMPLIFIED_ONLY_GLYPHS);
        }
      }
    }
  });
});

const OUTPUT_LANGUAGE_GATE_KEYS = [
  'language.outputBusy',
  'language.outputGoalBlocked',
] as const;

describe('output-language gate catalog parity', () => {
  it('carries both gate messages in every shipped catalog', () => {
    for (const key of OUTPUT_LANGUAGE_GATE_KEYS) {
      const en = getTranslator('en')(key);
      expect(en).not.toBe(key);
      for (const language of ['zh-CN', 'zh-TW', 'ru'] as const) {
        const translated = getTranslator(language)(key);
        expect(translated).not.toBe(key);
        expect(translated).not.toBe(en);
      }
    }
  });
});

describe('overload strip messages interpolate their readings', () => {
  const vars = { ratio: '2.50', lag: 20, reason: 'cpu_load' };

  it.each(['en', 'zh-CN', 'zh-TW', 'ru'] as const)(
    '%s renders the readings, not the raw template',
    (language) => {
      const t = getTranslator(language);
      const detail = t('sidebar.overloadDetail', vars);
      expect(detail).toContain('2.50');
      expect(detail).toContain('20');
      expect(detail).toContain('cpu_load');
      if (language !== 'en') {
        // Parity: a dropped translation would silently render the EN template.
        expect(detail).not.toBe(
          getTranslator('en')('sidebar.overloadDetail', vars),
        );
      }
      expect(detail).not.toContain('{ratio}');
      expect(detail).not.toContain('{lag}');
      expect(detail).not.toContain('{reason}');
      expect(t('sidebar.overloadPaused')).not.toBe('sidebar.overloadPaused');
    },
  );
});

const ARCHIVED_PANEL_KEYS = [
  'sidebar.archivedSearchPlaceholder',
  'sidebar.clearSearch',
  'sidebar.archiveFilterAndSort',
  'sidebar.archiveType',
  'sidebar.archiveTypeAll',
  'sidebar.archiveTypeLocal',
  'sidebar.archiveTypeCloud',
  'sidebar.sortArchived',
  'sidebar.sortUpdated',
  'sidebar.sortCreated',
  'sidebar.sortAlphabetical',
  'sidebar.archivedAtLabel',
  'sidebar.updatedAtLabel',
  'sidebar.createdAtLabel',
  'sidebar.lastQuestionAtLabel',
  'sidebar.allWorkspaces',
  'sidebar.archivedCount',
  'sidebar.archivedCountMore',
  'sidebar.archivedLoadMore',
  'sidebar.archivedFilteredEmpty',
  'sidebar.archivedWorkspaceEmpty',
  'sidebar.clearFilters',
  'sidebar.showAllWorkspaces',
  'sidebar.archivedPaginationHint',
] as const;

describe('archived conversations catalog parity', () => {
  it('carries every archived conversations key in every shipped catalog and keeps transcript stub empty', () => {
    expect(archivedSessionsStub.ARCHIVED_SESSIONS_MESSAGES_EN).toEqual({});
    expect(archivedSessionsStub.ARCHIVED_SESSIONS_MESSAGES_ZH).toEqual({});
    expect(archivedSessionsStub.ARCHIVED_SESSIONS_MESSAGES_RU).toEqual({});
    expect(archivedSessionsStub.ARCHIVED_SESSIONS_MESSAGES_AR).toEqual({});
    expect(archivedSessionsStub.ARCHIVED_SESSIONS_MESSAGES_JA).toEqual({});
    expect(prAttentionStub.PR_ATTENTION_MESSAGES_EN).toEqual({});
    expect(prAttentionStub.PR_ATTENTION_MESSAGES_ZH).toEqual({});
    expect(prAttentionStub.PR_ATTENTION_MESSAGES_RU).toEqual({});
    expect(workspaceRemovalStub.WORKSPACE_REMOVAL_MESSAGES_EN).toEqual({});
    expect(workspaceRemovalStub.WORKSPACE_REMOVAL_MESSAGES_ZH).toEqual({});
    expect(workspaceRemovalStub.WORKSPACE_REMOVAL_MESSAGES_RU).toEqual({});
    for (const key of Object.keys(WORKSPACE_REMOVAL_MESSAGES_EN) as Array<
      keyof typeof WORKSPACE_REMOVAL_MESSAGES_EN
    >) {
      const en = getTranslator('en')(key);
      expect(en).not.toBe(key);
      for (const language of ['zh-CN', 'zh-TW', 'ru', 'ar', 'ja'] as const) {
        const translated = getTranslator(language)(key);
        expect(translated).not.toBe(key);
        expect(translated).not.toBe(en);
        if (language === 'zh-TW') {
          expect(`${key}: ${translated}`).not.toMatch(SIMPLIFIED_ONLY_GLYPHS);
        }
      }
    }
    for (const key of ARCHIVED_PANEL_KEYS) {
      const en = getTranslator('en')(key, { count: 2 });
      expect(en).not.toBe(key);
      for (const language of ['zh-CN', 'zh-TW', 'ru', 'ar', 'ja'] as const) {
        const translated = getTranslator(language)(key, { count: 2 });
        expect(translated).not.toBe(key);
        expect(translated).not.toBe(en);
        if (language === 'zh-TW') {
          expect(`${key}: ${translated}`).not.toMatch(SIMPLIFIED_ONLY_GLYPHS);
        }
      }
    }
    for (const key of [
      'sidebar.archivedAtLabel',
      'sidebar.updatedAtLabel',
      'sidebar.createdAtLabel',
      'sidebar.lastQuestionAtLabel',
    ] as const) {
      for (const language of WEB_SHELL_LANGUAGES) {
        const rendered = getTranslator(language)(key, { time: '2026-11-25' });
        expect(rendered).toContain('2026-11-25');
      }
    }
  });
});

const PR_ATTENTION_KEYS = Object.keys(PR_ATTENTION_MESSAGES_EN) as Array<
  keyof typeof PR_ATTENTION_MESSAGES_EN
>;

describe('PR attention catalog parity', () => {
  it('carries every PR attention key in zh-CN, zh-TW, ru, and ar, preserves interpolation placeholders, and keeps transcript stub empty (R1-9, F2)', () => {
    expect(PR_ATTENTION_KEYS.length).toBeGreaterThan(0);
    expect(prAttentionStub.PR_ATTENTION_MESSAGES_EN).toEqual({});
    expect(prAttentionStub.PR_ATTENTION_MESSAGES_ZH).toEqual({});
    expect(prAttentionStub.PR_ATTENTION_MESSAGES_RU).toEqual({});
    expect(prAttentionStub.PR_ATTENTION_MESSAGES_JA).toEqual({});
    const varsA = {
      count: 42,
      number: 42,
      author: 'octocat',
      sha: 'abc1234',
      time: '5m ago',
      passed: 12,
      failed: 1,
      total: 13,
      login: 'octocat',
      dismissed: 2,
      method: 'Squash',
    };
    const varsB = {
      count: 99,
      number: 43,
      author: 'hubot',
      sha: 'def5678',
      time: '9m ago',
      passed: 7,
      failed: 4,
      total: 9,
      login: 'hubot',
      dismissed: 3,
      method: 'Rebase',
    };
    const paramNames = [
      'count',
      'number',
      'author',
      'sha',
      'time',
      'passed',
      'failed',
      'total',
      'login',
      'dismissed',
      'method',
    ] as const;
    let interpolatedKeyCount = 0;

    for (const key of PR_ATTENTION_KEYS) {
      const enA = getTranslator('en')(key, varsA);
      const enB = getTranslator('en')(key, varsB);
      expect(enA).not.toBe(key);
      // Detect interpolated parameters by comparing EN output across two
      // distinct parameter bags — works for both string and function entries.
      const activeParams = paramNames.filter(
        (name) =>
          enA.includes(String(varsA[name])) &&
          enB.includes(String(varsB[name])) &&
          enA !== enB,
      );
      if (activeParams.length > 0) {
        interpolatedKeyCount += 1;
      }
      for (const language of ['zh-CN', 'zh-TW', 'ru', 'ar', 'ja'] as const) {
        const translatedA = getTranslator(language)(key, varsA);
        const translatedB = getTranslator(language)(key, varsB);
        expect(translatedA).not.toBe(key);
        expect(translatedA).not.toBe(enA);
        for (const param of activeParams) {
          expect(translatedA).toContain(String(varsA[param]));
          expect(translatedB).toContain(String(varsB[param]));
          expect(translatedA).not.toBe(translatedB);
        }
        expect(translatedA).not.toMatch(
          /\{(count|author|sha|time|passed|failed|total|login|dismissed|method)\}/,
        );
        if (language === 'zh-TW') {
          expect(`${key}: ${translatedA}`).not.toMatch(SIMPLIFIED_ONLY_GLYPHS);
        }
      }
    }
    // Non-vacuity floor: all 39 parameterized PR attention & action keys were exercised.
    expect(interpolatedKeyCount).toBe(39);
    expect(getTranslator('en')('sessionWatch.needsHuman', { count: 2 })).toBe(
      'Human 2',
    );
    expect(
      getTranslator('en')('sidebar.sessionPrUnresolvedThreads', { count: 1 }),
    ).toBe('1 unresolved review thread');
    expect(
      getTranslator('en')('sidebar.sessionPrUnresolvedThreads', { count: 3 }),
    ).toBe('3 unresolved review threads');
    expect(
      getTranslator('en')('sidebar.sessionPrUnresolvedThreadsOverflow', {
        count: 5,
      }),
    ).toBe('5+ unresolved review threads');
  });

  it('keeps the new-session and in-session start hints distinct in every locale', () => {
    const sessionPhrases = {
      en: ['in a new session', 'in this session'],
      'zh-CN': ['在新会话中', '在本会话中'],
      'zh-TW': ['在新會話中', '在本會話中'],
      ru: ['в новой сессии', 'в этой сессии'],
      ar: ['في جلسة جديدة', 'في هذه الجلسة'],
    } as const;
    for (const [language, [newSession, inSession]] of Object.entries(
      sessionPhrases,
    )) {
      const t = getTranslator(language as keyof typeof sessionPhrases);
      const newHint = t('autofixPr.action.startHint', { number: 42 });
      const inHint = t('autofixPr.action.startInSessionHint', { number: 42 });
      expect(newHint).toContain(newSession);
      expect(inHint).toContain(inSession);
      expect(newHint).not.toBe(inHint);
    }
  });

  it('pins exact pending-checks wording and cross-surface dialog alignment across all five locales (R2-1, R1-1)', () => {
    const expectedPendingLabels = {
      en: 'Checks pending',
      'zh-CN': '检查待完成',
      'zh-TW': '檢查待完成',
      ru: 'Проверки ожидаются',
      ar: 'الفحوصات معلقة',
      ja: 'チェック保留中',
    } as const;
    for (const [language, expected] of Object.entries(expectedPendingLabels)) {
      const sidebarLabel = getTranslator(
        language as keyof typeof expectedPendingLabels,
      )('sidebar.sessionPrCiPending');
      const dialogLabel = getTranslator(
        language as keyof typeof expectedPendingLabels,
      )('githubPrs.checksPending');
      expect(sidebarLabel).toBe(expected);
      expect(dialogLabel).toBe(expected);
      expect(sidebarLabel).toBe(dialogLabel);
    }
  });
});

describe('PR failing-checks label parity', () => {
  // The generic parity block above only requires a translation to differ from
  // the key and from English, so any single catalog could drift back to its own
  // wording while the suite stays green. Pin the exact values and the agreement
  // with the dialog/autofix surfaces that render the same failing state.
  it.each(WEB_SHELL_LANGUAGES)(
    'pins the sidebar failing label to the dialog wording in %s',
    (language) => {
      const expected = {
        en: ['Checks failing', 'Checks failing (2)'],
        'zh-CN': ['检查失败', '检查失败（2）'],
        'zh-TW': ['檢查失敗', '檢查失敗（2）'],
        ru: ['Проверки не проходят', 'Проверки не проходят (2)'],
        ar: ['الفحوصات فاشلة', 'الفحوصات فاشلة (2)'],
        ja: ['チェック失敗', 'チェック失敗 (2)'],
      } as const;
      const [label, countLabel] = expected[language];
      expect(getTranslator(language)('sidebar.sessionPrCiFailed')).toBe(label);
      expect(getTranslator(language)('githubPrs.checksFailing')).toBe(label);
      expect(
        getTranslator(language)('sidebar.sessionPrCiFailedCount', {
          count: 2,
        }),
      ).toBe(countLabel);
    },
  );
});

const AUTOFIX_PR_ENTRY_KEYS = [
  'autofixPrWatches.health.initializing',
  'autofixPrWatches.health.watching',
  'autofixPrWatches.health.fixing',
  'autofixPrWatches.health.stalled',
  'autofixPrWatches.health.degraded',
  'autofixPrWatches.health.needs_human',
  'autofixPrWatches.health.paused',
  'autofixPrWatches.health.completed',
  'autofixPrWatches.manualRecovery',
  'autofixPrWatches.addWatch',
  'autofixPrWatches.resume',
  'autofixPrWatches.resumeHint',
  'autofixPrWatches.restart',
  'autofixPrWatches.restartHint',
  'autofixPrWatches.cleanUp',
  'autofixPrWatches.cleanUpHint',
  'autofixPrWatches.cleanUpNewSessionHint',
  'autofixPrWatches.stopNewSessionHint',
  'autofixPrWatches.resumeFailed',
  'autofixPrWatches.startFailed',
  'autofixPrWatches.fleetPaused',
  'autofixPr.action.start',
  'autofixPr.action.startHint',
  'autofixPr.action.startInSessionHint',
  'autofixPr.action.resume',
  'autofixPr.action.resumeHint',
  'autofixPr.action.watching',
  'autofixPr.action.fixing',
  'autofixPr.action.retrying',
  'autofixPr.action.needsHuman',
  'autofixPr.action.openWatchHint',
  'autofixPr.sessionTitle',
  'autofixPr.dialog.title',
  'autofixPr.dialog.workspace',
  'autofixPr.dialog.prLabel',
  'autofixPr.dialog.prPlaceholder',
  'autofixPr.dialog.prInvalid',
  'autofixPr.dialog.openPrs',
  'autofixPr.dialog.loadingPrs',
  'autofixPr.dialog.watchedBadge',
  'autofixPr.dialog.mode',
  'autofixPr.dialog.modeWatch',
  'autofixPr.dialog.modeOnce',
  'autofixPr.dialog.every',
  'autofixPr.dialog.everyInvalid',
  'autofixPr.dialog.reply',
  'autofixPr.dialog.instructions',
  'autofixPr.dialog.instructionsPlaceholder',
  'autofixPr.dialog.cancel',
  'autofixPr.dialog.submit',
  'autofixPr.dialog.openWatch',
  'autofixPr.dialog.alreadyWatched',
  'autofixPr.error.workspaceUnavailable',
  'autofixPr.menu.start',
  'autofixPr.menu.resume',
  'autofixPr.menu.openWatch',
  'sidebar.prWatchesActive',
  'sidebar.prWatchesNeedsHuman',
] as const;

const PR_COMMAND_MESSAGE_KEYS = [
  'prCommand.usage',
  'prCommand.noneBound',
  'prCommand.boundList',
  'prCommand.invalidRef',
  'prCommand.resolveFailed',
  'prCommand.ghUnavailable',
  'prCommand.bound',
  'prCommand.alreadyBound',
  'prCommand.bindFailed',
  'prCommand.bindFailedWithMessage',
  'prCommand.unbound',
  'prCommand.notBound',
  'prCommand.urlMismatch',
  'prCommand.unbindFailed',
  'prCommand.unbindFailedWithMessage',
  'prCommand.unbindUnsupported',
  'prCommand.readFailed',
  'prCommand.attachmentsUnsupported',
  'sessionsOverview.boundPrsLabel',
  'sessionsOverview.unbindPrAction',
  'sessionsOverview.unbindPrFailed',
] as const;

describe('direct /pr command catalog parity', () => {
  it('carries every prCommand key in every shipped catalog without simplified-only glyphs in zh-TW', () => {
    const vars = {
      list: '#42 (open)',
      number: 42,
      url: 'https://github.com/o/r/pull/42',
      message: 'locked',
    };
    for (const key of PR_COMMAND_MESSAGE_KEYS) {
      const en = getTranslator('en')(key, vars);
      expect(en).not.toBe(key);
      for (const language of ['zh-CN', 'zh-TW', 'ru', 'ar', 'ja'] as const) {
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

describe('autofix-pr entry points catalog parity', () => {
  it('carries every autofix-pr entry point key in every shipped catalog without simplified-only glyphs in zh-TW', () => {
    const vars = { pr: 42, number: 42, count: 2, status: 'Watching' };
    for (const key of AUTOFIX_PR_ENTRY_KEYS) {
      const en = getTranslator('en')(key, vars);
      expect(en).not.toBe(key);
      if (
        /^autofixPrWatches\.(health\.|manualRecovery|resume|fleetPaused$)/.test(
          key,
        )
      ) {
        expect(getTranslator('ar')(key, vars)).not.toBe(en);
      }
      for (const language of ['zh-CN', 'zh-TW', 'ru'] as const) {
        const translated = getTranslator(language)(key, vars);
        expect(translated).not.toBe(key);
        expect(translated).not.toBe(en);
        if (language === 'zh-TW') {
          expect(`${key}: ${translated}`).not.toMatch(SIMPLIFIED_ONLY_GLYPHS);
        }
      }
    }
  });

  it('pins the unified watch sessionTitle, menu.resume, and dialog.submit labels across locales', () => {
    const expected = {
      en: ['Watch PR #42', 'Resume watch on PR #42', 'Start watching'],
      'zh-CN': ['监视 PR #42', '恢复监视 PR #42', '开始监视'],
      'zh-TW': ['監視 PR #42', '恢復監視 PR #42', '開始監視'],
      ru: [
        'Наблюдение за PR #42',
        'Возобновить наблюдение PR #42',
        'Начать наблюдение',
      ],
      ar: ['Watch PR #42', 'Resume watch on PR #42', 'Start watching'],
    } as const;
    for (const [language, [title, resume, submit]] of Object.entries(
      expected,
    )) {
      const t = getTranslator(language as keyof typeof expected);
      expect(t('autofixPr.sessionTitle', { number: 42 })).toBe(title);
      expect(t('autofixPr.menu.resume', { number: 42 })).toBe(resume);
      expect(t('autofixPr.dialog.submit')).toBe(submit);
    }
  });
});

// The zh coverage sweep (docs/design/web-shell-zh-coverage.md): new keys ship
// in EN + zh-CN + zh-TW; ru keeps the partial-catalog EN fallback (#13391).
const ZH_COVERAGE_NEW_KEYS = [
  'artifact.detailTitle',
  'artifact.automationSnapshot',
  'artifact.field.type',
  'artifact.field.storage',
  'artifact.field.status',
  'artifact.field.source',
  'artifact.field.size',
  'artifact.field.created',
  'artifact.field.tool',
  'artifact.field.toolCall',
  'artifact.descriptionSection',
  'artifact.detailsSection',
  'artifact.locationSection',
  'artifact.automationId',
  'artifact.schedule',
  'artifact.timezone',
  'artifact.nextRun',
  'artifact.loading',
  'artifact.notFound',
  'artifact.loadingImage',
  'artifact.noFileChanges',
  'artifact.noDiff',
  'artifact.diffUnavailable',
  'artifact.directoryUnsupported',
  'artifact.badge',
  'artifact.closeTab',
  'artifact.closeTabTitle',
  'artifact.downloadFile',
  'artifact.previewTitle',
  'diff.fileDiff',
  'common.rightPanel',
  'files.previewFailed',
  'files.previewAttachmentFailed',
  'dialog.close',
  'breadcrumb.label',
  'breadcrumb.more',
  'at.previousTab',
  'at.nextTab',
  'composer.removeTag',
  'composer.removeImage',
  'spinner.label',
  'artifact.value.kind.Audio',
  'artifact.value.kind.HTML',
  'artifact.value.kind.Markdown',
  'artifact.value.kind.PDF',
  'artifact.value.kind.Image',
  'artifact.value.kind.Video',
  'artifact.value.kind.Word',
  'artifact.value.kind.Excel',
  'artifact.value.kind.PowerPoint',
  'artifact.value.kind.CSV',
  'artifact.value.kind.Notebook',
  'artifact.value.kind.Document',
  'artifact.value.kind.image',
  'artifact.value.kind.video',
  'artifact.value.kind.audio',
  'artifact.value.kind.file',
  'artifact.value.kind.link',
  'artifact.value.kind.other',
  'artifact.value.kind.artifact',
  'artifact.value.storage.workspace',
  'artifact.value.storage.external_url',
  'artifact.value.storage.managed',
  'artifact.value.storage.published',
  'artifact.value.source.tool',
  'artifact.value.source.hook',
  'artifact.value.source.client',
  'artifact.value.status.available',
  ...'managed.gitIndex,managed.gitRefs,managed.gitIndex.commitAria,managed.gitIndex.changes,managed.gitIndex.updating,managed.gitIndex.verifyFailed,managed.gitRetry,managed.gitIndex.empty,managed.gitIndex.stage,managed.gitIndex.unstage,managed.gitIndex.allStaged,managed.gitIndex.previewRequired,managed.gitIndex.authorName,managed.gitIndex.email,managed.gitIndex.message,managed.gitIndex.confirm,managed.gitIndex.commitButton,managed.gitRefs.branches,managed.gitRefs.updating,managed.gitRefs.verifyFailed,managed.gitRefs.noAttachedHead,managed.gitRefs.ahead,managed.gitRefs.behind,managed.gitRefs.noUpstream,managed.gitRefs.current,managed.gitRefs.inUse,managed.gitRefs.switch,managed.gitRefs.switchTo,managed.gitRefs.createBranch,managed.gitRefs.newBranchAria,managed.gitRefs.branchNamePlaceholder,managed.gitRefs.remotes,managed.gitRefs.noRemotes,managed.gitRefs.removeRemote,managed.gitRefs.urlHidden,managed.gitRefs.remoteName,managed.gitRefs.remoteNamePlaceholder,managed.gitRefs.githubUrl,managed.gitRefs.updateRemote,managed.gitRefs.addRemote,managed.gitCancel,managed.gitConfirm,managed.gitIndex.nameHelp,managed.gitIndex.emailHelp,managed.gitIndex.messageConfirmHelp,managed.gitRefs.nameUnsupported,managed.gitRevoked,managed.gitRecheck,managed.gitRefs.urlHelp'.split(
    ',',
  ),
] as const;

// Protocol tokens and acronyms deliberately stay identical across locales;
// the parity guard asserts that invariance explicitly instead of demanding a
// different translation.
const INVARIANT_PROTOCOL_KEYS = new Set<string>([
  'artifact.value.kind.HTML',
  'artifact.value.kind.Markdown',
  'artifact.value.kind.PDF',
  'artifact.value.kind.Word',
  'artifact.value.kind.Excel',
  'artifact.value.kind.PowerPoint',
  'artifact.value.kind.CSV',
]);

describe('zh coverage sweep catalog parity', () => {
  it('carries every new key in EN, zh-CN, and zh-TW, with ru falling back to EN', () => {
    const vars = { title: 'Files', name: 'a.png', path: '/w/a.md', error: 'x' };
    for (const key of ZH_COVERAGE_NEW_KEYS) {
      const en = getTranslator('en')(key, vars);
      expect(en).not.toBe(key);
      for (const language of ['zh-CN', 'zh-TW'] as const) {
        const translated = getTranslator(language)(key, vars);
        expect(translated).not.toBe(key);
        if (INVARIANT_PROTOCOL_KEYS.has(key)) {
          expect(translated).toBe(en);
        } else {
          expect(translated).not.toBe(en);
        }
        if (language === 'zh-TW') {
          expect(`${key}: ${translated}`).not.toMatch(SIMPLIFIED_ONLY_GLYPHS);
        }
      }
      expect(getTranslator('ru')(key, vars)).toBe(en);
    }
  });

  it.each([
    [
      'sidebar.gitCloneJobGone',
      '该克隆任务已不可用，无法确认其结果。请检查工作区列表或目标是否存在，然后再尝试克隆。',
    ],
    ['channels.editor.field.github.prCommentWatch', 'PR 评论监视'],
    ['about.noProxy', '无代理'],
    ['about.noSandbox', '无沙箱'],
    ['sidebar.liveVoicePending', '语音聊天'],
    ['workflow.history.agents', '智能体'],
    ['workflow.metric.agents', '智能体'],
    ['workflow.metric.tokens', 'Token'],
    ['tasks.detail.tokenCount', 'Token 数'],
    ['goals.budget.tokens', 'Token 数'],
  ])('pins the translated zh-CN value of %s', (key, expected) => {
    const zh = getTranslator('zh-CN');
    expect(zh(key)).toBe(expected);
    expect(zh(key)).not.toBe(getTranslator('en')(key));
  });

  it('translates the PR comment watch description in zh-CN', () => {
    const key = 'channels.editor.field.github.prCommentWatch.description';
    expect(getTranslator('zh-CN')(key)).toBe(
      '轮询绑定 PR 上同账号的会话评论与行内评审评论，并把每条新评论投递给未发布它的每个绑定会话。默认开启；关闭即禁用。需开启「投递到 PR 绑定会话」。',
    );
  });

  it.each([
    ['about.noProxy', '無代理'],
    ['about.noSandbox', '無沙箱'],
    ['workflow.history.agents', '智慧體'],
    ['workflow.metric.agents', '智慧體'],
    ['workflow.metric.tokens', 'Token'],
    ['tasks.detail.tokenCount', 'Token 數'],
    ['goals.budget.tokens', 'Token 數'],
  ])('pins the translated zh-TW value of %s', (key, expected) => {
    const tw = getTranslator('zh-TW');
    expect(tw(key)).toBe(expected);
    expect(`${key}: ${tw(key)}`).not.toMatch(SIMPLIFIED_ONLY_GLYPHS);
  });

  it('renders the parameterised copy in both Chinese variants', () => {
    const zh = getTranslator('zh-CN');
    const tw = getTranslator('zh-TW');
    expect(zh('artifact.closeTab', { title: '文件' })).toBe('关闭 文件');
    expect(zh('artifact.downloadFile', { name: 'a.png' })).toBe('下载 a.png');
    expect(zh('artifact.previewTitle', { path: '/w/a.md' })).toBe(
      '预览 /w/a.md',
    );
    expect(zh('artifact.diffUnavailable', { error: 'boom' })).toBe(
      '差异不可用：boom',
    );
    expect(zh('composer.removeTag', { name: 'x.png' })).toBe('移除 x.png');
    expect(tw('artifact.closeTab', { title: '檔案' })).toBe('關閉 檔案');
    expect(tw('artifact.downloadFile', { name: 'a.png' })).toBe('下載 a.png');
    expect(tw('artifact.previewTitle', { path: '/w/a.md' })).toBe(
      '預覽 /w/a.md',
    );
    expect(tw('artifact.diffUnavailable', { error: 'boom' })).toBe(
      '差異不可用：boom',
    );
    expect(tw('composer.removeTag', { name: 'x.png' })).toBe('移除 x.png');
  });

  it('pins the localized artifact protocol values', () => {
    const en = getTranslator('en');
    const zh = getTranslator('zh-CN');
    const tw = getTranslator('zh-TW');
    expect(zh('spinner.label')).toBe('加载中...');
    expect(tw('spinner.label')).toBe('載入中…');
    expect(en('spinner.label')).toBe('Loading');
    expect(zh('artifact.value.kind.link')).toBe('链接');
    expect(tw('artifact.value.kind.link')).toBe('連結');
    expect(zh('artifact.value.kind.image')).toBe('图片');
    expect(zh('artifact.value.kind.video')).toBe('视频');
    expect(zh('artifact.value.kind.audio')).toBe('音频');
    expect(tw('artifact.value.kind.image')).toBe('圖片');
    expect(tw('artifact.value.kind.video')).toBe('影片');
    expect(tw('artifact.value.kind.audio')).toBe('音訊');
    expect(tw('artifact.value.kind.file')).toBe('檔案');
    expect(tw('artifact.value.kind.Document')).toBe('文件');
    expect(tw('artifact.value.kind.file')).not.toBe(
      tw('artifact.value.kind.Document'),
    );
    expect(zh('artifact.value.storage.external_url')).toBe('外部链接');
    expect(zh('artifact.value.source.tool')).toBe('工具');
    expect(zh('artifact.value.source.hook')).toBe('钩子');
    expect(tw('artifact.value.source.hook')).toBe('掛鉤');
    expect(en('artifact.value.source.hook')).toBe('hook');
    expect(zh('artifact.value.status.available')).toBe('可用');
    expect(tw('artifact.value.storage.published')).toBe('已發佈');
    expect(en('artifact.value.storage.external_url')).toBe('external_url');
    expect(en('artifact.value.status.available')).toBe('available');
    expect(en('artifact.value.kind.link')).toBe('link');
    expect(en('artifact.value.kind.video')).toBe('video');
    expect(en('artifact.value.kind.audio')).toBe('audio');
    expect(en('artifact.value.kind.image')).toBe('image');
  });

  it('keeps the English copy byte-identical', () => {
    const en = getTranslator('en');
    expect(en('artifact.loading')).toBe('Loading artifact...');
    expect(en('artifact.notFound')).toBe('Artifact not found.');
    expect(en('artifact.loadingImage')).toBe('Loading image...');
    expect(en('artifact.noFileChanges')).toBe('No file changes to review.');
    expect(en('artifact.noDiff')).toBe('No diff available.');
    expect(en('artifact.directoryUnsupported')).toBe(
      'Directories cannot be opened as artifacts.',
    );
    expect(en('artifact.badge')).toBe('artifact');
    expect(en('dialog.close')).toBe('Close');
    expect(en('common.rightPanel')).toBe('Right panel');
    expect(en('files.previewFailed')).toBe('Failed to preview file');
    expect(en('files.previewAttachmentFailed')).toBe(
      'Failed to preview attachment',
    );
    expect(en('about.noProxy')).toBe('no proxy');
    expect(en('about.noSandbox')).toBe('no sandbox');
    expect(en('sidebar.liveVoicePending')).toBe('Voice chat');
    expect(en('workflow.history.agents')).toBe('Agents');
    expect(en('tasks.detail.tokenCount')).toBe('Tokens');
    expect(en('goals.budget.tokens')).toBe('Tokens');
    expect(en('composer.removeImage')).toBe('Remove image');
    expect(en('diff.fileDiff')).toBe('File diff');
    expect(en('at.previousTab')).toBe('Previous tab');
    expect(en('at.nextTab')).toBe('Next tab');
  });
});

const BACKGROUND_ROUND_KEYS = [
  'background.rounds.shell',
  'background.rounds.monitor',
  'background.rounds.agent',
  'background.rounds.workflow',
  'background.rounds.generic',
  'background.rounds.expand',
  'background.rounds.collapse',
] as const;

const DAEMON_CHARTS_SYNC_KEYS = [
  'daemon.charts.syncBarLabel',
  'daemon.charts.syncLive',
  'daemon.charts.syncComparing',
  'daemon.charts.syncPinned',
  'daemon.charts.syncHint',
  'daemon.charts.syncClear',
] as const;

describe('daemon charts sync catalog parity', () => {
  it('carries all daemon charts sync keys in every shipped catalog without simplified-only glyphs in zh-TW', () => {
    for (const key of DAEMON_CHARTS_SYNC_KEYS) {
      const en = getTranslator('en')(key);
      expect(en).not.toBe(key);
      for (const language of ['zh-CN', 'zh-TW', 'ru', 'ar', 'ja'] as const) {
        const translated = getTranslator(language)(key);
        expect(translated).not.toBe(key);
        expect(translated).not.toBe(en);
        if (language === 'zh-TW') {
          expect(`${key}: ${translated}`).not.toMatch(SIMPLIFIED_ONLY_GLYPHS);
        }
      }
    }
  });
});

describe('background rounds catalog parity', () => {
  it('carries all background-round collapse keys in every shipped catalog without simplified-only glyphs in zh-TW', () => {
    for (const key of [...BACKGROUND_ROUND_KEYS, 'askUser.recommended']) {
      const vars =
        key === 'askUser.recommended' ||
        key.endsWith('expand') ||
        key.endsWith('collapse')
          ? undefined
          : { count: 20 };
      const en = getTranslator('en')(key, vars);
      expect(en).not.toBe(key);
      for (const language of ['zh-CN', 'zh-TW', 'ru', 'ar', 'ja'] as const) {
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

// Derived from the module so a newly added key is visited by every locale
// assertion instead of silently falling back to English.
const DAEMON_STATUS_CONTROLS_KEYS = Object.keys(
  DAEMON_STATUS_CONTROLS_MESSAGES_EN,
);

const DAEMON_STATUS_CONTROLS_VARS: Record<
  string,
  Record<string, string | number> | undefined
> = {
  'sidebar.daemonStatusSummary': { status: 'Warning', count: 2 },
  'sidebar.daemonStatusLevelOnly': { status: 'Warning' },
};

describe('daemon status controls and sidebar health indicator catalog parity', () => {
  it('ships all daemon refresh/copy and sidebar health keys in every locale without simplified-only glyphs in zh-TW and keeps the transcript stub empty', () => {
    expect(daemonStatusControlsStub.DAEMON_STATUS_CONTROLS_MESSAGES_EN).toEqual(
      {},
    );
    expect(daemonStatusControlsStub.DAEMON_STATUS_CONTROLS_MESSAGES_ZH).toEqual(
      {},
    );
    expect(daemonStatusControlsStub.DAEMON_STATUS_CONTROLS_MESSAGES_RU).toEqual(
      {},
    );
    expect(DAEMON_STATUS_CONTROLS_KEYS.length).toBeGreaterThan(0);
    expect(
      getTranslator('en')('sidebar.daemonStatusSummary', {
        status: 'Warning',
        count: 1,
      }),
    ).toBe('Daemon Status — Warning (1 issue)');
    expect(
      getTranslator('en')('sidebar.daemonStatusSummary', {
        status: 'Warning',
        count: 2,
      }),
    ).toBe('Daemon Status — Warning (2 issues)');
    for (const key of DAEMON_STATUS_CONTROLS_KEYS) {
      const vars = DAEMON_STATUS_CONTROLS_VARS[key];
      const en = getTranslator('en')(key, vars);
      expect(en).not.toBe(key);
      for (const language of ['zh-CN', 'zh-TW', 'ru', 'ar', 'ja'] as const) {
        const translated = getTranslator(language)(key, vars);
        expect(translated).not.toBe(key);
        expect(translated).not.toBe(en);
        if (language === 'zh-TW') {
          expect(`${key}: ${translated}`).not.toMatch(SIMPLIFIED_ONLY_GLYPHS);
        }
      }
    }
    // Count 3 renders numerically in every shipped locale (Arabic uses a dual
    // noun without digits for 2), pinning count interpolation across all five.
    for (const language of WEB_SHELL_LANGUAGES) {
      expect(
        getTranslator(language)('sidebar.daemonStatusSummary', {
          status: 'Warning',
          count: 3,
        }),
      ).toContain('3');
    }
  });
});

const DAEMON_STATUS_INVARIANT_KEYS = new Set(['daemon.memory.source.rss']);

describe('daemon status rich diagnostics catalog parity', () => {
  // Compare the packs' OWN key sets. Reading through getTranslator cannot prove
  // presence: its `messages[key] ?? EN[key] ?? key` fallback lets the English
  // entry satisfy the very assertion meant to prove a locale defines the key.
  it('defines every daemon-status key in each locale pack directly', () => {
    const enKeys = Object.keys(DAEMON_STATUS_MESSAGES_EN).sort();
    for (const [name, pack] of [
      ['ZH', daemonStatusReal.DAEMON_STATUS_MESSAGES_ZH],
      ['ZH_TW', daemonStatusReal.DAEMON_STATUS_MESSAGES_ZH_TW],
      ['RU', daemonStatusReal.DAEMON_STATUS_MESSAGES_RU],
      ['AR', daemonStatusReal.DAEMON_STATUS_MESSAGES_AR],
      ['JA', daemonStatusReal.DAEMON_STATUS_MESSAGES_JA],
    ] as const) {
      expect(`${name}:${Object.keys(pack).sort().join(',')}`).toBe(
        `${name}:${enKeys.join(',')}`,
      );
    }
    // The locale files own `daemon.runtime.channel*`; assert them on the
    // catalogs too, so a deletion cannot hide behind the English fallback.
    for (const [name, catalog] of [
      ['ZH', ZH],
      ['ZH_TW', ZH_TW],
      ['RU', RU],
    ] as const) {
      for (const key of [
        'daemon.runtime.channel',
        'daemon.runtime.channelWorker',
      ]) {
        expect(`${name}:${key}:${Object.hasOwn(catalog, key)}`).toBe(
          `${name}:${key}:true`,
        );
      }
    }
  });

  // The stub must cover exactly the real module's export set — pinning five
  // known names let a sixth locale pack ship without a stub and silently spread
  // its full catalog into the transcript bundle.
  it('keeps one empty transcript stub per real catalog export', () => {
    expect(Object.keys(daemonStatusStub).sort()).toEqual(
      Object.keys(daemonStatusReal).sort(),
    );
    for (const value of Object.values(daemonStatusStub)) {
      expect(value).toEqual({});
    }
  });

  it('translates every non-invariant key away from English and keeps zh-TW traditional', () => {
    const vars = {
      count: 3,
      active: 4,
      sampled: 2,
      reported: 1,
      spaces: 'new_lo_space',
      value: 5,
    };
    for (const key of Object.keys(DAEMON_STATUS_MESSAGES_EN)) {
      const en = getTranslator('en')(key, vars);
      expect(en).not.toBe(key);
      for (const language of ['zh-CN', 'zh-TW', 'ru', 'ar', 'ja'] as const) {
        const translated = getTranslator(language)(key, vars);
        expect(translated).not.toBe(key);
        if (DAEMON_STATUS_INVARIANT_KEYS.has(key)) {
          expect(translated).toBe(en);
        } else {
          expect(translated).not.toBe(en);
        }
        if (language === 'zh-TW') {
          expect(`${key}: ${translated}`).not.toMatch(SIMPLIFIED_ONLY_GLYPHS);
        }
      }
    }
  });

  // CLDR Arabic: 1 -> one, 2 -> two (dual), 3..10 -> few, 11..99 -> many
  // (singular counted noun), 100+ -> other. A real daemon advertises 60-157
  // features, so the hard-coded 3..10 plural was ungrammatical in production.
  it('uses CLDR Arabic forms for the counted daemon-status titles', () => {
    const ar = getTranslator('ar');
    expect(ar('daemon.config.featuresCount', { count: 1 })).toBe('ميزة واحدة');
    expect(ar('daemon.config.featuresCount', { count: 2 })).toBe('ميزتان');
    expect(ar('daemon.config.featuresCount', { count: 3 })).toBe('3 ميزات');
    expect(ar('daemon.config.featuresCount', { count: 60 })).toBe('60 ميزة');
    expect(ar('daemon.config.featuresCount', { count: 157 })).toBe('157 ميزة');
    expect(ar('daemon.workspaces.titleCount', { count: 1 })).toBe(
      'مساحة عمل (1)',
    );
    expect(ar('daemon.workspaces.titleCount', { count: 2 })).toBe(
      'مساحتا عمل (2)',
    );
    expect(ar('daemon.workspaces.titleCount', { count: 3 })).toBe(
      'مساحات عمل (3)',
    );
    expect(ar('daemon.workspaces.titleCount', { count: 11 })).toBe(
      'مساحة عمل (11)',
    );
    expect(ar('daemon.channelWorkers.titleCount', { count: 1 })).toBe(
      'عامل قنوات (1)',
    );
    expect(ar('daemon.channelWorkers.titleCount', { count: 2 })).toBe(
      'عاملا قنوات (2)',
    );
    expect(ar('daemon.channelWorkers.titleCount', { count: 5 })).toBe(
      'عوامل قنوات (5)',
    );
    expect(ar('daemon.channelWorkers.titleCount', { count: 20 })).toBe(
      'عامل قنوات (20)',
    );
    // The Arabic heap term must match the basis badge in the same card.
    expect(ar('daemon.memory.mainProcess')).toBe(
      'العملية الرئيسية (RSS / كومة)',
    );
    expect(ar('daemon.memory.source.heap')).toContain('كومة');
  });

  it('names the listener dimension by identity, not by port, in Chinese', () => {
    expect(getTranslator('zh-CN')('daemon.transport.byListener')).toBe(
      '按监听端',
    );
    expect(getTranslator('zh-TW')('daemon.transport.byListener')).toBe(
      '依監聽端',
    );
  });

  it('keeps ACP channel and messaging channel worker distinct in every locale', () => {
    for (const language of WEB_SHELL_LANGUAGES) {
      const tr = getTranslator(language);
      expect(tr('daemon.runtime.channel')).not.toBe(
        tr('daemon.runtime.channelWorker'),
      );
    }
    expect(getTranslator('en')('daemon.runtime.channel')).toBe('ACP channel');
    expect(getTranslator('zh-CN')('daemon.runtime.channel')).toBe('ACP 通道');
    expect(getTranslator('zh-CN')('daemon.runtime.channelWorker')).toBe(
      '消息通道 Worker',
    );
    expect(getTranslator('zh-TW')('daemon.runtime.channelWorker')).toBe(
      '訊息通道 Worker',
    );
  });
});

const SPLIT_VIEW_SLICE1_KEYS = [
  'splitView.openInChat',
  'splitView.paneReconnect',
  'splitView.paneReconnecting',
  'splitView.paneStatusRunning',
  'splitView.paneStatusApproval',
  'splitView.paneStatusError',
  'splitView.paneTabs',
  'splitView.pickerSearchPlaceholder',
  'splitView.pickerSearchLabel',
  'splitView.pickerNoMatches',
] as const;

describe('splitView slice 1 catalog parity', () => {
  it('carries all 10 split-view slice 1 keys in every shipped catalog without simplified-only glyphs in zh-TW', () => {
    for (const key of SPLIT_VIEW_SLICE1_KEYS) {
      const en = getTranslator('en')(key);
      expect(en).not.toBe(key);
      for (const language of ['zh-CN', 'zh-TW', 'ru', 'ar', 'ja'] as const) {
        const translated = getTranslator(language)(key);
        expect(translated).not.toBe(key);
        expect(translated).not.toBe(en);
        if (language === 'zh-TW') {
          expect(`${key}: ${translated}`).not.toMatch(SIMPLIFIED_ONLY_GLYPHS);
        }
      }
    }
  });
});
describe('settings validation and scope-policy catalog parity', () => {
  it('ships all settings validation and tighten-only copy across every language', () => {
    const entries: Array<
      [string, Record<string, string | number> | undefined]
    > = [
      ['settings.invalidInteger', undefined],
      // Bounds whose digits are not already substrings of the surrounding
      // copy, so a template that dropped its interpolation could not pass.
      ['settings.numberOutOfRange', { min: 7, max: 42 }],
      ['settings.numberTooSmall', { min: 7 }],
      ['settings.numberTooLarge', { max: 42 }],
      ['settings.tightenOnlyHint', undefined],
    ];
    for (const [key, vars] of entries) {
      const en = getTranslator('en')(key, vars);
      expect(en).not.toBe(key);
      // The source catalog must interpolate too, not only the translations.
      if (vars?.min !== undefined) expect(en).toContain(String(vars.min));
      if (vars?.max !== undefined) expect(en).toContain(String(vars.max));
      // A range must read low→high; `toContain` alone would let a locale ship
      // "between 42 and 7" for every bounded numeric setting.
      if (vars?.min !== undefined && vars?.max !== undefined) {
        expect(en.indexOf(String(vars.min))).toBeLessThan(
          en.indexOf(String(vars.max)),
        );
      }
      for (const language of ['zh-CN', 'zh-TW', 'ru', 'ar', 'ja'] as const) {
        const translated = getTranslator(language)(key, vars);
        expect(translated).not.toBe(key);
        expect(translated).not.toBe(en);
        if (vars?.min !== undefined) {
          expect(translated).toContain(String(vars.min));
        }
        if (vars?.max !== undefined) {
          expect(translated).toContain(String(vars.max));
        }
        if (vars?.min !== undefined && vars?.max !== undefined) {
          expect(translated.indexOf(String(vars.min))).toBeLessThan(
            translated.indexOf(String(vars.max)),
          );
        }
        if (language === 'zh-TW') {
          expect(`${key}: ${translated}`).not.toMatch(SIMPLIFIED_ONLY_GLYPHS);
        }
      }
    }
  });

  it('localizes managed.result.downloadTooLarge across every supported language', () => {
    const key = 'managed.result.downloadTooLarge';
    const en = getTranslator('en')(key, { limit: '16 MiB' });
    expect(en).not.toBe(key);
    expect(en).toContain('16 MiB');
    for (const language of ['zh-CN', 'zh-TW', 'ru', 'ar', 'ja'] as const) {
      const translated = getTranslator(language)(key, { limit: '16 MiB' });
      expect(translated).not.toBe(key);
      expect(translated).not.toBe(en);
      expect(translated).toContain('16 MiB');
      if (language === 'zh-TW') {
        expect(`${key}: ${translated}`).not.toMatch(SIMPLIFIED_ONLY_GLYPHS);
      }
    }
  });
});

describe('environment sub-session catalog parity', () => {
  it('carries the sub-session section title in every shipped catalog', () => {
    const key = 'environment.subSessions';
    const en = getTranslator('en')(key);
    expect(en).not.toBe(key);
    for (const language of ['zh-CN', 'zh-TW', 'ru', 'ar', 'ja'] as const) {
      const translated = getTranslator(language)(key);
      expect(translated).not.toBe(key);
      expect(translated).not.toBe(en);
      if (language === 'zh-TW') {
        expect(`${key}: ${translated}`).not.toMatch(SIMPLIFIED_ONLY_GLYPHS);
      }
    }
  });
});

describe('background task workflow starting label', () => {
  it('is translated in every shipped catalog', () => {
    const en = getTranslator('en')('tasks.starting');
    for (const language of ['zh-CN', 'zh-TW', 'ru', 'ar', 'ja'] as const) {
      const translated = getTranslator(language)('tasks.starting');
      expect(translated).not.toBe(en);
      expect(translated).not.toBe('');
    }
    expect(getTranslator('ar')('tasks.starting')).toBe('جارٍ البدء');
  });
});

describe('Russian timeout and vision-bridge terminology consistency', () => {
  it('uses hyphenated тайм-аут and визуальный мост across the Russian catalog', () => {
    const ru = getTranslator('ru');
    expect(ru('daemon.limits.sessionIdle')).toBe('Тайм-аут простоя сессии');
    expect(ru('shell.result.timeout')).toBe('Тайм-аут');
    expect(ru('hooks.status.timeout')).toBe('Тайм-аут');
    expect(ru('model.setVisionTimeout')).toBe(
      'Задать тайм-аут визуального моста',
    );
    expect(ru('settings.description.visionModel')).toContain('визуальный мост');
    expect(ru('settings.label.visionBridgeTimeoutMs')).toBe(
      'Тайм-аут визуального моста (мс)',
    );
    expect(ru('settings.description.visionBridgeTimeoutMs')).toContain(
      'визуального моста',
    );

    const offenders: string[] = [];
    for (const [key, entry] of Object.entries(RU)) {
      const rendered =
        typeof entry === 'function' ? entry({}) : String(entry ?? '');
      if (/таймаут/i.test(rendered) || /мост[а-яё]*\s+зрен/i.test(rendered)) {
        offenders.push(`${key}: ${rendered}`);
      }
    }
    expect(offenders).toEqual([]);
  });
});
