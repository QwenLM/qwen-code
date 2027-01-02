import type {
  Completion,
  CompletionContext,
  CompletionResult,
  CompletionSection,
} from '@codemirror/autocomplete';
import { Fzf } from 'fzf';
import type { CommandInfo } from '../adapters/types';
import { WEB_SHELL_LANGUAGES, languageLabel } from '../i18n';
import type { WebShellLanguage } from '../i18n';
import {
  compareCommandsByCategory,
  DEFAULT_COMMAND_CATEGORY_ORDER,
  getCategoryRank,
  getCommandDisplayCategory,
  type CommandDisplayCategory,
  type CommandDisplayCategoryOrder,
} from '../utils/commandDisplay';

export interface SkillInfo {
  name: string;
  description: string;
  argumentHint?: string;
  extensionName?: string;
}

export type SlashCommandCompletionKind = 'command' | 'subcommand';

export interface SlashCommandCompletionItem {
  id: string;
  label: string;
  apply: string;
  detail?: string;
  argumentHint?: string;
  category?: CommandDisplayCategory;
  section?: string;
  type?: 'command-info' | 'skill';
  autoSubmit?: boolean;
  beforeApply?: () => boolean;
  disabled?: boolean;
}

export interface SlashCommandCompletionResult {
  kind: SlashCommandCompletionKind;
  from: number;
  to: number;
  query: string;
  items: SlashCommandCompletionItem[];
}

type Translate = (key: string) => string;

/**
 * Completes one command's arguments from data the static trees cannot hold
 * (workspaces, sessions). Gets the line up to the cursor; returns `undefined`
 * when the line is not its command, `null` for no menu. `from`/`to` are
 * offsets within the line.
 */
export type SlashArgumentCompleter = (
  lineTextBeforeCursor: string,
) => SlashCommandCompletionResult | null | undefined;

const COMMAND_NAME_PATTERN = String.raw`([^\s/]+)`;

interface SubcommandNode {
  name: string;
  description: string;
  argumentHint?: string;
  children?: SubcommandNode[];
}

const LANGUAGE_OPTIONS: SubcommandNode[] = WEB_SHELL_LANGUAGES.map((l) => ({
  name: l,
  description: languageLabel(l),
}));

const SUBCOMMAND_TREE_ZH: Record<string, SubcommandNode[]> = {
  agents: [
    { name: 'manage', description: '管理现有 subagents' },
    { name: 'create', description: '创建新的 subagent' },
  ],
  theme: [
    { name: 'light', description: '切换到浅色主题' },
    { name: 'dark', description: '切换到深色主题' },
  ],
  export: [
    { name: 'md', description: '将会话导出为 Markdown 文件' },
    { name: 'html', description: '将会话导出为 HTML 文件' },
    { name: 'json', description: '将会话导出为 JSON 文件' },
    { name: 'jsonl', description: '将会话导出为 JSONL 文件（每行一条消息）' },
  ],
  language: [
    {
      name: 'ui',
      description: '设置 UI 语言',
      children: LANGUAGE_OPTIONS,
    },
    {
      name: 'output',
      description: '设置 LLM 输出语言',
      argumentHint: '<语言>',
    },
  ],
  extensions: [
    { name: 'manage', description: '管理扩展' },
    {
      name: 'install',
      description: '安装扩展',
      argumentHint: '<来源>',
    },
  ],
};

const SUBCOMMAND_TREE_ZH_TW: Record<string, SubcommandNode[]> = {
  agents: [
    { name: 'manage', description: '管理現有 subagents' },
    { name: 'create', description: '建立新的 subagent' },
  ],
  theme: [
    { name: 'light', description: '切換到淺色主題' },
    { name: 'dark', description: '切換到深色主題' },
  ],
  export: [
    { name: 'md', description: '將會話匯出為 Markdown 檔案' },
    { name: 'html', description: '將會話匯出為 HTML 檔案' },
    { name: 'json', description: '將會話匯出為 JSON 檔案' },
    { name: 'jsonl', description: '將會話匯出為 JSONL 檔案（每行一條訊息）' },
  ],
  language: [
    {
      name: 'ui',
      description: '設定 UI 語言',
      children: LANGUAGE_OPTIONS,
    },
    {
      name: 'output',
      description: '設定 LLM 輸出語言',
      argumentHint: '<語言>',
    },
  ],
  extensions: [
    { name: 'manage', description: '管理擴充' },
    {
      name: 'install',
      description: '安裝擴充',
      argumentHint: '<來源>',
    },
  ],
};

const SUBCOMMAND_TREE_EN: Record<string, SubcommandNode[]> = {
  agents: [
    { name: 'manage', description: 'Manage existing subagents' },
    { name: 'create', description: 'Create a new subagent' },
  ],
  theme: [
    { name: 'light', description: 'Switch to light theme' },
    { name: 'dark', description: 'Switch to dark theme' },
  ],
  export: [
    { name: 'md', description: 'Export as Markdown' },
    { name: 'html', description: 'Export as HTML' },
    { name: 'json', description: 'Export as JSON' },
    { name: 'jsonl', description: 'Export as JSONL' },
  ],
  language: [
    {
      name: 'ui',
      description: 'Set UI language',
      children: LANGUAGE_OPTIONS,
    },
    {
      name: 'output',
      description: 'Set LLM output language',
      argumentHint: '<language>',
    },
  ],
  extensions: [
    { name: 'manage', description: 'Manage installed extensions' },
    {
      name: 'install',
      description: 'Install an extension from a source',
      argumentHint: '<source>',
    },
  ],
};

const SUBCOMMAND_TREE_JA: Record<string, SubcommandNode[]> = {
  agents: [
    { name: 'manage', description: '既存のサブエージェントを管理' },
    { name: 'create', description: '新しいサブエージェントを作成' },
  ],
  theme: [
    { name: 'light', description: 'ライトテーマに切り替え' },
    { name: 'dark', description: 'ダークテーマに切り替え' },
  ],
  export: [
    { name: 'md', description: 'Markdown としてエクスポート' },
    { name: 'html', description: 'HTML としてエクスポート' },
    { name: 'json', description: 'JSON としてエクスポート' },
    { name: 'jsonl', description: 'JSONL としてエクスポート' },
  ],
  language: [
    {
      name: 'ui',
      description: 'UI 言語を設定',
      children: LANGUAGE_OPTIONS,
    },
    {
      name: 'output',
      description: 'LLM の出力言語を設定',
      argumentHint: '<言語>',
    },
  ],
  extensions: [
    { name: 'manage', description: 'インストール済みの拡張機能を管理' },
    {
      name: 'install',
      description: 'ソースから拡張機能をインストール',
      argumentHint: '<ソース>',
    },
  ],
};

const IMPLICIT_SUBCOMMAND_TREE_ZH: Record<string, SubcommandNode[]> = {
  context: [{ name: 'detail', description: '显示详细上下文信息' }],
  copy: [
    { name: 'code', description: '复制代码块' },
    { name: 'latex', description: '复制 LaTeX 公式' },
    { name: 'inline-latex', description: '复制行内 LaTeX 公式' },
  ],
  tools: [{ name: 'desc', description: '显示工具详细描述' }],
  stats: [
    { name: 'model', description: '显示各模型使用统计' },
    { name: 'tools', description: '显示工具使用统计' },
  ],
  mcp: [
    { name: 'desc', description: '显示 MCP server 和工具描述' },
    { name: 'nodesc', description: '隐藏 MCP server 和工具描述' },
    { name: 'schema', description: '显示工具参数 schema' },
  ],
  memory: [
    { name: 'show', description: '查看记忆文件' },
    { name: 'add', description: '新增记忆' },
    { name: 'refresh', description: '刷新记忆文件列表' },
  ],
};

const IMPLICIT_SUBCOMMAND_TREE_ZH_TW: Record<string, SubcommandNode[]> = {
  context: [{ name: 'detail', description: '顯示詳細上下文資訊' }],
  copy: [
    { name: 'code', description: '複製程式碼塊' },
    { name: 'latex', description: '複製 LaTeX 公式' },
    { name: 'inline-latex', description: '複製行內 LaTeX 公式' },
  ],
  tools: [{ name: 'desc', description: '顯示工具詳細描述' }],
  stats: [
    { name: 'model', description: '顯示各模型使用統計' },
    { name: 'tools', description: '顯示工具使用統計' },
  ],
  mcp: [
    { name: 'desc', description: '顯示 MCP server 和工具描述' },
    { name: 'nodesc', description: '隱藏 MCP server 和工具描述' },
    { name: 'schema', description: '顯示工具參數 schema' },
  ],
  memory: [
    { name: 'show', description: '檢視記憶檔案' },
    { name: 'add', description: '新增記憶' },
    { name: 'refresh', description: '重新整理記憶檔案列表' },
  ],
};

const IMPLICIT_SUBCOMMAND_TREE_EN: Record<string, SubcommandNode[]> = {
  context: [{ name: 'detail', description: 'Show detailed context info' }],
  copy: [
    { name: 'code', description: 'Copy code blocks' },
    { name: 'latex', description: 'Copy LaTeX formula' },
    { name: 'inline-latex', description: 'Copy inline LaTeX formula' },
  ],
  tools: [{ name: 'desc', description: 'Show tool descriptions' }],
  stats: [
    { name: 'model', description: 'Show per-model usage statistics' },
    { name: 'tools', description: 'Show tool usage statistics' },
  ],
  mcp: [
    { name: 'desc', description: 'Show MCP server and tool descriptions' },
    { name: 'nodesc', description: 'Hide MCP server and tool descriptions' },
    { name: 'schema', description: 'Show tool parameter schemas' },
  ],
  memory: [
    { name: 'show', description: 'Show memory files' },
    { name: 'add', description: 'Add memory' },
    { name: 'refresh', description: 'Refresh memory files' },
  ],
};

const IMPLICIT_SUBCOMMAND_TREE_JA: Record<string, SubcommandNode[]> = {
  context: [{ name: 'detail', description: '詳細なコンテキスト情報を表示' }],
  copy: [
    { name: 'code', description: 'コードブロックをコピー' },
    { name: 'latex', description: 'LaTeX 数式をコピー' },
    { name: 'inline-latex', description: 'インライン LaTeX 数式をコピー' },
  ],
  tools: [{ name: 'desc', description: 'ツールの説明を表示' }],
  stats: [
    { name: 'model', description: 'モデル別の使用統計を表示' },
    { name: 'tools', description: 'ツールの使用統計を表示' },
  ],
  mcp: [
    { name: 'desc', description: 'MCP サーバーとツールの説明を表示' },
    { name: 'nodesc', description: 'MCP サーバーとツールの説明を非表示' },
    { name: 'schema', description: 'ツールパラメータのスキーマを表示' },
  ],
  memory: [
    { name: 'show', description: 'メモリファイルを表示' },
    { name: 'add', description: 'メモリを追加' },
    { name: 'refresh', description: 'メモリファイルを更新' },
  ],
};

const SUBCOMMAND_TREE_AR: Record<string, SubcommandNode[]> = {
  agents: [
    { name: 'manage', description: 'إدارة الوكلاء الفرعيين الحاليين' },
    { name: 'create', description: 'إنشاء وكيل فرعي جديد' },
  ],
  theme: [
    { name: 'light', description: 'التبديل إلى السمة الفاتحة' },
    { name: 'dark', description: 'التبديل إلى السمة الداكنة' },
  ],
  export: [
    { name: 'md', description: 'التصدير بصيغة Markdown' },
    { name: 'html', description: 'التصدير بصيغة HTML' },
    { name: 'json', description: 'التصدير بصيغة JSON' },
    { name: 'jsonl', description: 'التصدير بصيغة JSONL' },
  ],
  language: [
    {
      name: 'ui',
      description: 'تعيين لغة الواجهة',
      children: LANGUAGE_OPTIONS,
    },
    {
      name: 'output',
      description: 'تعيين لغة مخرجات النموذج',
      argumentHint: '<اللغة>',
    },
  ],
  extensions: [
    { name: 'manage', description: 'إدارة الإضافات المثبتة' },
    {
      name: 'install',
      description: 'تثبيت إضافة من مصدر',
      argumentHint: '<المصدر>',
    },
  ],
};

const IMPLICIT_SUBCOMMAND_TREE_AR: Record<string, SubcommandNode[]> = {
  context: [{ name: 'detail', description: 'عرض تفاصيل السياق' }],
  copy: [
    { name: 'code', description: 'نسخ مقاطع الكود' },
    { name: 'latex', description: 'نسخ معادلة LaTeX' },
    { name: 'inline-latex', description: 'نسخ معادلة LaTeX المضمّنة' },
  ],
  tools: [{ name: 'desc', description: 'إظهار أوصاف الأدوات' }],
  stats: [
    { name: 'model', description: 'عرض إحصائيات الاستخدام لكل نموذج' },
    { name: 'tools', description: 'عرض إحصائيات استخدام الأدوات' },
  ],
  mcp: [
    { name: 'desc', description: 'إظهار أوصاف خوادم وأدوات MCP' },
    { name: 'nodesc', description: 'إخفاء أوصاف خوادم وأدوات MCP' },
    { name: 'schema', description: 'عرض مخططات معاملات الأدوات' },
  ],
  memory: [
    { name: 'show', description: 'عرض ملفات الذاكرة' },
    { name: 'add', description: 'إضافة إلى الذاكرة' },
    { name: 'refresh', description: 'تحديث ملفات الذاكرة' },
  ],
};

function getSubcommandTree(language: WebShellLanguage) {
  if (language === 'zh-TW') return SUBCOMMAND_TREE_ZH_TW;
  if (language === 'zh-CN') return SUBCOMMAND_TREE_ZH;
  if (language === 'ar') return SUBCOMMAND_TREE_AR;
  if (language === 'ja') return SUBCOMMAND_TREE_JA;
  return SUBCOMMAND_TREE_EN;
}

function getImplicitSubcommandTree(language: WebShellLanguage) {
  if (language === 'zh-TW') return IMPLICIT_SUBCOMMAND_TREE_ZH_TW;
  if (language === 'zh-CN') return IMPLICIT_SUBCOMMAND_TREE_ZH;
  if (language === 'ar') return IMPLICIT_SUBCOMMAND_TREE_AR;
  if (language === 'ja') return IMPLICIT_SUBCOMMAND_TREE_JA;
  return IMPLICIT_SUBCOMMAND_TREE_EN;
}

function resolveSubcommands(
  cmdName: string,
  parts: string[],
  dynamicSkills: SkillInfo[] | undefined,
  language: WebShellLanguage,
  commandSubcommands?: string[],
  commandArgumentHint?: string,
): SubcommandNode[] | null {
  if (cmdName === 'skills' && parts.length === 0) {
    if (!dynamicSkills || dynamicSkills.length === 0) return null;
    return dynamicSkills.map((s) => ({
      name: s.name,
      description: s.description,
      ...(s.argumentHint ? { argumentHint: s.argumentHint } : {}),
    }));
  }

  const tree = getSubcommandTree(language);
  let nodes = tree[cmdName];

  if (!nodes) {
    const implicitTree = getImplicitSubcommandTree(language);
    nodes = implicitTree[cmdName];
  }

  if (!nodes && parts.length === 0 && commandSubcommands?.length) {
    nodes = commandSubcommands.map((name) => {
      const argumentHint = getSubcommandArgumentHint(commandArgumentHint, name);
      return {
        name,
        description: '',
        ...(argumentHint ? { argumentHint } : {}),
      };
    });
  }

  if (!nodes) return null;

  for (const part of parts) {
    const match = nodes.find((n) => n.name === part);
    if (!match?.children) return null;
    nodes = match.children;
  }
  return nodes;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Preserve an argument-bearing suffix from a server command's hint. */
function getSubcommandArgumentHint(
  argumentHint: string | undefined,
  name: string,
): string | undefined {
  if (!argumentHint) return undefined;
  const match = argumentHint.match(
    new RegExp(`(?:^|\\||\\[)\\s*${escapeRegExp(name)}(?:\\s+([^|\\]]+))?`),
  );
  const suffix = match?.[1]?.trim();
  return suffix || undefined;
}

function comparePrefixFirst(a: string, b: string, query: string): number {
  const aLower = a.toLowerCase();
  const bLower = b.toLowerCase();
  const aStarts = aLower.startsWith(query);
  const bStarts = bLower.startsWith(query);
  if (aStarts !== bStarts) return aStarts ? -1 : 1;
  return a.localeCompare(b);
}

function compareSlashCommands(
  a: CommandInfo,
  b: CommandInfo,
  query: string,
  categoryOrder: CommandDisplayCategoryOrder,
): number {
  const priority = (a.completionPriority ?? 0) - (b.completionPriority ?? 0);
  if (priority !== 0) return priority;
  const order = compareCommandsByCategory(a, b, categoryOrder);
  if (order !== 0) return order;
  if (query) return comparePrefixFirst(a.name, b.name, query);
  // Skills are the one category re-sourced while the menu is open: they arrive
  // first from the session catalog and then from the workspace snapshot, which
  // sorts by name. Ranking them by the source array's order instead would move
  // the rows under a pointer already aimed at one of them. Other categories
  // keep their curated order.
  return getCommandDisplayCategory(a) === 'skill'
    ? a.name.localeCompare(b.name)
    : 0;
}

function hasSubcommandPicker(
  command: CommandInfo,
  language: WebShellLanguage,
): boolean {
  const tree = getSubcommandTree(language);
  return (
    command.name === 'skills' ||
    Boolean(command.subcommands?.length) ||
    Boolean(tree[command.name])
  );
}

const COMMAND_SECTION_KEYS: Record<CommandDisplayCategory, string> = {
  custom: 'slash.category.custom',
  skill: 'slash.category.skill',
  system: 'slash.category.system',
};
const COMPLETION_ITEM_LIMIT = 50;

function renderCommandSectionHeader(section: CompletionSection): HTMLElement {
  const header = document.createElement('completion-section');
  header.className = 'cm-command-section-header';
  header.setAttribute('aria-label', section.name);
  return header;
}

function getCommandSection(
  command: CommandInfo,
  translate: Translate,
  categoryOrder: CommandDisplayCategoryOrder,
): CompletionSection {
  const category = getCommandDisplayCategory(command);
  return {
    name: translate(COMMAND_SECTION_KEYS[category]),
    rank: getCategoryRank(category, categoryOrder),
    header: renderCommandSectionHeader,
  };
}

export function getMissingSlashPrefixCompletion(
  text: string,
  commands: CommandInfo[],
): string | null {
  if (!text || text.includes(' ') || /^[/@!?]/.test(text)) return null;

  const lp = text.toLowerCase();
  const match = commands.find((c) => c.name.toLowerCase().startsWith(lp));
  if (!match) return null;

  return `/${match.name} `;
}

export function getImplicitTabCompletion(
  text: string,
  commands: CommandInfo[],
  language: WebShellLanguage,
): string | null {
  const match = text.match(new RegExp(`^/${COMMAND_NAME_PATTERN}\\s+$`));
  if (!match) return null;

  const cmdName = match[1];
  const cmd = commands.find((c) => c.name === cmdName);
  if (cmd?.source === 'skill') return null;
  const tree = getSubcommandTree(language);
  if (cmd?.subcommands?.length || tree[cmdName] || cmdName === 'skills') {
    return null;
  }

  const implicitTree = getImplicitSubcommandTree(language);
  const nodes = implicitTree[cmdName];
  if (!nodes || nodes.length === 0) return null;

  return `/${cmdName} ${nodes[0].name} `;
}

export function getSlashCommandArgumentHint(
  text: string,
  commands: CommandInfo[],
  language: WebShellLanguage,
  skillNames?: ReadonlySet<string>,
): string | null {
  const match = text.match(
    new RegExp(`^/${COMMAND_NAME_PATTERN}(?:\\s+(.*?))?\\s*$`),
  );
  if (!match) return null;

  const cmdName = match[1];
  const cmd = commands.find((c) => c.name === cmdName);
  if (!cmd) return null;

  const subcommandPath = match[2]?.trim();
  // Session skill membership is authoritative: extension skills arrive with
  // the shared 'plugin-command' label (and synthesized entries with no
  // source at all), so only availableSkills tells them apart from ordinary
  // plugin commands.
  const isSkillBacked =
    skillNames?.has(cmdName.toLowerCase()) === true ||
    (cmd.source !== undefined && SKILL_BACKED_SOURCES.has(cmd.source));
  if (isSkillBacked) {
    const hint = cmd.argumentHint?.trim();
    if (!hint) return null;
    return subcommandPath
      ? getRemainingSkillArgumentHint(hint, subcommandPath)
      : hint;
  }
  if (subcommandPath) {
    const parts = subcommandPath.split(/\s+/);
    if (cmdName === 'skills' && parts.length === 1) {
      return (
        commands.find((command) => command.name === parts[0])?.argumentHint ??
        null
      );
    }

    let nodes = resolveSubcommands(
      cmdName,
      [],
      [],
      language,
      cmd.subcommands,
      cmd.argumentHint,
    );
    let selected: SubcommandNode | undefined;
    for (const part of parts) {
      selected = nodes?.find((node) => node.name === part);
      if (!selected) return null;
      nodes = selected.children ?? null;
    }
    return selected?.argumentHint?.trim() || null;
  }

  const argumentHint = cmd.argumentHint?.trim();
  if (argumentHint) return argumentHint;

  const tree = getSubcommandTree(language);
  if (cmd.subcommands?.length || tree[cmdName] || cmdName === 'skills') {
    return null;
  }

  const implicitTree = getImplicitSubcommandTree(language);
  const nodes = implicitTree[cmdName];
  if (!nodes || nodes.length === 0) return null;

  return `[${nodes.map((node) => node.name).join('|')}]`;
}

type SkillHintToken =
  | { kind: 'placeholder'; text: string; freeText: boolean }
  | { kind: 'flag'; text: string; flags: string[]; valueHint: string | null }
  | { kind: 'literal'; text: string; alternatives: string[] };

// Source labels whose commands always take the free-form argument hint
// path: 'skill-dir-command' (project/user skills and custom markdown
// commands alike), 'bundled-skill', and the 'skill' label synthesized by
// the pre-session workspace bootstrap. Extension skills share
// 'plugin-command' with ordinary plugin commands and are recognized via
// skillNames instead.
const SKILL_BACKED_SOURCES = new Set([
  'skill',
  'skill-dir-command',
  'bundled-skill',
]);

function splitHintParts(
  text: string,
  isSeparator: (ch: string) => boolean,
): string[] {
  const parts: string[] = [];
  let depth = 0;
  let current = '';
  for (const ch of text) {
    if (ch === '<' || ch === '[') depth++;
    else if (ch === '>' || ch === ']') depth = Math.max(0, depth - 1);
    if (depth === 0 && isSeparator(ch)) {
      if (current) parts.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  if (current) parts.push(current);
  return parts;
}

function parseSkillHintToken(text: string): SkillHintToken {
  if (text.startsWith('<') && text.endsWith('>')) {
    return {
      kind: 'placeholder',
      text,
      freeText: /\s/.test(text.slice(1, -1)),
    };
  }
  if (text.startsWith('[') && text.endsWith(']')) {
    const inner = text.slice(1, -1).trim();
    if (inner.startsWith('--')) {
      const spaceIdx = inner.search(/\s/);
      const flagPart = spaceIdx === -1 ? inner : inner.slice(0, spaceIdx);
      return {
        kind: 'flag',
        text,
        flags: flagPart.split('|'),
        valueHint: spaceIdx === -1 ? null : inner.slice(spaceIdx).trim(),
      };
    }
    return { kind: 'placeholder', text, freeText: /\s/.test(inner) };
  }
  return { kind: 'literal', text, alternatives: text.split('|') };
}

function matchSkillHintBranch(
  tokens: SkillHintToken[],
  typed: string[],
): { remaining: string[]; literals: number } | null {
  const consumed = new Array<boolean>(tokens.length).fill(false);
  const pendingValue = new Array<boolean>(tokens.length).fill(false);
  let literals = 0;
  let ti = 0;
  while (ti < typed.length) {
    const word = typed[ti];
    if (word.startsWith('--')) {
      const idx = tokens.findIndex(
        (t, i) => !consumed[i] && t.kind === 'flag' && t.flags.includes(word),
      );
      if (idx !== -1) {
        consumed[idx] = true;
        literals++;
        ti++;
        const token = tokens[idx];
        if (token.kind === 'flag' && token.valueHint) {
          if (ti < typed.length && !typed[ti].startsWith('--')) ti++;
          else pendingValue[idx] = true;
        }
        continue;
      }
      const prefixIdx = tokens.findIndex(
        (t, i) =>
          !consumed[i] &&
          t.kind === 'flag' &&
          t.flags.some((flag) => flag.startsWith(word)),
      );
      // Only a trailing prefix is still being typed; a prefix followed by
      // more words is a completed, unmatchable argument.
      if (prefixIdx !== -1 && ti === typed.length - 1) break;
      return null;
    }
    const idx = tokens.findIndex((t, i) => !consumed[i] && t.kind !== 'flag');
    if (idx === -1) return null;
    const token = tokens[idx];
    if (token.kind === 'literal') {
      if (!token.alternatives.includes(word)) return null;
      literals++;
    }
    consumed[idx] = true;
    ti++;
    if (token.kind === 'placeholder' && token.freeText) {
      // Free text absorbs prose, but a flag typed after it goes back through
      // the normal flag path instead of being advertised as still missing.
      while (ti < typed.length && !typed[ti].startsWith('--')) ti++;
    }
  }
  // The value a just-typed flag still needs comes first: it is what the
  // matcher consumes next, regardless of its position in the template.
  const pending: string[] = [];
  const rest: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (pendingValue[i] && token.kind === 'flag' && token.valueHint) {
      pending.push(token.valueHint);
    } else if (!consumed[i]) {
      rest.push(token.text);
    }
  }
  return { remaining: [...pending, ...rest], literals };
}

function getRemainingSkillArgumentHint(
  argumentHint: string,
  argsText: string,
): string | null {
  const typed = argsText.split(/\s+/).filter(Boolean);
  // Hints may describe alternative modes separated by top-level '|' (e.g.
  // autofix-pr's "... | status [<pr>] | stop [<pr>]"). Prefer the branch with
  // the most literal matches so a mode word like "status" is not swallowed by
  // an earlier branch's optional placeholder.
  let best: { remaining: string[]; literals: number } | null = null;
  for (const branch of splitHintParts(argumentHint, (ch) => ch === '|')) {
    const tokens = splitHintParts(branch.trim(), (ch) => /\s/.test(ch))
      .map(parseSkillHintToken)
      // Empty groups — including whitespace-only ones like '[ ]' — are
      // malformed metadata and must not survive as renderable leftovers.
      .filter(
        (token) =>
          !(
            token.kind === 'placeholder' &&
            token.text.slice(1, -1).trim() === ''
          ),
      );
    const result = matchSkillHintBranch(tokens, typed);
    if (result && (!best || result.literals > best.literals)) best = result;
  }
  if (!best || !best.remaining.length) return null;
  return best.remaining.join(' ');
}

function getLineBounds(text: string, cursor: number) {
  const safeCursor = Math.max(0, Math.min(cursor, text.length));
  const lineStart = text.lastIndexOf('\n', Math.max(0, safeCursor - 1)) + 1;
  const nextNewline = text.indexOf('\n', safeCursor);
  const lineEnd = nextNewline === -1 ? text.length : nextNewline;
  return {
    lineStart,
    lineEnd,
    lineText: text.slice(lineStart, lineEnd),
    textBefore: text.slice(lineStart, safeCursor),
    cursor: safeCursor,
  };
}

// The visible slash menu (React SlashCommandPanel) drives its top-level command
// list through getSlashCommandCompletionResult. For a non-empty query we rank
// with fzf — the same fuzzy engine the TUI uses — so abbreviated input like
// "mdl" surfaces "model" and "arf" surfaces "agent-reproduce-feature". Building
// the index is keyed on the commands array identity, so it happens once per
// command set rather than on every keystroke. (slashCompletionSource, the
// CodeMirror source below, is not wired into the live editor and still does
// substring filtering.)
const commandFzfCache = new WeakMap<
  readonly CommandInfo[],
  { fzf: Fzf<readonly string[]>; byName: Map<string, CommandInfo> }
>();

function getCommandFzf(commands: CommandInfo[]) {
  let entry = commandFzfCache.get(commands);
  if (!entry) {
    const names: string[] = [];
    const byName = new Map<string, CommandInfo>();
    for (const command of commands) {
      if (byName.has(command.name)) continue;
      names.push(command.name);
      byName.set(command.name, command);
    }
    entry = {
      fzf: new Fzf(names, { fuzzy: 'v2', casing: 'case-insensitive' }),
      byName,
    };
    commandFzfCache.set(commands, entry);
  }
  return entry;
}

function fuzzyRankCommands(
  commands: CommandInfo[],
  query: string,
): CommandInfo[] {
  try {
    const { fzf, byName } = getCommandFzf(commands);
    // fzf leaves equal scores in index order, i.e. the source array's order —
    // the one thing that differs between the session catalog and the workspace
    // snapshot that replaces it while the menu is open. Make the tie-break a
    // consistent weak ordering: equal-score Skills sort by name, equal-score
    // non-Skills keep their curated order (which decides what row 0 pre-selects
    // and therefore what Enter runs), and a tied Skill never jumps ahead of a
    // non-Skill.
    const isSkill = (name: string) => {
      const command = byName.get(name);
      return command ? getCommandDisplayCategory(command) === 'skill' : false;
    };
    const matches: CommandInfo[] = [];
    for (const result of [...fzf.find(query)].sort((a, b) => {
      const score = b.score - a.score;
      if (score !== 0) return score;
      const aSkill = isSkill(a.item);
      const bSkill = isSkill(b.item);
      if (aSkill !== bSkill) return aSkill ? 1 : -1;
      return aSkill ? a.item.localeCompare(b.item) : 0;
    })) {
      const command = byName.get(result.item);
      if (command) matches.push(command);
    }
    return matches;
  } catch (error) {
    console.warn(
      '[web-shell] slash fuzzy search failed, falling back to substring match:',
      error,
    );
    const lp = query.toLowerCase();
    return commands.filter((command) =>
      command.name.toLowerCase().includes(lp),
    );
  }
}

export function getSlashCommandCompletionResult(
  text: string,
  cursor: number,
  commands: CommandInfo[],
  skills: SkillInfo[] = [],
  language: WebShellLanguage = 'en',
  translate: Translate = (key) => key,
  categoryOrder: CommandDisplayCategoryOrder = DEFAULT_COMMAND_CATEGORY_ORDER,
  includeEmpty = false,
  argumentCompleter?: SlashArgumentCompleter,
): SlashCommandCompletionResult | null {
  const {
    lineStart,
    lineEnd,
    lineText,
    textBefore,
    cursor: safeCursor,
  } = getLineBounds(text, cursor);

  const custom = argumentCompleter?.(textBefore);
  if (custom !== undefined) {
    return custom
      ? {
          ...custom,
          from: lineStart + custom.from,
          to: lineStart + custom.to,
        }
      : null;
  }

  const subMatch = textBefore.match(
    new RegExp(`^/${COMMAND_NAME_PATTERN}\\s+(.*)$`),
  );
  if (subMatch) {
    const [, cmdName, rest] = subMatch;
    const cmd = commands.find((c) => c.name === cmdName);
    if (cmd?.source === 'skill') return null;
    const tree = getSubcommandTree(language);
    const implicitTree = getImplicitSubcommandTree(language);
    const hasTree = !!tree[cmdName] || cmdName === 'skills';
    const hasImplicitTree = !!implicitTree[cmdName];
    if (!cmd?.subcommands?.length && !hasTree && !hasImplicitTree) {
      return null;
    }

    const tokens = rest.split(/\s+/);
    const currentTyping = tokens.pop() || '';
    const completedParts = tokens;

    if (
      !cmd?.subcommands?.length &&
      !hasTree &&
      hasImplicitTree &&
      !currentTyping
    ) {
      return null;
    }

    const isSkillList = cmdName === 'skills' && completedParts.length === 0;
    const nodes = resolveSubcommands(
      cmdName,
      completedParts,
      skills,
      language,
      cmd?.subcommands,
      cmd?.argumentHint,
    );
    if (!nodes && !(includeEmpty && isSkillList)) return null;

    const lp = currentTyping.toLowerCase();
    const prefix = `/${cmdName} ${
      completedParts.length > 0 ? completedParts.join(' ') + ' ' : ''
    }`;
    const filteredNodes = (nodes ?? [])
      .filter((n) => !currentTyping || n.name.toLowerCase().includes(lp))
      .sort((a, b) =>
        currentTyping ? comparePrefixFirst(a.name, b.name, lp) : 0,
      );
    const items = filteredNodes
      .slice(0, COMPLETION_ITEM_LIMIT)
      .map((node): SlashCommandCompletionItem => {
        const command = `${prefix}${node.name}`;
        return {
          id: command,
          label: node.name,
          detail: node.description || undefined,
          ...(node.argumentHint ? { argumentHint: node.argumentHint } : {}),
          apply: `${command} `,
          ...(isSkillList ? { type: 'skill' as const } : {}),
          ...(!node.children?.length && !node.argumentHint
            ? { autoSubmit: true }
            : {}),
        };
      });

    if (items.length === 0 && !(includeEmpty && isSkillList)) return null;
    return {
      kind: 'subcommand',
      from: lineStart,
      to: safeCursor,
      query: currentTyping,
      items,
    };
  }

  const match = lineText.match(/^\/([^\s/]*)$/);
  if (!match) return null;

  const prefix = match[1];
  // Empty query: browse the full list grouped and ordered by category.
  // Fzf can tie an exact name with a word inside another command (e.g.
  // auth and workflow-authoring). Promote the exact name before truncation.
  const isBrowsing = prefix.length === 0;
  const filteredCommands = isBrowsing
    ? [...commands].sort((a, b) =>
        compareSlashCommands(a, b, '', categoryOrder),
      )
    : fuzzyRankCommands(commands, prefix);
  if (!isBrowsing) {
    const query = prefix.toLowerCase();
    const exact = filteredCommands.findIndex(
      (c) => c.name.toLowerCase() === query,
    );
    if (exact > 0) {
      filteredCommands.unshift(...filteredCommands.splice(exact, 1));
    }
  }

  const items = filteredCommands
    .slice(0, COMPLETION_ITEM_LIMIT)
    .map((command): SlashCommandCompletionItem => {
      const apply = `/${command.name} `;
      const category = getCommandDisplayCategory(command);
      const showCommandInfo = category === 'custom' || category === 'skill';
      return {
        id: command.name,
        label: command.completionLabel || `/${command.name}`,
        detail: command.description || undefined,
        ...(!command.autoSubmit && command.argumentHint
          ? { argumentHint: command.argumentHint }
          : {}),
        apply,
        category,
        // Section headers only make sense while browsing the category-ordered
        // list; a relevance-ranked result set interleaves categories, so headers
        // would appear before nearly every row. Drop them during search.
        ...(isBrowsing
          ? {
              section:
                command.completionSection ||
                translate(COMMAND_SECTION_KEYS[category]),
            }
          : {}),
        ...(showCommandInfo && command.description
          ? { type: 'command-info' as const }
          : {}),
        ...(command.autoSubmit && !hasSubcommandPicker(command, language)
          ? { autoSubmit: true }
          : {}),
      };
    });

  if (items.length === 0 && !includeEmpty) return null;
  return {
    kind: 'command',
    from: lineStart,
    to: lineEnd,
    query: prefix,
    items,
  };
}

export function slashCompletionSource(
  getCommands: () => CommandInfo[],
  getSkills: () => SkillInfo[] = () => [],
  getLanguage: () => WebShellLanguage = () => 'en',
  translate: Translate = (key) => key,
  getCategoryOrder: () => CommandDisplayCategoryOrder | undefined = () =>
    DEFAULT_COMMAND_CATEGORY_ORDER,
) {
  return (context: CompletionContext): CompletionResult | null => {
    const line = context.state.doc.lineAt(context.pos);
    const textBefore = line.text.slice(0, context.pos - line.from);

    // Sub-command completion: "/command arg1 arg2..."
    const subMatch = textBefore.match(
      new RegExp(`^/${COMMAND_NAME_PATTERN}\\s+(.*)$`),
    );
    if (subMatch) {
      const [, cmdName, rest] = subMatch;
      const commands = getCommands();
      const cmd = commands.find((c) => c.name === cmdName);
      if (cmd?.source === 'skill') return null;
      const language = getLanguage();
      const tree = getSubcommandTree(language);
      const implicitTree = getImplicitSubcommandTree(language);
      const hasTree = !!tree[cmdName] || cmdName === 'skills';
      const hasImplicitTree = !!implicitTree[cmdName];
      if (!cmd?.subcommands?.length && !hasTree && !hasImplicitTree)
        return null;

      // Split rest into completed parts and current typing
      const tokens = rest.split(/\s+/);
      const currentTyping = tokens.pop() || '';
      const completedParts = tokens;

      // Implicit sub-commands: only show when user starts typing (not on space alone)
      if (
        !cmd?.subcommands?.length &&
        !hasTree &&
        hasImplicitTree &&
        !currentTyping
      ) {
        return null;
      }

      const nodes = resolveSubcommands(
        cmdName,
        completedParts,
        getSkills(),
        language,
        cmd?.subcommands,
        cmd?.argumentHint,
      );
      if (!nodes) return null;

      const lp = currentTyping.toLowerCase();
      const prefix = `/${cmdName} ${completedParts.length > 0 ? completedParts.join(' ') + ' ' : ''}`;
      const filteredNodes = nodes
        .filter((n) => !currentTyping || n.name.toLowerCase().includes(lp))
        .sort((a, b) =>
          currentTyping ? comparePrefixFirst(a.name, b.name, lp) : 0,
        );
      const isSkillList = cmdName === 'skills' && completedParts.length === 0;
      const maxNameLength = isSkillList
        ? Math.max(...filteredNodes.map((n) => n.name.length), 0)
        : 0;
      const options = filteredNodes.map((n): Completion => {
        const command = `${prefix}${n.name}`;
        const padLength = Math.max(maxNameLength - n.name.length, 0);
        return {
          label: n.name,
          ...(isSkillList
            ? {
                displayLabel: `${n.name}${'\u00a0'.repeat(padLength)}`,
                type: 'skill',
              }
            : {}),
          detail: n.description || undefined,
          ...(n.argumentHint ? { argumentHint: n.argumentHint } : {}),
          apply: `${command} `,
          ...(n.children?.length || n.argumentHint ? {} : { autoSubmit: true }),
        };
      });

      if (options.length === 0) return null;

      return {
        from: line.from,
        options,
        filter: false,
      };
    }

    // Top-level command completion: "/" or "/ex".
    // Use the whole line so moving the cursor before or inside the command
    // still offers the same completions and replaces the full command token.
    const match = line.text.match(/^\/([^\s/]*)$/);
    if (!match) return null;

    const prefix = match[1];
    const commands = getCommands();
    const categoryOrder = getCategoryOrder() ?? DEFAULT_COMMAND_CATEGORY_ORDER;
    const lp = prefix.toLowerCase();
    const filteredCommands = commands
      .filter((c) => {
        if (!prefix) return true;
        return c.name.toLowerCase().includes(lp);
      })
      .sort((a, b) => compareSlashCommands(a, b, lp, categoryOrder));
    const options = filteredCommands.map((c): Completion => {
      const command = `/${c.name}`;
      const category = getCommandDisplayCategory(c);
      const showCommandInfo = category === 'custom' || category === 'skill';
      return {
        label: command,
        detail: c.description || undefined,
        ...(showCommandInfo && c.description ? { type: 'command-info' } : {}),
        apply: `${command} `,
        section: getCommandSection(c, translate, categoryOrder),
      };
    });

    if (options.length === 0) return null;

    return {
      from: line.from,
      to: line.to,
      options,
      filter: false,
    };
  };
}
