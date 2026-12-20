// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { isLocalFilePath } from './Markdown';

describe('extended local image paths', () => {
  it.each([
    '~alice/pic.png',
    '~alice\\pic.png',
    '~john-doe/pic.png',
    '~jane.doe/pic.png',
    '~张三/pic.png',
    // The normalized form the component actually receives: micromark
    // percent-encodes every non-ASCII code point in the destination.
    '~%E5%BC%A0%E4%B8%89/pic.png',
    '/usr/share/shot.png',
    '/etc/shot.png',
    '/root/shot.png',
    '/data/shot.png',
    '/dev/shot.png',
    '/proc/shot.png',
    '/sys/shot.png',
    '/boot/shot.png',
    '/bin/shot.png',
    '/sbin/shot.png',
    '/lib/shot.png',
    '/lib64/shot.png',
    '/run/shot.png',
    '/workspace/shot.png',
  ])('recognizes %s', (src) => {
    expect(isLocalFilePath(src)).toBe(true);
  });

  it.each(['~user', '~.config/shot.png'])('rejects %s', (src) => {
    expect(isLocalFilePath(src)).toBe(false);
  });
});
