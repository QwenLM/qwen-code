import { androidSaveBridge, saveOnAndroid } from './android-save.js';

export async function downloadBlobFile(
  blob: Blob,
  filename: string,
  signal?: AbortSignal,
) {
  const bridge = androidSaveBridge();
  if (bridge) return saveOnAndroid(bridge, blob, filename, signal);
  if (typeof document === 'undefined' || typeof URL === 'undefined')
    return false;
  triggerBlobDownload(blob, filename);
  return true;
}

export function downloadSessionHtml(result: {
  content: string;
  filename: string;
  mimeType?: string;
}) {
  return downloadBlobFile(
    new Blob([result.content], { type: result.mimeType || 'text/html' }),
    result.filename,
  );
}

export function triggerBlobDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  try {
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    link.rel = 'noopener noreferrer';
    // Prevent embedding hosts from replacing the native download with navigation.
    link.addEventListener('click', (event) => event.stopPropagation());
    document.body.appendChild(link);
    link.click();
    link.remove();
  } finally {
    setTimeout(URL.revokeObjectURL.bind(URL, url), 1000);
  }
}

export function savedWebPreviewFilename(title: string | undefined): string {
  const cleaned = (title ?? '')
    .replace(/[<>:"/\\|?*\p{Cc}]+/gu, '-')
    .replace(/\s+/g, ' ')
    .replace(/-+/g, '-')
    .trim();
  const withoutExt = cleaned
    .replace(/\.html?$/i, '')
    .replace(/^[\s.-]+|[\s.-]+$/g, '');
  const truncated = Array.from(withoutExt)
    .slice(0, 95)
    .join('')
    .replace(/^[\s.-]+|[\s.-]+$/g, '');
  const baseSegment = (truncated.split('.')[0] ?? '').trim();
  if (
    !truncated ||
    /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(baseSegment)
  ) {
    return 'saved-webpage.html';
  }
  return `${truncated}.html`;
}
