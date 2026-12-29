/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import { pathRulesFor } from './path-rules.js';

describe('pathRulesFor — Flyway database migrations', () => {
  const title = 'Flyway database migrations';

  it.each([
    [
      'packages/sdk-java/managed-agent-server/src/main/resources/db/migration/V31__x.sql',
      true,
    ],
    [
      'packages/sdk-java/managed-agent-server/src/main/java/db/migration/V29__Backfill.java',
      true,
    ],
    [
      'packages/managed-agent-server/persistence/src/main/resources/db/managed-schema/V15__x.sql',
      true,
    ],
    ['src/main/resources/queries.sql', false],
    ['fixtures/src/main/resources/db/migration/V1__fixture.sql', false],
    [
      'packages/managed-agent-server/server/src/main/java/com/example/Foo.java',
      false,
    ],
  ])('governs %s -> %s', (path, expected) => {
    const out = pathRulesFor([path]);
    if (expected) {
      expect(out).toContain(title);
      expect(out).toContain(path);
    } else {
      expect(out).not.toContain(title);
    }
  });

  it('carries current origin/main collision, read-only, and location checks', () => {
    const out = pathRulesFor([
      'packages/managed-agent-server/persistence/src/main/resources/db/managed-schema/V15__x.sql',
    ]);
    expect(out).toContain('origin/main');
    expect(out).toContain('open PRs');
    expect(out).toContain('git checkout');
    expect(out).toContain('SQL and Java migrations');
    expect(out).toContain('retired directory');
    expect(out).toContain('already-shipped migration');
  });
});

describe('pathRulesFor — Java SDK & Managed Agent Server', () => {
  const title =
    'Java SDK & Managed Agent Server — runtime, SQL, and serialization';

  it.each([
    ['packages/sdk-java/qwencode/src/main/java/com/example/Client.java', true],
    [
      'packages/managed-agent-server/server/src/main/java/com/example/Svc.java',
      true,
    ],
    [
      'packages/managed-agent-server/server/src/main/resources/application.yml',
      true,
    ],
    [
      'packages/managed-agent-server/server/src/main/resources/application-prod.properties',
      true,
    ],
    ['src/main/java/com/x/Main.java', false],
    ['packages/sdk-java/client/QWEN.md', false],
    ['packages/managed-agent-server/AGENTS.md', false],
  ])('governs %s -> %s', (path, expected) => {
    const out = pathRulesFor([path]);
    if (expected) {
      expect(out).toContain(title);
      expect(out).toContain(path);
    } else {
      expect(out).not.toContain(title);
    }
  });

  it('carries the full Java runtime, SQL, fastjson2, Spring Boot, and H2 checklist', () => {
    const out = pathRulesFor([
      'packages/managed-agent-server/server/src/main/java/com/example/Svc.java',
    ]);
    expect(out).toContain('virtual-thread pinning');
    expect(out).toContain('computeIfAbsent');
    expect(out).toContain('REPEATABLE READ');
    expect(out).toContain('PAD SPACE');
    expect(out).toContain('ERROR 1205');
    expect(out).toContain('UncategorizedSQLException');
    expect(out).toContain('DataIntegrityViolationException');
    expect(out).toContain('MariaDB with Connector/J drops fractional seconds');
    expect(out).toContain('off-page `BLOB`');
    expect(out).toContain('Database versus JVM time-zone mismatch');
    expect(out).toContain('fastjson2');
    expect(out).toContain('Spring Boot configuration binding');
    expect(out).toContain('Duration');
    expect(out).toContain('H2 hides most of the above');
  });

  it('demotes test Java files behind production sources in the capped heading', () => {
    const tests = Array.from(
      { length: 11 },
      (_, i) =>
        `packages/managed-agent-server/server/src/test/java/T${i}Test.java`,
    );
    const prod =
      'packages/managed-agent-server/server/src/main/java/ProdService.java';
    const out = pathRulesFor([...tests, prod]);
    expect(out).toContain(prod);
    expect(out).toContain('…and 2 more');
  });
});
