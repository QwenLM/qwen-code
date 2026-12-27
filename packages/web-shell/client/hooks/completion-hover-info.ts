import type { Completion } from '@codemirror/autocomplete';

function isSlashCommandCompletion(completion: Completion): boolean {
  return (
    typeof completion.apply === 'string' &&
    completion.apply.trim().startsWith('/')
  );
}

export function hasCommandHoverInfo(completion: Completion): boolean {
  return isSlashCommandCompletion(completion);
}

function getCompletionInfoTitle(completion: Completion): string {
  if (typeof completion.apply === 'string') {
    return completion.apply.trim();
  }
  return completion.displayLabel?.trim() || completion.label;
}

export function clearCompletionHoverInfo(portal: Element) {
  portal.querySelectorAll('.cm-completionInfo-hover').forEach((node) => {
    node.remove();
  });
}

function showCompletionHoverInfo(
  anchor: HTMLElement,
  completion: Completion,
  event: MouseEvent,
) {
  if (!completion.detail || !hasCommandHoverInfo(completion)) return;
  const portal = anchor.closest('[data-web-shell-tooltip-portal]');
  if (!portal) return;

  let info = portal.querySelector<HTMLElement>('.cm-completionInfo-hover');
  if (!info) {
    info = document.createElement('div');
    info.className =
      'cm-tooltip cm-completionInfo cm-completionInfo-hover cm-completionInfo-right-narrow';
    portal.appendChild(info);
  }
  info.textContent = `${getCompletionInfoTitle(completion)}\n\n${completion.detail}`;
  const hideTimerId = info.dataset['hideTimerId'];
  if (hideTimerId) {
    window.clearTimeout(Number(hideTimerId));
    delete info.dataset['hideTimerId'];
  }

  const infoRect = info.getBoundingClientRect();
  const offsetX = 18;
  const offsetY = 12;
  const padding = 12;
  const viewportWidth = window.innerWidth;
  const viewportHeight = window.innerHeight;
  const preferredLeft = event.clientX + offsetX;
  const left =
    preferredLeft + infoRect.width + padding > viewportWidth
      ? Math.max(padding, event.clientX - infoRect.width - offsetX)
      : preferredLeft;
  const top = Math.min(
    Math.max(padding, event.clientY + offsetY),
    Math.max(padding, viewportHeight - infoRect.height - padding),
  );

  info.style.position = 'fixed';
  info.style.left = `${left}px`;
  info.style.top = `${top}px`;
  info.style.right = 'auto';
  info.style.bottom = 'auto';
}

function scheduleClearCompletionHoverInfo(portal: Element) {
  const info = portal.querySelector<HTMLElement>('.cm-completionInfo-hover');
  if (!info) return;
  const timerId = window.setTimeout(() => {
    info.remove();
  }, 180);
  info.dataset['hideTimerId'] = String(timerId);
  info.addEventListener(
    'mouseenter',
    () => {
      window.clearTimeout(timerId);
      delete info.dataset['hideTimerId'];
    },
    { once: true },
  );
  info.addEventListener(
    'mouseleave',
    () => {
      info.remove();
    },
    { once: true },
  );
}

export function renderCompletionHoverInfo(
  completion: Completion,
): HTMLElement | null {
  if (!completion.detail || !hasCommandHoverInfo(completion)) return null;
  const anchor = document.createElement('span');
  anchor.className = 'cm-command-hover-info-anchor';
  anchor.setAttribute('aria-hidden', 'true');
  queueMicrotask(() => {
    const option = anchor.closest('li');
    if (!option || option.hasAttribute('data-web-shell-hover-info')) return;
    option.setAttribute('data-web-shell-hover-info', 'true');
    option.addEventListener('mouseenter', (event) => {
      showCompletionHoverInfo(anchor, completion, event);
    });
    option.addEventListener('mouseleave', () => {
      const portal = anchor.closest('[data-web-shell-tooltip-portal]');
      if (portal) scheduleClearCompletionHoverInfo(portal);
    });
  });
  return anchor;
}
