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
    if (previousValue !== '' && stripped !== previousValue) return null;
    return { text: stripped, enter: false };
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
}): { handled: boolean; enter: boolean } {
  if (!shellModeEnabled || composing || completionActive) {
    return { handled: false, enter: false };
  }
  if (!isShellBang(insert)) return { handled: false, enter: false };
  if (doc === '') return { handled: true, enter: !shellMode };
  if (shellMode && from === 0 && (to === 0 || to === doc.length)) {
    return { handled: true, enter: false };
  }
  return { handled: false, enter: false };
}

export function resolveShellPaste({
  text,
  shellMode,
  shellModeEnabled,
  draft,
  selectionStart,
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
    return { text: stripLeadingShellBang(normalized), enter: false };
  }
  if (/[\r\n]/.test(normalized)) return null;
  if (draft !== '' || !startsWithShellBang(normalized)) {
    return null;
  }
  return { text: stripLeadingShellBang(normalized), enter: true };
}

export function resolveShellComposition({
  before,
  after,
  shellMode,
  shellModeEnabled,
}: {
  before: string;
  after: string;
  shellMode: boolean;
  shellModeEnabled: boolean;
}): { consume: boolean; enter: boolean } {
  if (!shellModeEnabled || before !== '' || !isShellBang(after)) {
    return { consume: false, enter: false };
  }
  return { consume: true, enter: !shellMode };
}
