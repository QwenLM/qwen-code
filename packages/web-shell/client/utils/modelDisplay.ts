export function getModelDisplayName(modelId: string): string {
  return modelId.replace(/\([^()]+\)$/, '');
}

export function compactModelLabel(label: string): string {
  return label.replace(/^\[[^\]]+\]\s+(?=\S)/, '');
}
