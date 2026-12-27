/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it, vi } from 'vitest';
import { resetJsInterpreterCacheForTests } from '@qwen-code/qwen-code-core/utils/runtime-info.js';
import {
  ExtraCaInspectionError,
  extractCertificateBlocks,
} from './pem-certificate-blocks.js';

it.skipIf(!['darwin', 'linux'].includes(process.platform))(
  'reports the missing bundled interpreter instead of a generic failure',
  () => {
    try {
      resetJsInterpreterCacheForTests();
      vi.stubGlobal('process', {
        ...process,
        versions: { bun: '1.5.0' },
        execPath: '/nonexistent-qwen-aot/lib/qwen-aot',
      });
      vi.stubGlobal('Bun', { isStandaloneExecutable: true });

      expect(() => extractCertificateBlocks('not a certificate\n')).toThrow(
        ExtraCaInspectionError,
      );
      expect(() => extractCertificateBlocks('not a certificate\n')).toThrow(
        'bundled bun/bin/bun',
      );
    } finally {
      vi.unstubAllGlobals();
      resetJsInterpreterCacheForTests();
    }
  },
);
