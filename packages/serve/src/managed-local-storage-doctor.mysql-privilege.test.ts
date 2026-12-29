/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { diagnoseManagedLocalStartupFailure } from './managed-local-storage-doctor.js';

const DEFAULT_MYSQL_TARGET = 'mysql://127.0.0.1:3306/qwen_managed_agent';

let temporary: string | undefined;

afterEach(async () => {
  if (temporary) {
    await rm(temporary, { recursive: true, force: true });
    temporary = undefined;
  }
});

async function diagnoseMySqlLog(
  logContent: string,
  databaseTarget = DEFAULT_MYSQL_TARGET,
) {
  if (!temporary) {
    temporary = await mkdtemp(
      path.join(os.tmpdir(), 'managed-local-mysql-priv-diag-'),
    );
  }
  const directory = path.join(temporary, 'data');
  await mkdir(path.join(directory, 'logs'), {
    recursive: true,
    mode: 0o700,
  });
  await chmod(directory, 0o700);
  const logPath = path.join(directory, 'logs', 'server.log');
  await writeFile(logPath, logContent, { mode: 0o600 });
  return diagnoseManagedLocalStartupFailure({
    dataDirectory: directory,
    logPath,
    databaseEngine: 'mysql',
    databaseTarget,
  });
}

describe.skipIf(process.platform === 'win32')(
  'managed local storage doctor MySQL SELECT privilege classification',
  () => {
    it('classifies MySQL SELECT privilege denial without schema name as mysql-catalog-invalid ahead of FlywaySqlException', async () => {
      const realMySql84Log = [
        "Caused by: org.flywaydb.core.internal.exception.FlywaySqlException: Unable to determine value for 'foreign_key_checks' variable",
        '\tat org.flywaydb.database.mysql.MySQLConnection.getIntVariableValue(MySQLConnection.java:68)',
        'Caused by: java.sql.SQLException: connection disabled',
        '\tat org.flywaydb.database.mysql.MySQLConnection.<init>(MySQLConnection.java:57)',
        "Caused by: java.sql.SQLSyntaxErrorException: SELECT command denied to user 'qwen_managed'@'localhost' for table 'user_variables_by_thread'",
        '\tat org.flywaydb.core.internal.jdbc.JdbcTemplate.queryForStringList(JdbcTemplate.java:95)',
        '\tat org.flywaydb.database.mysql.MySQLConnection.hasUserVariableResetCapability(MySQLConnection.java:84)',
      ].join('\n');

      const diagnosis = await diagnoseMySqlLog(realMySql84Log);
      expect(diagnosis?.kind).toBe('mysql-catalog-invalid');
      expect(diagnosis?.excerpt).toContain(
        "SELECT command denied to user 'qwen_managed'@'localhost' for table 'user_variables_by_thread'",
      );
      expect(diagnosis?.recoverySteps.join('\n')).toContain(
        'SELECT on performance_schema.user_variables_by_thread',
      );
      expect(diagnosis?.formattedMessage).toContain(
        'Diagnosis [mysql-catalog-invalid]',
      );
    });

    it('names other performance_schema read probe tables and keeps the baseline prerequisite', async () => {
      const otherReadProbeLog = [
        'Caused by: org.flywaydb.core.internal.exception.FlywaySqlException: Unable to check MySQL state',
        "Caused by: java.sql.SQLSyntaxErrorException: SELECT command denied to user 'qwen_managed'@'127.0.0.1' for table 'session_variables'",
      ].join('\n');

      const diagnosis = await diagnoseMySqlLog(otherReadProbeLog);
      expect(diagnosis?.kind).toBe('mysql-catalog-invalid');
      expect(diagnosis?.excerpt).toContain(
        "SELECT command denied to user 'qwen_managed'@'127.0.0.1' for table 'session_variables'",
      );
      const steps = diagnosis?.recoverySteps.join('\n') ?? '';
      expect(steps).toContain('SELECT on performance_schema.session_variables');
      expect(steps).toContain('performance_schema.user_variables_by_thread');
      expect(steps).not.toContain('Create the target application database');
    });

    it('qualifies application-schema table denials with the configured target schema', async () => {
      const appTableDenialLog = [
        'Caused by: org.flywaydb.core.internal.exception.FlywaySqlException: Unable to query history',
        "Caused by: java.sql.SQLSyntaxErrorException: SELECT command denied to user 'qwen_managed'@'localhost' for table 'flyway_schema_history'",
      ].join('\n');

      const diagnosis = await diagnoseMySqlLog(appTableDenialLog);
      expect(diagnosis?.kind).toBe('mysql-catalog-invalid');
      const steps = diagnosis?.recoverySteps.join('\n') ?? '';
      expect(steps).toContain('qwen_managed_agent.flyway_schema_history');
      expect(steps).not.toContain('performance_schema.flyway_schema_history');
      expect(steps).not.toContain('Create the target application database');
      expect(steps).toContain('performance_schema.user_variables_by_thread');
    });

    it('extracts schema from multi-host display targets without double-decoding percent escapes', async () => {
      const agentsDenialLog =
        "Caused by: java.sql.SQLSyntaxErrorException: SELECT command denied to user 'qwen_managed'@'localhost' for table 'agents'\n";

      const multiHostDiagnosis = await diagnoseMySqlLog(
        agentsDenialLog,
        'mysql://db.example.internal:3306,db2.example.internal:3307/qwen_managed_agent',
      );
      expect(multiHostDiagnosis?.kind).toBe('mysql-catalog-invalid');
      const multiHostSteps = multiHostDiagnosis?.recoverySteps.join('\n') ?? '';
      expect(multiHostSteps).toContain('qwen_managed_agent.agents');
      expect(multiHostSteps).not.toContain("table 'agents'");

      const literalPercentDiagnosis = await diagnoseMySqlLog(
        agentsDenialLog,
        'mysql://127.0.0.1:3306/%41',
      );
      expect(literalPercentDiagnosis?.kind).toBe('mysql-catalog-invalid');
      const literalPercentSteps =
        literalPercentDiagnosis?.recoverySteps.join('\n') ?? '';
      expect(literalPercentSteps).toContain('%41.agents');
      expect(literalPercentSteps).not.toContain('A.agents');
    });

    it('preserves already-qualified table names without prepending the target schema', async () => {
      const qualifiedTableLog =
        "Caused by: java.sql.SQLSyntaxErrorException: SELECT command denied to user 'qwen_managed'@'localhost' for table 'otherdb.agents'\n";

      const diagnosis = await diagnoseMySqlLog(qualifiedTableLog);
      expect(diagnosis?.kind).toBe('mysql-catalog-invalid');
      const steps = diagnosis?.recoverySteps.join('\n') ?? '';
      expect(steps).toContain('otherdb.agents');
      expect(steps).not.toContain('qwen_managed_agent.otherdb.agents');
      expect(steps).toContain('performance_schema.user_variables_by_thread');
    });

    it('names both column and table for column-level SELECT denials on application and baseline tables', async () => {
      const columnDenialLog =
        "Caused by: java.sql.SQLSyntaxErrorException: SELECT command denied to user 'qwen_managed'@'localhost' for column 'name' in table 'agents'\n";

      const diagnosis = await diagnoseMySqlLog(columnDenialLog);
      expect(diagnosis?.kind).toBe('mysql-catalog-invalid');
      const steps = diagnosis?.recoverySteps.join('\n') ?? '';
      expect(steps).toContain("column 'name'");
      expect(steps).toContain('qwen_managed_agent.agents');
      expect(steps).not.toContain('performance_schema.agents');
      expect(steps).not.toContain('Create the target application database');
      expect(steps).toContain('performance_schema.user_variables_by_thread');

      const baselineColumnDenialLog =
        "Caused by: java.sql.SQLSyntaxErrorException: SELECT command denied to user 'qwen_managed'@'localhost' for column 'VARIABLE_NAME' in table 'user_variables_by_thread'\n";

      const baselineDiagnosis = await diagnoseMySqlLog(baselineColumnDenialLog);
      expect(baselineDiagnosis?.kind).toBe('mysql-catalog-invalid');
      const baselineSteps = baselineDiagnosis?.recoverySteps.join('\n') ?? '';
      expect(baselineSteps).toContain("column 'VARIABLE_NAME'");
      expect(baselineSteps).toContain(
        'performance_schema.user_variables_by_thread',
      );
      expect(baselineSteps).toContain(
        'or full SELECT on performance_schema.user_variables_by_thread',
      );
      expect(baselineSteps).not.toContain(
        'Create the target application database',
      );
    });

    it('emits generic table/column guidance for unparseable SELECT denials and avoids hijacking by adjacent lines', async () => {
      const unparseableDenialLog =
        "Caused by: java.sql.SQLSyntaxErrorException: SELECT command denied to user 'qwen_managed'@'localhost'\n";

      const unparseableDiagnosis = await diagnoseMySqlLog(unparseableDenialLog);
      expect(unparseableDiagnosis?.kind).toBe('mysql-catalog-invalid');
      const unparseableSteps =
        unparseableDiagnosis?.recoverySteps.join('\n') ?? '';
      expect(unparseableSteps).toContain(
        'table or column named in the log details',
      );
      expect(unparseableSteps).not.toContain(
        'Create the target application database',
      );
      expect(unparseableSteps).toContain(
        'performance_schema.user_variables_by_thread',
      );

      const adjacentDenialsLog = [
        "Caused by: java.sql.SQLSyntaxErrorException: SELECT command denied to user 'qwen_managed'@'localhost' for table 'agents'",
        "Caused by: java.sql.SQLSyntaxErrorException: SELECT command denied to user 'qwen_managed'@'localhost' for table 'user_variables_by_thread'",
      ].join('\n');

      const adjacentDiagnosis = await diagnoseMySqlLog(adjacentDenialsLog);
      expect(adjacentDiagnosis?.kind).toBe('mysql-catalog-invalid');
      const adjacentSteps = adjacentDiagnosis?.recoverySteps.join('\n') ?? '';
      expect(adjacentSteps).toContain(
        'performance_schema.user_variables_by_thread',
      );
      expect(adjacentSteps).not.toContain('agents');
      expect(adjacentSteps).not.toContain(
        'Create the target application database',
      );
    });
  },
);
