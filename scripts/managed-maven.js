/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function expandHomePrefix(rawPath, homeDir = os.homedir()) {
  if (rawPath === '~') return homeDir;
  if (rawPath.startsWith('~/') || rawPath.startsWith('~\\')) {
    return path.join(homeDir, rawPath.slice(2));
  }
  return rawPath;
}

function splitShellArgs(input) {
  if (!input || typeof input !== 'string') return [];
  const tokens = [];
  let current = '';
  let quote = null;
  let escaped = false;
  let tokenStarted = false;
  const failQuoting = () => {
    throw new Error(
      'Invalid quoting in MAVEN_ARGS/MAVEN_OPTS. Avoid ambiguous quoted Maven arguments; set QWEN_MANAGED_MAVEN_REPO_LOCAL instead of quoting a repository path in MAVEN_ARGS or MAVEN_OPTS.',
    );
  };
  const finishToken = () => {
    if (tokenStarted) tokens.push(current);
    current = '';
    tokenStarted = false;
  };
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (escaped) {
      current += ch;
      tokenStarted = true;
      escaped = false;
      continue;
    }
    if (quote === "'") {
      if (ch === "'") {
        quote = null;
        const next = input[i + 1];
        if (next && !/\s/u.test(next)) failQuoting();
      } else {
        current += ch;
      }
      continue;
    }
    if (quote === '"') {
      if (ch === '"') {
        quote = null;
        const next = input[i + 1];
        if (next && !/\s/u.test(next)) failQuoting();
      } else if (ch === '\\' && input[i + 1] === '"') {
        escaped = true;
      } else {
        current += ch;
      }
      continue;
    }
    // Backslashes in Windows repository paths are directory separators.
    if (ch === '\\' && /[\s'"]/u.test(input[i + 1])) {
      escaped = true;
      tokenStarted = true;
      continue;
    }
    if (ch === "'" || ch === '"') {
      if (tokenStarted && !current.endsWith('=')) failQuoting();
      tokenStarted = true;
      quote = ch;
      continue;
    }
    if (/\s/u.test(ch)) {
      if (tokenStarted) finishToken();
      continue;
    }
    current += ch;
    tokenStarted = true;
  }
  if (quote) failQuoting();
  finishToken();
  return tokens;
}

/**
 * Resolves the effective local Maven repository matching `mvn`'s precedence:
 * `-Dmaven.repo.local` from `MAVEN_ARGS` > `MAVEN_OPTS` > `<localRepository>`
 * in Maven settings (`-s`/`--settings` or `~/.m2/settings.xml`) > `~/.m2/repository`.
 *
 * Callers pin the effective repository (this result or a
 * `QWEN_MANAGED_MAVEN_REPO_LOCAL` override) explicitly via
 * `-Dmaven.repo.local`, so settings this resolver does not parse (global
 * settings, `.mvn/maven.config`, unresolved property expressions) cannot make
 * the checked SDK JAR path diverge from where Maven installs.
 */
export function resolveMavenLocalRepository({
  env = process.env,
  homeDir = os.homedir(),
  cwd = process.cwd(),
} = {}) {
  let repoLocal;
  let settingsFile;
  const parseTokens = (tokens) => {
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i];
      if (token.startsWith('-Dmaven.repo.local=')) {
        const val = token.slice('-Dmaven.repo.local='.length).trim();
        if (val) repoLocal = val;
      } else if (token === '-s' || token === '--settings') {
        const next = tokens[++i];
        if (next && next.trim()) settingsFile = next.trim();
      } else if (token.startsWith('--settings=')) {
        const val = token.slice('--settings='.length).trim();
        if (val) settingsFile = val;
      }
    }
  };
  parseTokens(splitShellArgs(env.MAVEN_OPTS));
  parseTokens(splitShellArgs(env.MAVEN_ARGS));
  if (repoLocal) {
    return path.resolve(cwd, expandHomePrefix(repoLocal, homeDir));
  }
  const settingsPath = settingsFile
    ? path.resolve(cwd, expandHomePrefix(settingsFile, homeDir))
    : path.join(homeDir, '.m2', 'settings.xml');
  if (fs.existsSync(settingsPath)) {
    try {
      const xml = fs
        .readFileSync(settingsPath, 'utf8')
        .replace(/<!--[\s\S]*?-->/g, '');
      const match = xml.match(
        /<localRepository>\s*([^<]+?)\s*<\/localRepository>/,
      );
      if (match) {
        const expanded = match[1]
          .replace(/\$\{user\.home\}/g, homeDir)
          .replace(/\$\{env\.([A-Za-z_][A-Za-z0-9_]*)\}/g, (m, k) =>
            typeof env[k] === 'string' ? env[k] : m,
          )
          .trim();
        if (expanded && !expanded.includes('${')) {
          return path.resolve(cwd, expandHomePrefix(expanded, homeDir));
        }
      }
    } catch {
      // Ignore unreadable settings.xml and fall back to default repository.
    }
  }
  return path.join(homeDir, '.m2', 'repository');
}

export function scrubManagedMavenEnv(env = process.env) {
  return Object.fromEntries(
    Object.entries(env).filter(([key]) => {
      const canonical = key.replace(/[._-]/g, '').toUpperCase();
      return (
        !canonical.startsWith('QWENMANAGEDAGENT') &&
        !canonical.startsWith('SPRING') &&
        !canonical.startsWith('MANAGEMENT') &&
        !canonical.startsWith('SERVER') &&
        !canonical.startsWith('OTEL') &&
        canonical !== 'JAVATOOLOPTIONS' &&
        canonical !== 'JDKJAVAOPTIONS' &&
        canonical !== 'JAVAOPTIONS'
      );
    }),
  );
}

function stripPomNonProjectSections(pomXml) {
  return pomXml
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<parent>[\s\S]*?<\/parent>/g, '')
    .replace(/<dependencies>[\s\S]*?<\/dependencies>/g, '')
    .replace(/<dependencyManagement>[\s\S]*?<\/dependencyManagement>/g, '')
    .replace(/<build>[\s\S]*?<\/build>/g, '')
    .replace(/<profiles>[\s\S]*?<\/profiles>/g, '')
    .replace(/<properties>[\s\S]*?<\/properties>/g, '')
    .replace(/<reporting>[\s\S]*?<\/reporting>/g, '')
    .replace(/<repositories>[\s\S]*?<\/repositories>/g, '')
    .replace(/<pluginRepositories>[\s\S]*?<\/pluginRepositories>/g, '');
}

function validateMavenProjectVersion(version, context) {
  if (
    version.includes('${') ||
    !/^[A-Za-z0-9][A-Za-z0-9._+-]*$/u.test(version)
  ) {
    throw new Error(
      `Refusing unresolved or invalid Maven project <version> "${version}" in ${context}.`,
    );
  }
  return version;
}

export function parseMavenProjectVersion(pomXml, artifactId) {
  const stripped = stripPomNonProjectSections(pomXml);
  const escaped = artifactId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = stripped.match(
    new RegExp(
      `<artifactId>\\s*${escaped}\\s*</artifactId>\\s*(?:<packaging>[^<]*</packaging>\\s*)?<version>\\s*([^<]*?\\S)\\s*</version>`,
      'u',
    ),
  );
  if (!match) {
    throw new Error(
      `Could not read <version> for <artifactId>${artifactId}</artifactId>.`,
    );
  }
  return validateMavenProjectVersion(
    match[1],
    `<artifactId>${artifactId}</artifactId>`,
  );
}

export function readMavenProjectVersion(pomPath) {
  const stripped = stripPomNonProjectSections(fs.readFileSync(pomPath, 'utf8'));
  const match = stripped.match(/<version>\s*([^<\s]+)\s*<\/version>/u);
  if (!match) {
    throw new Error(`Could not determine project <version> from ${pomPath}.`);
  }
  return validateMavenProjectVersion(match[1], pomPath);
}
