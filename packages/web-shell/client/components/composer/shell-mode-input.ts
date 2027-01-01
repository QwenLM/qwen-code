export function isCommandPrefix(value: string): boolean {
  const text = value.trimStart();
  return startsWithShellBang(text) || text.startsWith('/');
}

export function isShellBang(value: string): boolean {
  return value === '!' || value === '！';
}

export function startsWithShellBang(value: string): boolean {
  return value.startsWith('!') || value.startsWith('！');
}

export function stripLeadingShellBang(value: string): string {
  return value.replace(/^[!！]+/, '');
}

export interface ShellMobileChange {
  text: string;
  enter: boolean;
}

export function resolveMobileShellChange({
  previousValue,
  nextValue,
  shellMode,
  shellModeEnabled,
  composing,
}: {
  previousValue: string;
  nextValue: string;
  shellMode: boolean;
  shellModeEnabled: boolean;
  composing: boolean;
}): ShellMobileChange | null {
  if (!shellModeEnabled || composing) return null;
  const normalized = nextValue.replace(/\r?\n$/, '');
  if (shellMode) {
    if (!startsWithShellBang(normalized)) return null;
    const stripped = stripLeadingShellBang(normalized);
    if (previousValue !== '' && stripped === '') return null;
    return {
      text:
        previousValue.endsWith('\n') && nextValue.endsWith('\n')
          ? stripLeadingShellBang(nextValue)
          : stripped,
      enter: false,
    };
  }
  if (previousValue !== '') return null;
  if (isShellBang(normalized)) return { text: '', enter: true };
  if (
    startsWithShellBang(normalized) &&
    normalized.length > 1 &&
    !/[\r\n]/.test(normalized)
  ) {
    return { text: stripLeadingShellBang(normalized), enter: true };
  }
  return null;
}

export interface ShellEditorInsertResult {
  handled: boolean;
  enter: boolean;
  collapseSelection?: boolean;
}

export function resolveEditorShellInsert({
  insert,
  doc,
  from,
  to,
  shellMode,
  shellModeEnabled,
  composing,
  completionActive,
}: {
  insert: string;
  doc: string;
  from: number;
  to: number;
  shellMode: boolean;
  shellModeEnabled: boolean;
  composing: boolean;
  completionActive: boolean;
}): ShellEditorInsertResult {
  if (!shellModeEnabled || composing || completionActive) {
    return { handled: false, enter: false };
  }
  if (!isShellBang(insert)) return { handled: false, enter: false };
  if (doc === '') return { handled: true, enter: !shellMode };
  if (shellMode && from === 0) {
    return to === 0
      ? { handled: true, enter: false }
      : { handled: true, enter: false, collapseSelection: true };
  }
  return { handled: false, enter: false };
}

export function resolveShellPaste({
  text,
  shellMode,
  shellModeEnabled,
  draft,
  selectionStart,
  selectionEnd = selectionStart,
}: {
  text: string;
  shellMode: boolean;
  shellModeEnabled: boolean;
  draft: string;
  selectionStart: number;
  selectionEnd?: number;
}): { text: string; enter: boolean } | null {
  if (!shellModeEnabled) return null;
  const normalized = text.replace(/\r?\n$/, '');
  if (!normalized) return null;
  if (shellMode) {
    if (!startsWithShellBang(normalized) || selectionStart !== 0) return null;
    const stripped = stripLeadingShellBang(normalized);
    const keepNewline =
      stripped !== '' && text !== normalized && selectionEnd < draft.length;
    return {
      text: keepNewline ? `${stripped}\n` : stripped,
      enter: false,
    };
  }
  if (/[\r\n]/.test(normalized)) return null;
  if (draft !== '' || !startsWithShellBang(normalized)) {
    return null;
  }
  return { text: stripLeadingShellBang(normalized), enter: true };
}

export function resetShellModeForIdentity(
  previous: {
    sessionId?: string;
    workspaceCwd?: string;
    storageKey: string | undefined;
  },
  next: {
    sessionId?: string;
    workspaceCwd?: string;
    assignment?: {
      assignedSessionId?: string;
      storageKey: string | undefined;
    };
  },
): boolean {
  const sessionChanged = previous.sessionId !== next.sessionId;
  const workspaceChanged = previous.workspaceCwd !== next.workspaceCwd;
  const workspaceScopeEstablished =
    previous.workspaceCwd === undefined && next.workspaceCwd !== undefined;
  const sessionMaterialized =
    previous.sessionId === undefined &&
    next.sessionId !== undefined &&
    next.sessionId === next.assignment?.assignedSessionId &&
    previous.storageKey === next.assignment?.storageKey &&
    (!workspaceChanged || previous.workspaceCwd === undefined);
  return (
    (sessionChanged && !sessionMaterialized) ||
    (workspaceChanged && !workspaceScopeEstablished)
  );
}

export function resolveShellComposition({
  before,
  after,
  shellMode,
  shellModeEnabled,
  selectionStart = 0,
}: {
  before: string;
  after: string;
  shellMode: boolean;
  shellModeEnabled: boolean;
  selectionStart?: number;
}): { consume: boolean; enter: boolean; replacement?: string } {
  if (!shellModeEnabled) return { consume: false, enter: false };
  if (before === '' && isShellBang(after)) {
    return { consume: true, enter: !shellMode };
  }
  if (before === '' && startsWithShellBang(after)) {
    if (!shellMode && /[\r\n]/.test(after)) {
      return { consume: false, enter: false };
    }
    return {
      consume: true,
      enter: !shellMode,
      replacement: stripLeadingShellBang(after),
    };
  }
  if (
    shellMode &&
    before !== '' &&
    selectionStart === 0 &&
    startsWithShellBang(after)
  ) {
    const stripped = stripLeadingShellBang(after);
    const lostPrefix =
      stripped !== '' && stripped !== before && before.endsWith(stripped);
    return {
      consume: true,
      enter: false,
      replacement: stripped === '' || lostPrefix ? before : stripped,
    };
  }
  return { consume: false, enter: false };
}
export function removeLastMobileShellDraftItem({
  pendingBatches,
  tags,
  removeTag,
  files,
  removeFile,
  images,
  removeImage,
}: {
  pendingBatches: number;
  tags: ReadonlyArray<{ id: string; removable?: boolean }>;
  removeTag: (id: string) => void;
  files: ReadonlyArray<unknown>;
  removeFile: (index: number) => void;
  images: ReadonlyArray<unknown>;
  removeImage: (index: number) => void;
}): boolean {
  if (pendingBatches > 0) return true;
  for (let i = tags.length - 1; i >= 0; i -= 1) {
    const tag = tags[i];
    if (tag?.removable !== false) {
      removeTag(tag!.id);
      return true;
    }
  }
  if (files.length > 0) {
    removeFile(files.length - 1);
    return true;
  }
  if (images.length > 0) {
    removeImage(images.length - 1);
    return true;
  }
  return false;
}
