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
  if (shellMode) {
    if (!startsWithShellBang(nextValue)) return null;
    return { text: stripLeadingShellBang(nextValue), enter: false };
  }
  if (previousValue !== '') return null;
  if (isShellBang(nextValue)) return { text: '', enter: true };
  if (
    nextValue.startsWith('!') &&
    nextValue.length > 1 &&
    !/[\r\n]/.test(nextValue)
  ) {
    return { text: stripLeadingShellBang(nextValue), enter: true };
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
  if (shellMode && from === 0 && to === 0) {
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
  selectionEnd,
}: {
  text: string;
  shellMode: boolean;
  shellModeEnabled: boolean;
  draft: string;
  selectionStart: number;
  selectionEnd: number;
}): { text: string; enter: boolean } | null {
  if (!shellModeEnabled) return null;
  const normalized = text.replace(/\r?\n$/, '');
  if (!normalized || /[\r\n]/.test(normalized)) return null;
  if (shellMode) {
    if (!startsWithShellBang(normalized) || selectionStart !== 0) return null;
    return { text: stripLeadingShellBang(normalized), enter: false };
  }
  if (
    draft !== '' ||
    selectionStart !== 0 ||
    selectionEnd !== 0 ||
    !normalized.startsWith('!')
  ) {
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
