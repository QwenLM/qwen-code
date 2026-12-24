/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it } from 'vitest';
import {
  SERVE_CONTROL_EXT_METHODS,
  SERVE_STATUS_EXT_METHODS,
} from './methods.js';

it('gives every method its own wire name', () => {
  const names = [
    ...Object.values(SERVE_STATUS_EXT_METHODS),
    ...Object.values(SERVE_CONTROL_EXT_METHODS),
  ];
  expect(new Set(names).size).toBe(names.length);
});
