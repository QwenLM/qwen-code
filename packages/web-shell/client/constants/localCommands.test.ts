import { describe, expect, it } from 'vitest';
import type { CommandInfo } from '../adapters/types';
import { getTranslator } from '../i18n';
import {
  getLocalCommands,
  localizeBuiltinDescriptions,
  skillDescriptionKey,
} from './localCommands';

const zh = getTranslator('zh-CN');
const en = getTranslator('en');
const ar = getTranslator('ar');

describe('getLocalCommands', () => {
  it('offers goal entry and Swarm controls only in a supported workspace', () => {
    expect(
      getLocalCommands(en).some((command) => command.name === 'swarm'),
    ).toBe(false);
    expect(getLocalCommands(zh, { swarmAvailable: true })).toContainEqual(
      expect.objectContaining({
        name: 'swarm',
        source: 'builtin-command',
        argumentHint: expect.stringContaining('目标'),
        autoSubmit: false,
        subcommands: ['board', 'status', 'stop'],
      }),
    );
  });
  it('only offers /artifacts when the host supports the workspace library', () => {
    expect(getLocalCommands(zh).some((c) => c.name === 'artifacts')).toBe(
      false,
    );
    expect(getLocalCommands(zh, { artifactsAvailable: true })).toContainEqual({
      name: 'artifacts',
      description: zh('workspaceArtifactLibrary.description'),
      source: 'builtin-command',
    });
  });

  it('adds subscription account commands only when available', () => {
    expect(
      getLocalCommands(en).some((command) => command.name === 'upgrade'),
    ).toBe(false);
    expect(
      getLocalCommands(zh, { subscriptionAvailable: true }),
    ).toContainEqual({
      name: 'upgrade',
      description: '打开 Qwen 订阅套餐页面',
      source: 'builtin-command',
    });
    expect(
      getLocalCommands(en).some((command) => command.name === 'logout'),
    ).toBe(false);
    expect(
      getLocalCommands(zh, { subscriptionAvailable: true }),
    ).toContainEqual({
      name: 'logout',
      description: '断开此设备与你的 Qwen 账号的连接',
      source: 'builtin-command',
    });
  });
  it('translates fallback command descriptions to the active language', () => {
    const byName = new Map(getLocalCommands(zh).map((c) => [c.name, c]));
    expect(byName.get('status')?.description).toBe('查看版本信息');
    expect(byName.get('help')?.description).toBe('查看帮助和可用命令');
    expect(
      getLocalCommands(en).every((c) => c.source === 'builtin-command'),
    ).toBe(true);
    expect(byName.get('plan')?.subcommands).toEqual(['on', 'off', 'exit']);
    expect(byName.get('fork')?.argumentHint).toBe('<directive>');
    expect(byName.get('btw')?.argumentHint).toBe('<your question>');
    expect(
      getLocalCommands(en, { sideTaskAvailable: true }).find(
        (command) => command.name === 'btw',
      )?.argumentHint,
    ).toBe('[side] <your question>');
  });
});

describe('localizeBuiltinDescriptions (commands)', () => {
  it('re-localizes a built-in the daemon advertised in another language', () => {
    const commands: CommandInfo[] = [
      {
        name: 'bug',
        description: 'submit a bug report',
        source: 'builtin-command',
      },
    ];
    expect(localizeBuiltinDescriptions(commands, zh)[0].description).toBe(
      '提交错误报告',
    );
    expect(localizeBuiltinDescriptions(commands, en)[0].description).toBe(
      'Submit a bug report',
    );
  });

  it('re-localizes /pr so the slash menu matches the UI language', () => {
    const commands: CommandInfo[] = [
      {
        name: 'pr',
        description: 'Bind a GitHub pull request to this session',
        source: 'builtin-command',
      },
    ];
    expect(localizeBuiltinDescriptions(commands, zh)[0].description).toBe(
      '将 GitHub 拉取请求绑定到本会话',
    );
    expect(localizeBuiltinDescriptions(commands, ar)[0].description).toBe(
      'ربط طلب سحب GitHub بهذه الجلسة',
    );
    expect(localizeBuiltinDescriptions(commands, en)[0].description).toBe(
      'Bind a GitHub pull request to this session',
    );
  });

  it('localizes local commands and upgrade/logout descriptions in Arabic', () => {
    const byName = new Map(
      getLocalCommands(ar, { subscriptionAvailable: true }).map((c) => [
        c.name,
        c,
      ]),
    );
    expect(byName.get('status')?.description).toBe('عرض معلومات الإصدار');
    expect(byName.get('help')?.description).toBe('عرض المساعدة والأوامر');
    expect(byName.get('upgrade')?.description).toBe('افتح باقات اشتراك Qwen');
    expect(byName.get('logout')?.description).toBe(
      'افصل هذا الجهاز عن حساب Qwen الخاص بك',
    );
  });

  it('leaves a custom command that shadows a built-in name untouched', () => {
    const commands: CommandInfo[] = [
      { name: 'export', description: 'my project exporter', source: 'custom' },
    ];
    expect(localizeBuiltinDescriptions(commands, zh)[0].description).toBe(
      'my project exporter',
    );
  });

  it('translates a built-in name even when source is missing', () => {
    const commands: CommandInfo[] = [
      { name: 'export', description: 'Export conversation to a file' },
    ];
    expect(localizeBuiltinDescriptions(commands, zh)[0].description).toBe(
      '将当前会话历史导出到文件',
    );
  });

  it('does not touch built-ins that are not in the map', () => {
    const commands: CommandInfo[] = [
      {
        name: 'clear',
        description: 'Clear the screen',
        source: 'builtin-command',
      },
    ];
    expect(localizeBuiltinDescriptions(commands, zh)[0].description).toBe(
      'Clear the screen',
    );
  });

  it('does not localize skills (that happens in the skill-tagging step)', () => {
    const commands: CommandInfo[] = [
      {
        name: 'dataviz',
        description: 'Design guidance for charts…',
        source: 'bundled-skill',
      },
    ];
    expect(localizeBuiltinDescriptions(commands, zh)[0].description).toBe(
      'Design guidance for charts…',
    );
  });

  it('adds the localized /compress focus-instructions hint without adding one to /compress-fast', () => {
    const commands: CommandInfo[] = [
      {
        name: 'compress',
        description: 'Compresses the context by replacing it with a summary.',
        source: 'builtin-command',
        autoSubmit: true,
      },
      {
        name: 'compress-fast',
        description:
          'Fast context compression without AI. Strips old tool outputs and thinking parts.',
        source: 'builtin-command',
        autoSubmit: true,
      },
    ];
    const localizedZh = localizeBuiltinDescriptions(commands, zh);
    expect(localizedZh[0].argumentHint).toBe('[保留重点说明]');
    expect(localizedZh[0].autoSubmit).toBe(false);
    expect(localizedZh[1].argumentHint).toBeUndefined();
    expect(localizedZh[1].autoSubmit).toBe(true);
    const localizedEn = localizeBuiltinDescriptions(commands, en);
    expect(localizedEn[0].argumentHint).toBe('[focus instructions]');
    expect(localizedEn[0].autoSubmit).toBe(false);
    expect(localizedEn[1].argumentHint).toBeUndefined();
    expect(localizedEn[1].autoSubmit).toBe(true);
  });

  it('withholds the /compress hint on backend compressContext hosts', () => {
    const commands: CommandInfo[] = [
      {
        name: 'compress',
        description: 'Compresses the context by replacing it with a summary.',
        source: 'builtin-command',
        autoSubmit: true,
      },
      {
        name: 'compress-fast',
        description: 'Fast context compression without AI.',
        source: 'builtin-command',
        autoSubmit: true,
      },
    ];
    const localized = localizeBuiltinDescriptions(commands, en, {
      allowCompressInstructions: false,
    });
    expect(localized[0].description).toBe(
      'Compress the context into a summary',
    );
    expect(localized[0].argumentHint).toBeUndefined();
    expect(localized[0].autoSubmit).toBe(true);
    expect(localized[1].argumentHint).toBeUndefined();
  });

  it('leaves a custom command named compress untouched', () => {
    const commands: CommandInfo[] = [
      {
        name: 'compress',
        description: 'My custom compressor',
        source: 'custom',
      },
    ];
    const [out] = localizeBuiltinDescriptions(commands, zh);
    expect(out.description).toBe('My custom compressor');
    expect(out.argumentHint).toBeUndefined();
  });

  it('preserves the other command fields while replacing the description', () => {
    const commands: CommandInfo[] = [
      {
        name: 'lsp',
        description: 'Show LSP server status. Usage: /lsp [status]',
        source: 'builtin-command',
        argumentHint: '[status]',
      },
    ];
    const [out] = localizeBuiltinDescriptions(commands, zh);
    expect(out.description).toBe('显示 LSP 服务器状态');
    expect(out.argumentHint).toBe('[status]');
    expect(out.name).toBe('lsp');
  });
});

describe('skillDescriptionKey', () => {
  it('maps bundled and project skills to i18n keys', () => {
    expect(skillDescriptionKey('dataviz')).toBe('skilldesc.dataviz');
    expect(skillDescriptionKey('bugfix')).toBe('skilldesc.bugfix');
    expect(zh(skillDescriptionKey('dataviz')!)).toBe(
      '图表与数据可视化设计指南',
    );
    expect(zh(skillDescriptionKey('bugfix')!)).toBe(
      '按先复现流程修复 GitHub issue 中的 bug',
    );
    expect(skillDescriptionKey('goal-draft')).toBe('skilldesc.goalDraft');
    expect(en(skillDescriptionKey('goal-draft')!)).toBe(
      'Turn a fuzzy intention into a verifiable /goal objective',
    );
    expect(zh(skillDescriptionKey('goal-draft')!)).toBe(
      '将模糊意图改写为可验证的 /goal 目标',
    );
    expect(skillDescriptionKey('autofix-pr')).toBe('skilldesc.autofixPr');
    expect(skillDescriptionKey('autofix-ci')).toBe('skilldesc.autofixCi');
    expect(zh(skillDescriptionKey('autofix-pr')!)).toBe(
      '盯住一个 PR，修复其 CI、评审意见和冲突',
    );
  });

  it('returns undefined for an unknown (user) skill', () => {
    expect(skillDescriptionKey('my-personal-skill')).toBeUndefined();
  });
});

describe('settings message catalog', () => {
  it('does not retain translations for the removed dynamic command setting', () => {
    const removedKeys = [
      'settings.label.general.dynamicCommandTranslation',
      'settings.description.general.dynamicCommandTranslation',
    ];

    for (const key of removedKeys) {
      expect(zh(key)).toBe(key);
      expect(en(key)).toBe(key);
    }
  });
});
