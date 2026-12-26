export function copyTableButton(container: ParentNode): HTMLButtonElement {
  const button = container.querySelector<HTMLButtonElement>(
    'button[data-web-shell-copy-table]',
  );
  if (!button) throw new Error('copy table button not found');
  return button;
}
