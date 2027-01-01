/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { USAGE_DASHBOARD_HEATMAP_DAYS } from '../../dialogs/UsageDashboardView';
import { buildManagedStatusUsageRequest } from './use-managed-status';

function readOpenApi(): {
  components: {
    schemas: Record<
      string,
      {
        additionalProperties?: boolean;
        required?: string[];
        properties?: Record<string, Record<string, unknown>>;
      }
    >;
  };
} {
  const url = new URL(
    '../../../../../../packages/managed-agent-server/contracts/src/main/resources/openapi/managed-agent-public-api.openapi.json',
    import.meta.url,
  );
  return JSON.parse(readFileSync(url, 'utf8')) as ReturnType<typeof JSON.parse>;
}

describe('managed status usage request contract', () => {
  it('validates the actual frontend usage request against OpenAPI schema', () => {
    const request = buildManagedStatusUsageRequest(
      'today',
      undefined,
      USAGE_DASHBOARD_HEATMAP_DAYS,
    );
    const schema =
      readOpenApi().components.schemas.ManagedStatusUsageQueryRequest!;
    const properties = schema.properties ?? {};
    const values = request as unknown as Record<string, unknown>;

    expect(schema.additionalProperties).toBe(false);
    for (const key of Object.keys(values)) {
      expect(properties).toHaveProperty(key);
    }
    for (const key of schema.required ?? []) {
      expect(values).toHaveProperty(key);
    }
    for (const [key, value] of Object.entries(values)) {
      const property = properties[key]!;
      if (property['type'] === 'string') {
        expect(typeof value).toBe('string');
      } else if (property['type'] === 'integer') {
        expect(Number.isInteger(value)).toBe(true);
      }
      if (typeof property['minimum'] === 'number') {
        expect(value as number).toBeGreaterThanOrEqual(property['minimum']);
      }
      if (typeof property['maximum'] === 'number') {
        expect(value as number).toBeLessThanOrEqual(property['maximum']);
      }
    }
    expect(request.heatmapDays).toBe(365);
    expect(request.utcOffsetMinutes).toBe(-new Date().getTimezoneOffset());
    expect(
      buildManagedStatusUsageRequest('today', undefined, 365, 480)
        .utcOffsetMinutes,
    ).toBe(480);
  });
});
