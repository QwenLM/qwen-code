import type {
  DaemonSessionSummary,
  DaemonWorkspaceCapability,
} from '@qwen-code/sdk/daemon';
import type {
  SlashArgumentCompleter,
  SlashCommandCompletionResult,
} from './slashCompletion';
import {
  getSendWorkspace,
  resolveSendWorkspace,
  SEND_COMMAND_OPTIONS,
} from '../utils/sendCommand';
import {
  disambiguateWorkspaceLabels,
  workspaceLabel,
} from '../utils/workspace';

type SendOption = (typeof SEND_COMMAND_OPTIONS)[number];

export interface SendCompletionChoice {
  /** What goes into the command line. */
  value: string;
  label: string;
  detail?: string;
}

export interface SendCompletionSources {
  allowDaemon?: boolean;
  managed?: readonly SendCompletionChoice[];
  managedStatus?: string;
  pickManaged?(value: string): boolean;
  /** `--workspace` choices; `value` is what the command resolves to `cwd`. */
  workspaces: ReadonlyArray<SendCompletionChoice & { cwd: string }>;
  /** The workspace `/send` targets without `--workspace`. */
  currentWorkspaceCwd: string;
  resolveWorkspace(value: string): string;
  /** `--session-id` choices for a workspace, or `undefined` until loaded. */
  sessionsFor(
    workspaceCwd: string,
  ): readonly SendCompletionChoice[] | undefined;
  optionDetail(option: SendOption): string;
}

export function sendWorkspaceChoices(
  workspaces: readonly DaemonWorkspaceCapability[],
  lockedWorkspaceCwd?: string,
): SendCompletionSources['workspaces'] {
  const visible = lockedWorkspaceCwd
    ? workspaces.filter((entry) => entry.cwd === lockedWorkspaceCwd)
    : workspaces;
  return disambiguateWorkspaceLabels(
    visible.map((workspace) => {
      const label = workspaceLabel(workspace);
      return {
        cwd: workspace.cwd,
        label,
        detail: workspace.cwd,
        value:
          !/["']/.test(label) &&
          resolveSendWorkspace(workspaces, label) === workspace.cwd
            ? label
            : workspace.id,
      };
    }),
  );
}

export function resolveSendCompletionCwd(
  text: string,
  workspaces: readonly DaemonWorkspaceCapability[],
  callerCwd: string | null | undefined,
  lockedCwd?: string,
): string | undefined {
  if (!/^\/send\s/.test(text)) return undefined;
  const named = getSendWorkspace(text.slice('/send'.length), 'complete');
  if (named === null) return undefined;
  const cwd = named ? resolveSendWorkspace(workspaces, named) : callerCwd;
  if (!cwd || (lockedCwd && cwd !== lockedCwd)) return undefined;
  return cwd === callerCwd || workspaces.some((entry) => entry.cwd === cwd)
    ? cwd
    : undefined;
}

export function sendSessionChoices(
  sessions: readonly DaemonSessionSummary[] | undefined,
  callerSessionId: string | null | undefined,
): SendCompletionChoice[] | undefined {
  return sessions
    ?.filter((session) => session.sessionId !== callerSessionId)
    .map(({ sessionId, displayName }) => ({
      value: sessionId,
      label: displayName?.trim() || sessionId.slice(0, 8),
      detail: sessionId.slice(0, 8),
    }));
}

const TOKEN = /"[^"]*"?|'[^']*'?|\S+/g;

function unquote(token: string): string {
  const quote = token[0];
  if (quote !== '"' && quote !== "'") return token;
  return token.length > 1 && token.endsWith(quote)
    ? token.slice(1, -1)
    : token.slice(1);
}

function quoteIfNeeded(value: string): string {
  return /^--|\s/.test(value) ? `"${value}"` : value;
}

/**
 * Completes `/send` options and their values: option names, registered
 * workspaces, and the sessions of the chosen workspace. Once the message
 * starts, it offers nothing. Each item replaces the line up to the cursor.
 */
export function createSendArgumentCompleter(
  sources: SendCompletionSources,
): SlashArgumentCompleter {
  return (line) => {
    const head = /^\/send(\s+)/.exec(line);
    if (!head) return /^\/send$/.test(line) ? null : undefined;
    const args = line.slice(head[0].length);
    const tokens = Array.from(args.matchAll(TOKEN), (match) => ({
      text: match[0],
      start: head[0].length + match.index,
    }));
    const current = /\s$/.test(line) ? undefined : tokens.pop();
    const typedFrom = current?.start ?? line.length;
    const typed = current?.text ?? '';
    // Every token before the one being typed is an option and its value.
    const used = new Map<SendOption, string>();
    let pending: SendOption | undefined;
    for (const token of tokens) {
      if (pending) {
        used.set(pending, unquote(token.text));
        pending = undefined;
        continue;
      }
      const option = SEND_COMMAND_OPTIONS.find((name) => name === token.text);
      if (!option) return null;
      pending = option;
    }

    const managedTyped =
      /^managed:/i.test(unquote(typed).trim()) ||
      /^managed:/i.test(used.get('--workspace') ?? '');
    if (managedTyped && pending !== '--workspace') {
      return null;
    }

    let choices: readonly SendCompletionChoice[] | undefined;
    if (pending && (pending === '--daemon' || used.has('--daemon')))
      return null;
    const offerManaged = pending === '--workspace' && used.size === 0;
    if (pending === '--workspace') {
      choices = managedTyped
        ? (sources.managed ?? [])
        : offerManaged && sources.managed
          ? [...sources.workspaces, ...sources.managed]
          : sources.workspaces;
    } else if (pending === '--session-id') {
      const named = used.get('--workspace');
      const cwd =
        named === undefined
          ? sources.currentWorkspaceCwd
          : sources.resolveWorkspace(named);
      choices = sources.sessionsFor(cwd);
    } else {
      if (typed && !typed.startsWith('-')) return null;
      choices = SEND_COMMAND_OPTIONS.filter(
        (option) =>
          !used.has(option) && (option !== '--daemon' || sources.allowDaemon),
      ).map((option) => ({
        value: option,
        label: option,
        detail: sources.optionDetail(option),
      }));
    }
    if (!choices) return null;

    const query = unquote(typed).toLowerCase();
    const matching = choices.filter(
      (choice) =>
        !query ||
        choice.label.toLowerCase().includes(query) ||
        choice.value.toLowerCase().includes(query),
    );
    const prefix = line.slice(0, typedFrom);
    const items: SlashCommandCompletionResult['items'] = matching.map(
      (choice) => ({
        id: `${pending ?? 'option'}:${choice.value}`,
        label: choice.label,
        ...(offerManaged && sources.managed?.includes(choice)
          ? { beforeApply: () => sources.pickManaged?.(choice.value) === true }
          : {}),
        ...(choice.detail ? { detail: choice.detail } : {}),
        apply: `${prefix}${pending ? quoteIfNeeded(choice.value) : choice.value} `,
      }),
    );
    if (offerManaged && !typed && sources.managedStatus)
      items.push({
        id: 'managed-status',
        label: sources.managedStatus,
        apply: line,
        disabled: true,
      });
    if (!items.length) return null;
    return {
      kind: 'subcommand',
      from: 0,
      to: line.length,
      query: typed,
      items,
    };
  };
}
