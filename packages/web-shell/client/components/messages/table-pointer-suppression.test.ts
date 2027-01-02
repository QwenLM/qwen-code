/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  isWithinSuppressedPointer,
  resolveFullscreenTriggerPointer,
  TABLE_POINTER_SUPPRESSION_TOLERANCE_PX,
} from './table-pointer-suppression';

describe('resolveFullscreenTriggerPointer', () => {
  it('records the coordinate for pointer activation and nothing for keyboard activation', () => {
    expect(
      resolveFullscreenTriggerPointer({
        detail: 1,
        clientX: 200,
        clientY: 180,
      }),
    ).toEqual({ x: 200, y: 180 });
    expect(
      resolveFullscreenTriggerPointer({
        detail: 2,
        clientX: 12,
        clientY: 34,
      }),
    ).toEqual({ x: 12, y: 34 });

    // Keyboard activation reports detail 0 and must not arm suppression at all,
    // including the (0, 0) coordinate a keyboard event carries.
    expect(
      resolveFullscreenTriggerPointer({ detail: 0, clientX: 0, clientY: 0 }),
    ).toBeNull();
    expect(
      resolveFullscreenTriggerPointer({
        detail: 0,
        clientX: 200,
        clientY: 180,
      }),
    ).toBeNull();
  });
});

describe('isWithinSuppressedPointer', () => {
  const suppressed = { x: 200, y: 180 };

  it('is never stationary without a recorded pointer', () => {
    expect(isWithinSuppressedPointer(null, suppressed)).toBe(false);
    expect(isWithinSuppressedPointer(undefined, suppressed)).toBe(false);
  });

  it('suppresses only inside the 1px window on both axes', () => {
    expect(TABLE_POINTER_SUPPRESSION_TOLERANCE_PX).toBe(1);

    expect(isWithinSuppressedPointer(suppressed, { x: 200, y: 180 })).toBe(
      true,
    );
    // Exactly at the tolerance on each axis (inclusive boundary).
    expect(isWithinSuppressedPointer(suppressed, { x: 201, y: 180 })).toBe(
      true,
    );
    expect(isWithinSuppressedPointer(suppressed, { x: 199, y: 180 })).toBe(
      true,
    );
    expect(isWithinSuppressedPointer(suppressed, { x: 200, y: 181 })).toBe(
      true,
    );
    expect(isWithinSuppressedPointer(suppressed, { x: 200, y: 179 })).toBe(
      true,
    );
    expect(isWithinSuppressedPointer(suppressed, { x: 199, y: 179 })).toBe(
      true,
    );

    // One pixel beyond the tolerance on either axis must not be suppressed.
    expect(isWithinSuppressedPointer(suppressed, { x: 202, y: 180 })).toBe(
      false,
    );
    expect(isWithinSuppressedPointer(suppressed, { x: 198, y: 180 })).toBe(
      false,
    );
    expect(isWithinSuppressedPointer(suppressed, { x: 200, y: 182 })).toBe(
      false,
    );
    expect(isWithinSuppressedPointer(suppressed, { x: 200, y: 178 })).toBe(
      false,
    );
    expect(isWithinSuppressedPointer(suppressed, { x: 250, y: 180 })).toBe(
      false,
    );
  });
});
