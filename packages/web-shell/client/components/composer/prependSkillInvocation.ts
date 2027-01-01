export interface PrependSkillTransaction {
  changes: { from: 0; to: 0; insert: string };
  selection: { anchor: number };
  scrollIntoView: true;
}

export function computePrependSkillTransaction(
  currentDoc: string,
  invocation: string,
): PrependSkillTransaction | null {
  if (
    currentDoc === invocation ||
    (currentDoc.startsWith(invocation) &&
      /\s/.test(currentDoc.charAt(invocation.length)))
  ) {
    return null;
  }
  const insert = `${invocation} `;
  return {
    changes: { from: 0, to: 0, insert },
    selection: { anchor: insert.length },
    scrollIntoView: true,
  };
}
