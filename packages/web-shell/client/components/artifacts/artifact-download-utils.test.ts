// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import {
  savedWebPreviewFilename,
  triggerBlobDownload,
} from './artifact-download-utils';

describe('artifact-download-utils', () => {
  it('sanitizes saved webpage preview filenames safely, including reserved Windows device names with extensions', () => {
    expect(savedWebPreviewFilename('Dashboard')).toBe('Dashboard.html');
    expect(savedWebPreviewFilename('diagram.html')).toBe('diagram.html');
    expect(savedWebPreviewFilename('diagram.HTM')).toBe('diagram.html');
    expect(savedWebPreviewFilename('销售报告 / Q4:2026*?')).toBe(
      '销售报告 - Q4-2026.html',
    );
    expect(savedWebPreviewFilename('../..')).toBe('saved-webpage.html');
    expect(savedWebPreviewFilename('.html')).toBe('saved-webpage.html');
    expect(savedWebPreviewFilename('CON')).toBe('saved-webpage.html');
    expect(savedWebPreviewFilename('con.txt')).toBe('saved-webpage.html');
    expect(savedWebPreviewFilename('NUL.tar.gz')).toBe('saved-webpage.html');
    expect(savedWebPreviewFilename('com1.log')).toBe('saved-webpage.html');
    expect(savedWebPreviewFilename('console.log')).toBe('console.log.html');
    expect(savedWebPreviewFilename(undefined)).toBe('saved-webpage.html');
    expect(savedWebPreviewFilename('😀'.repeat(100))).toBe(
      `${'😀'.repeat(95)}.html`,
    );
  });

  it('triggers a Blob download without bubbling clicks to embedding hosts', () => {
    vi.useFakeTimers();
    const createObjectURL = vi.fn(() => 'blob:test-download');
    const revokeObjectURL = vi.fn();
    vi.stubGlobal('URL', { ...URL, createObjectURL, revokeObjectURL });
    const parentClick = vi.fn();
    document.body.addEventListener('click', parentClick);
    const clicked: Array<{ href: string; download: string }> = [];
    const anchorClick = vi
      .spyOn(HTMLAnchorElement.prototype, 'click')
      .mockImplementation(function (this: HTMLAnchorElement) {
        clicked.push({ href: this.href, download: this.download });
        this.addEventListener('click', (event) => event.preventDefault(), {
          once: true,
        });
        this.dispatchEvent(
          new MouseEvent('click', { bubbles: true, cancelable: true }),
        );
      });
    try {
      triggerBlobDownload(new Blob(['hello']), 'notes.txt');
      expect(createObjectURL).toHaveBeenCalledTimes(1);
      expect(clicked).toEqual([
        { href: 'blob:test-download', download: 'notes.txt' },
      ]);
      expect(parentClick).not.toHaveBeenCalled();
      expect(document.body.querySelector('a[download]')).toBeNull();
      vi.advanceTimersByTime(1000);
      expect(revokeObjectURL).toHaveBeenCalledWith('blob:test-download');
    } finally {
      document.body.removeEventListener('click', parentClick);
      anchorClick.mockRestore();
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });
});
