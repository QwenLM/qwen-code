import type { DaemonWorkspaceCapability } from '@qwen-code/sdk/daemon';
import type { ComposerSubmitMetadata } from '../hooks/composer-submission';
import { workspaceLabel } from './workspace';

/**
 * `/send [[--daemon <link>] --workspace <name|path|id>] [--session-id <id>] <message>`.
 *
 * Options come first; everything after them is the message, newlines
 * included. A value may be quoted ("…" or '…') when it holds spaces, and
 * `--option=value` works too. Without `--session-id` the message starts a new
 * session; without `--workspace` it goes to the current workspace.
 */
export type SendCommandParse =
  | {
      ok: true;
      daemon?: string;
      workspace?: string;
      sessionId?: string;
      message: string;
    }
  | {
      ok: false;
      error: 'missing-message' | 'missing-value' | 'duplicate-option';
      option?: string;
    };

export const SEND_COMMAND_OPTIONS = [
  '--workspace',
  '--session-id',
  '--daemon',
] as const;
type SendOption = (typeof SEND_COMMAND_OPTIONS)[number];

function optionAt(args: string, pos: number) {
  return SEND_COMMAND_OPTIONS.find(
    (name) =>
      args.startsWith(name, pos) &&
      (pos + name.length === args.length ||
        /[\s=]/.test(args[pos + name.length]!)),
  );
}

function readValue(
  text: string,
  start: number,
): { value: string; end: number } | undefined {
  const quote = text[start];
  if (quote === '"' || quote === "'") {
    const close = text.indexOf(quote, start + 1);
    if (close === -1) return undefined;
    return { value: text.slice(start + 1, close), end: close + 1 };
  }
  const match = /^\S+/.exec(text.slice(start));
  return match ? { value: match[0], end: start + match[0].length } : undefined;
}

function readSendOptions(args: string): {
  values: Partial<Record<SendOption, string>>;
  pos: number;
  error?: Extract<SendCommandParse, { ok: false }>;
} {
  const values: Partial<Record<SendOption, string>> = {};
  let pos = 0;
  for (;;) {
    while (pos < args.length && /\s/.test(args[pos]!)) pos += 1;
    const option = optionAt(args, pos);
    if (!option) break;
    if (values[option] !== undefined) {
      return {
        values,
        pos,
        error: { ok: false, error: 'duplicate-option', option },
      };
    }
    pos += option.length;
    if (args[pos] === '=') {
      pos += 1;
    } else {
      while (pos < args.length && /[^\S\n]/.test(args[pos]!)) pos += 1;
    }
    const read = readValue(args, pos);
    const nextOption = optionAt(args, pos);
    const localWorkspace =
      option === '--workspace' &&
      !values['--daemon'] &&
      nextOption !== '--daemon';
    if (!read || !read.value.trim() || (nextOption && !localWorkspace)) {
      return {
        values,
        pos,
        error: { ok: false, error: 'missing-value', option },
      };
    }
    values[option] = read.value.trim();
    pos = read.end;
  }
  return { values, pos };
}

function hasManagedWorkspaceToken(args: string): boolean {
  let pos = 0;
  for (;;) {
    while (pos < args.length && /\s/.test(args[pos]!)) pos += 1;
    if (pos >= args.length) return false;
    const option = optionAt(args, pos);
    if (!option) return false;
    pos += option.length;
    if (args[pos] === '=') {
      pos += 1;
    } else {
      while (pos < args.length && /[^\S\n]/.test(args[pos]!)) pos += 1;
    }
    if (
      option === '--workspace' &&
      /^['"]?\s*managed:/i.test(args.slice(pos))
    ) {
      return true;
    }
    if (optionAt(args, pos)) continue;
    const afterWhitespace =
      pos + (args.slice(pos).match(/^\s*/)?.[0].length ?? 0);
    if (afterWhitespace > pos && optionAt(args, afterWhitespace)) {
      pos = afterWhitespace;
      continue;
    }
    const read = readValue(args, pos);
    if (!read) {
      return args[pos] === '"' || args[pos] === "'"
        ? /managed:/i.test(args.slice(pos))
        : false;
    }
    pos = read.end;
  }
}

export function isManagedSend(args: string): boolean {
  return hasManagedWorkspaceToken(args);
}

export function isReservedSendOptions(args: string): boolean {
  return readSendOptions(args).error !== undefined || isManagedSend(args);
}

export function shouldRefuseManagedDraft(
  text: string,
  metadata: ComposerSubmitMetadata | undefined,
  hiddenCommands: ReadonlySet<string>,
): boolean {
  const draft = (metadata?.draftText ?? text).trim();
  return (
    /^\/send(?:\s|$)/i.test(draft) &&
    isReservedSendOptions(draft.slice('/send'.length)) &&
    (draft !== text.trim() ||
      text !== text.trimStart() ||
      metadata?.codexTags !== undefined ||
      hiddenCommands.has('send'))
  );
}

/** Linked and Managed sends have no local workspace to complete. */
export function getSendWorkspace(
  args: string,
  mode: 'submit' | 'complete' = 'submit',
): string | undefined | null {
  const { values, error, pos } = readSendOptions(args);
  const pendingSessionId =
    mode === 'complete' &&
    error?.error === 'missing-value' &&
    error.option === '--session-id' &&
    pos === args.length;
  if (values['--daemon'] || (error && !pendingSessionId) || isManagedSend(args))
    return null;
  return values['--workspace'];
}

export function parseSendCommand(args: string): SendCommandParse {
  const { values, pos, error } = readSendOptions(args);
  if (error) return error;
  if (values['--daemon'] && !values['--workspace']) {
    return { ok: false, error: 'missing-value', option: '--workspace' };
  }
  const message = args.slice(pos).trim();
  if (!message) return { ok: false, error: 'missing-message' };
  return {
    ok: true,
    ...(values['--daemon'] ? { daemon: values['--daemon'] } : {}),
    ...(values['--workspace'] ? { workspace: values['--workspace'] } : {}),
    ...(values['--session-id'] ? { sessionId: values['--session-id'] } : {}),
    message,
  };
}

export type SendCommand = Extract<SendCommandParse, { ok: true }>;

/**
 * Map a `--workspace` value to a registered workspace: its path or id, or
 * its name when only one workspace has that name. Anything else goes to the
 * daemon as typed, which refuses what it does not know.
 */
export function resolveSendWorkspace(
  workspaces: readonly DaemonWorkspaceCapability[],
  value: string,
): string {
  if (/^managed:/i.test(value.trim())) return value;
  const exact = workspaces.find(
    (workspace) => workspace.cwd === value || workspace.id === value,
  );
  if (exact) return exact.cwd;
  const name = value.toLowerCase();
  const named = workspaces.filter(
    (workspace) => workspaceLabel(workspace).toLowerCase() === name,
  );
  return named.length === 1 ? named[0]!.cwd : value;
}
