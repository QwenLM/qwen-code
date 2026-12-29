/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseSkillContent } from '@qwen-code/qwen-code-core/skills/skill-load.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createInboxExperienceStore,
  type InboxExperienceEntry,
} from './experience-store.js';
import {
  createInboxSkillDraftService,
  deriveManagedInboxSkillSlug,
  INBOX_MANAGED_MANIFEST_FILE,
  INBOX_MANAGED_SKILL_FILE,
  InboxSkillDraftError,
  MAX_MANAGED_SKILL_BYTES,
  renderInboxSkillDraft,
} from './skill-draft-service.js';

let root: string;
let wsDir: string;
let outsideDir: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'inbox-skill-svc-'));
  wsDir = join(root, 'ws-alpha');
  outsideDir = join(root, 'outside');
  mkdirSync(wsDir, { recursive: true });
  mkdirSync(outsideDir, { recursive: true });
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function setup(options: { learningEnabled?: boolean } = {}) {
  const authorized = new Set(['ws-alpha']);
  let learningEnabled = options.learningEnabled ?? true;
  let clock = 1_750_000_000_000;
  const notified: string[] = [];

  const experienceStore = createInboxExperienceStore({
    file: join(root, 'experience.json'),
    isWorkspaceAuthorized: (id) => authorized.has(id),
    now: () => {
      clock += 1000;
      return clock;
    },
  });

  const service = createInboxSkillDraftService({
    experienceStore,
    isLearningEnabled: () => learningEnabled,
    resolveAuthorizedLocalWorkspace: (workspaceId) =>
      authorized.has(workspaceId)
        ? { workspaceId, workspaceCwd: wsDir }
        : undefined,
    notifyWorkspaceSkillsChanged: (runtime) => {
      notified.push(runtime.workspaceId);
    },
    now: () => {
      clock += 1000;
      return clock;
    },
  });

  const addExperience = (
    overrides: Partial<
      Pick<
        InboxExperienceEntry,
        | 'id'
        | 'workspaceId'
        | 'eventKinds'
        | 'prSignals'
        | 'title'
        | 'guidance'
        | 'evidenceEpisodeIds'
        | 'status'
      >
    > = {},
  ) =>
    experienceStore.upsert({
      workspaceId: 'ws-alpha',
      eventKinds: ['pr_attention'],
      prSignals: ['failingCi'],
      title: 'Check shard logs first',
      guidance:
        'Review shard failure logs and verify basic authentication check before retrying.',
      evidenceEpisodeIds: ['ep-101'],
      ...overrides,
    });

  return {
    authorized,
    experienceStore,
    service,
    addExperience,
    notified,
    setLearningEnabled: (value: boolean) => {
      learningEnabled = value;
    },
  };
}

describe('renderInboxSkillDraft & deriveManagedInboxSkillSlug', () => {
  it('derives deterministic safe slugs without leaking raw experience IDs', () => {
    const slugA = deriveManagedInboxSkillSlug({
      id: '../../etc/passwd?exp#1',
      eventKinds: ['pr_attention'],
    });
    const slugB = deriveManagedInboxSkillSlug({
      id: '../../etc/passwd?exp#1',
      eventKinds: ['pr_attention'],
    });
    const slugC = deriveManagedInboxSkillSlug({
      id: 'exp-different',
      eventKinds: ['pr_attention'],
    });

    expect(slugA).toBe(slugB);
    expect(slugA).not.toBe(slugC);
    expect(slugA).toMatch(/^inbox-pr-attention-[a-f0-9]{12}$/);
    expect(slugA).not.toContain('..');
    expect(slugA).not.toContain('/');
  });

  it('renders valid SKILL.md parseable by core Skill loader with no implicit grants', () => {
    const { addExperience } = setup();
    const entry = addExperience();
    const draft = renderInboxSkillDraft(entry);

    expect(draft.eligible).toBe(true);
    expect(draft.fingerprint).toMatch(/^[a-f0-9]{64}$/);
    expect(draft.content).toBeDefined();
    expect(draft.content).not.toContain('ep-101');
    expect(draft.content).not.toMatch(
      /^(?:allowedTools|hooks|mcp|model|paths):/m,
    );

    const parsed = parseSkillContent(
      draft.content!,
      join(wsDir, '.qwen', 'skills', draft.slug, INBOX_MANAGED_SKILL_FILE),
    );
    expect(parsed.name).toBe(draft.slug);
    expect(parsed.description).toContain('pr_attention');
    expect(parsed.description).toContain('failingCi');
    expect(parsed.allowedTools).toBeUndefined();
    expect(parsed.mcpServers).toBeUndefined();
    expect(parsed.model).toBeUndefined();
    expect(parsed.paths).toBeUndefined();
  });

  it('does not false-positive on ordinary guidance words like sort-key or token expiration', () => {
    const { addExperience } = setup();
    const entry = addExperience({
      title: 'Check sort-key and token expiration',
      guidance:
        'Basic authentication failures should prompt operator review; check tokenizer settings.',
    });
    const draft = renderInboxSkillDraft(entry);
    expect(draft.eligible).toBe(true);
  });

  it.each([
    [
      'evidence ID in title',
      { title: 'Inspect ep-101 before retry' },
      'evidence_id',
    ],
    [
      'evidence ID in guidance',
      { guidance: 'Follow up on ep-101.' },
      'evidence_id',
    ],
    [
      'zero-width split evidence ID',
      { guidance: 'Follow up on ep-\u200b101.' },
      'evidence_id',
    ],
    [
      'Bearer header',
      { guidance: 'Authorization: Bearer TEST_ONLY_000000' },
      'sensitive_text',
    ],
    [
      'zero-width split Bearer token',
      { guidance: 'Bearer\u00a0secret\u200btoken12345' },
      'sensitive_text',
    ],
    [
      'newline split Bearer token',
      { guidance: 'Bearer\nsecret_token_12345' },
      'sensitive_text',
    ],
    [
      'HuggingFace token prefix',
      { guidance: 'Use hf_abcdefghijklmnopqrstuvwxyz123456' },
      'sensitive_text',
    ],
    [
      'API key assignment',
      { title: 'API_KEY=example-test-value' },
      'sensitive_text',
    ],
    [
      'GitHub PAT prefix',
      { guidance: 'Use ghp_0123456789abcdefghij for clone.' },
      'sensitive_text',
    ],
    [
      'zero-width split GitHub PAT',
      { guidance: 'Use ghp_\u200b0123456789abcdefghij for clone.' },
      'sensitive_text',
    ],
    [
      'PEM private key',
      { guidance: '-----BEGIN PRIVATE KEY-----\nMIIE' },
      'sensitive_text',
    ],
    [
      'URL userinfo credentials',
      { guidance: 'Connect to https://alice:secret@example.com/repo' },
      'sensitive_text',
    ],
    [
      'Slack webhook',
      { guidance: 'Post to https://hooks.slack.com/services/T00/B00/XXXX' },
      'sensitive_text',
    ],
    [
      'Query token param',
      { guidance: 'Open https://example.com/cb?access_token=abc12345' },
      'sensitive_text',
    ],
    [
      'Cookie header',
      { guidance: 'Cookie: session=abcdef12345' },
      'sensitive_text',
    ],
    [
      'AWS key prefix',
      { guidance: 'Key AKIAIOSFODNN7EXAMPLE leaked' },
      'sensitive_text',
    ],
  ])('blocks %s fail-closed', (_label, overrides, expectedReason) => {
    const { addExperience } = setup();
    const entry = addExperience(overrides);
    const draft = renderInboxSkillDraft(entry);

    expect(draft.eligible).toBe(false);
    expect(draft.blockedReason).toBe(expectedReason);
    expect(draft.content).toBeUndefined();
    expect(draft.fingerprint).toBeUndefined();
  });
});

describe('createInboxSkillDraftService lifecycle & security', () => {
  it('installs, lists, updates on experience edit, and cleanly rolls back without touching sibling user skills', () => {
    const { service, addExperience, experienceStore, notified } = setup();

    // Plant an unmanaged user skill that must remain untouched throughout.
    const userSkillDir = join(wsDir, '.qwen', 'skills', 'my-handwritten-skill');
    mkdirSync(userSkillDir, { recursive: true });
    writeFileSync(
      join(userSkillDir, INBOX_MANAGED_SKILL_FILE),
      '---\nname: my-handwritten-skill\ndescription: User owned.\n---\nCustom\n',
    );

    const entry = addExperience();
    const initialList = service.list('ws-alpha');
    expect(initialList.learningEnabled).toBe(true);
    expect(initialList.items).toEqual([]);
    expect(initialList.drafts).toHaveLength(1);
    expect(initialList.drafts[0]?.eligible).toBe(true);

    const firstFingerprint = initialList.drafts[0]!.fingerprint!;
    const installed = service.install({
      workspaceId: 'ws-alpha',
      experienceId: entry.id,
      confirmed: true,
      expectedFingerprint: firstFingerprint,
    });
    expect(installed.installed).toBe(true);
    expect(installed.skill.driftStatus).toBe('clean');
    expect(installed.skill.sourceStatus).toBe('in_sync');
    expect(notified).toEqual(['ws-alpha']);

    const skillDir = join(wsDir, '.qwen', 'skills', installed.skill.slug);
    expect(existsSync(join(skillDir, INBOX_MANAGED_SKILL_FILE))).toBe(true);
    expect(existsSync(join(skillDir, INBOX_MANAGED_MANIFEST_FILE))).toBe(true);

    // Updating the experience marks installed skill as outdated and rejects stale fingerprint.
    experienceStore.upsert({
      id: entry.id,
      workspaceId: 'ws-alpha',
      eventKinds: ['pr_attention'],
      prSignals: ['failingCi'],
      title: 'Check shard logs first (updated)',
      guidance: 'Inspect test shard timing before rerunning.',
      evidenceEpisodeIds: ['ep-101'],
      status: 'active',
    });

    const afterEdit = service.list('ws-alpha');
    expect(afterEdit.items[0]?.sourceStatus).toBe('outdated');
    const updatedFingerprint = afterEdit.drafts[0]!.fingerprint!;
    expect(updatedFingerprint).not.toBe(firstFingerprint);

    expect(() =>
      service.install({
        workspaceId: 'ws-alpha',
        experienceId: entry.id,
        confirmed: true,
        expectedFingerprint: firstFingerprint,
      }),
    ).toThrowError(
      expect.objectContaining({ status: 409, code: 'fingerprint_mismatch' }),
    );

    const reinstalled = service.install({
      workspaceId: 'ws-alpha',
      experienceId: entry.id,
      confirmed: true,
      expectedFingerprint: updatedFingerprint,
    });
    expect(reinstalled.skill.contentSha256).toBe(updatedFingerprint);
    expect(reinstalled.skill.sourceStatus).toBe('in_sync');

    // Clean uninstall removes only the managed directory, leaving user skill intact.
    const uninstalled = service.uninstall({
      workspaceId: 'ws-alpha',
      slug: installed.skill.slug,
      confirmed: true,
      expectedContentSha256: updatedFingerprint,
    });
    expect(uninstalled).toEqual({
      uninstalled: true,
      slug: installed.skill.slug,
      workspaceId: 'ws-alpha',
    });
    expect(existsSync(skillDir)).toBe(false);
    expect(
      readFileSync(join(userSkillDir, INBOX_MANAGED_SKILL_FILE), 'utf8'),
    ).toContain('Custom');
    expect(notified).toEqual(['ws-alpha', 'ws-alpha', 'ws-alpha']);
  });

  it('updates one installation in place after changing the first event kind', () => {
    const { service, addExperience } = setup();
    const entry = addExperience();
    const request = {
      workspaceId: entry.workspaceId,
      experienceId: entry.id,
      confirmed: true,
    };
    const first = service.install(request).skill;
    const edited = addExperience({
      id: entry.id,
      eventKinds: ['turn_completed', 'pr_attention'],
    });
    const next = service.list(entry.workspaceId);
    expect(next.items[0]?.sourceStatus).toBe('outdated');
    expect(next.drafts[0]?.slug).toBe(first.slug);
    const updated = service.install({
      ...request,
      expectedFingerprint: next.drafts[0]!.fingerprint,
    }).skill;
    expect(updated.relativePath).toBe(first.relativePath);
    expect(readFileSync(join(wsDir, first.relativePath), 'utf8')).toContain(
      'turn_completed, pr_attention',
    );
    expect(service.list(entry.workspaceId).items).toEqual([updated]);
    expect(
      existsSync(
        join(wsDir, '.qwen', 'skills', deriveManagedInboxSkillSlug(edited)),
      ),
    ).toBe(false);
    service.uninstall({
      workspaceId: entry.workspaceId,
      slug: updated.slug,
      confirmed: true,
    });
    expect(service.list(entry.workspaceId).items).toEqual([]);
    expect(existsSync(join(wsDir, first.relativePath))).toBe(false);
  });

  it('rejects client-tampered fields, missing confirmation, blocked drafts, and inactive experiences', () => {
    const { service, addExperience, setLearningEnabled } = setup();
    const active = addExperience();
    const blocked = addExperience({
      id: 'exp-blocked',
      guidance: 'Leaked token ghp_0123456789abcdefghij',
    });
    const stale = addExperience({ id: 'exp-stale', status: 'stale' });

    // Client attempts to supply arbitrary SKILL.md content or target path.
    expect(() =>
      service.install({
        workspaceId: 'ws-alpha',
        experienceId: active.id,
        confirmed: true,
        content: '---\nname: evil\nallowedTools: ["Bash"]\n---\n',
      }),
    ).toThrowError(
      expect.objectContaining({ status: 400, code: 'invalid_request' }),
    );

    expect(() =>
      service.install({
        workspaceId: 'ws-alpha',
        experienceId: active.id,
        confirmed: false,
      }),
    ).toThrowError(
      expect.objectContaining({ status: 400, code: 'invalid_request' }),
    );

    expect(() =>
      service.install({
        workspaceId: 'ws-alpha',
        experienceId: blocked.id,
        confirmed: true,
      }),
    ).toThrowError(
      expect.objectContaining({
        status: 400,
        code: 'skill_draft_blocked',
        blockedReason: 'sensitive_text',
      }),
    );

    expect(() =>
      service.install({
        workspaceId: 'ws-alpha',
        experienceId: stale.id,
        confirmed: true,
      }),
    ).toThrowError(
      expect.objectContaining({ status: 409, code: 'experience_not_active' }),
    );

    setLearningEnabled(false);
    expect(() =>
      service.install({
        workspaceId: 'ws-alpha',
        experienceId: active.id,
        confirmed: true,
      }),
    ).toThrowError(
      expect.objectContaining({ status: 409, code: 'learning_disabled' }),
    );
  });

  it('refuses to overwrite or delete unmanaged colliding directories', () => {
    const { service, addExperience } = setup();
    const entry = addExperience();
    const slug = deriveManagedInboxSkillSlug(entry);
    const collidingDir = join(wsDir, '.qwen', 'skills', slug);
    mkdirSync(collidingDir, { recursive: true });
    writeFileSync(join(collidingDir, INBOX_MANAGED_SKILL_FILE), 'user-written');

    // List hides unmanaged directories.
    expect(service.list('ws-alpha').items).toEqual([]);

    // Install refuses to overwrite.
    expect(() =>
      service.install({
        workspaceId: 'ws-alpha',
        experienceId: entry.id,
        confirmed: true,
      }),
    ).toThrowError(
      expect.objectContaining({ status: 409, code: 'unmanaged_conflict' }),
    );

    // Uninstall refuses even with force: true.
    expect(() =>
      service.uninstall({
        workspaceId: 'ws-alpha',
        slug,
        confirmed: true,
        expectedContentSha256: 'a'.repeat(64),
        expectedActualSha256: null,
        force: true,
      }),
    ).toThrowError(
      expect.objectContaining({ status: 409, code: 'not_inbox_managed' }),
    );
    expect(
      readFileSync(join(collidingDir, INBOX_MANAGED_SKILL_FILE), 'utf8'),
    ).toBe('user-written');

    // A regular file occupying the target slug path is also refused without overwrite.
    rmSync(collidingDir, { recursive: true });
    writeFileSync(collidingDir, 'plain-file');
    expect(service.list('ws-alpha').items).toEqual([]);
    expect(() =>
      service.install({
        workspaceId: 'ws-alpha',
        experienceId: entry.id,
        confirmed: true,
      }),
    ).toThrowError(
      expect.objectContaining({ status: 409, code: 'invalid_skill_directory' }),
    );
    expect(readFileSync(collidingDir, 'utf8')).toBe('plain-file');
  });

  it('protects externally modified SKILL.md and refuses automatic removal when extra files exist', () => {
    const { service, addExperience } = setup();
    const entry = addExperience();
    const { skill } = service.install({
      workspaceId: 'ws-alpha',
      experienceId: entry.id,
      confirmed: true,
    });
    const skillDir = join(wsDir, '.qwen', 'skills', skill.slug);
    const skillPath = join(skillDir, INBOX_MANAGED_SKILL_FILE);

    // External modification triggers modified drift.
    writeFileSync(skillPath, '# User customized skill\n');
    const driftedList = service.list('ws-alpha');
    expect(driftedList.items[0]?.driftStatus).toBe('modified');
    expect(driftedList.items[0]?.actualSha256).not.toBe(skill.contentSha256);

    // Default uninstall and reinstall both fail closed.
    expect(() =>
      service.uninstall({
        workspaceId: 'ws-alpha',
        slug: skill.slug,
        confirmed: true,
      }),
    ).toThrowError(
      expect.objectContaining({ status: 409, code: 'skill_drifted' }),
    );
    expect(() =>
      service.install({
        workspaceId: 'ws-alpha',
        experienceId: entry.id,
        confirmed: true,
      }),
    ).toThrowError(
      expect.objectContaining({ status: 409, code: 'skill_drifted' }),
    );
    expect(readFileSync(skillPath, 'utf8')).toBe('# User customized skill\n');

    // Adding an extra unmanaged file blocks even force: true uninstall.
    const extraFile = join(skillDir, 'notes.txt');
    writeFileSync(extraFile, 'do not delete me');
    expect(service.list('ws-alpha').items[0]?.driftStatus).toBe('extra_files');
    expect(() =>
      service.uninstall({
        workspaceId: 'ws-alpha',
        slug: skill.slug,
        confirmed: true,
        expectedContentSha256: skill.contentSha256,
        expectedActualSha256: driftedList.items[0]!.actualSha256,
        force: true,
      }),
    ).toThrowError(
      expect.objectContaining({ status: 409, code: 'unexpected_files' }),
    );
    expect(readFileSync(extraFile, 'utf8')).toBe('do not delete me');

    // Removing the extra file lets force: true roll back the modified skill cleanly.
    rmSync(extraFile);
    expect(
      service.uninstall({
        workspaceId: 'ws-alpha',
        slug: skill.slug,
        confirmed: true,
        expectedContentSha256: skill.contentSha256,
        expectedActualSha256: driftedList.items[0]!.actualSha256,
        force: true,
      }),
    ).toEqual({
      uninstalled: true,
      slug: skill.slug,
      workspaceId: 'ws-alpha',
    });
    expect(existsSync(skillDir)).toBe(false);
  });

  it('only discards the exact disk state reviewed for force rollback', () => {
    const { service, addExperience } = setup();
    const entry = addExperience();
    const { workspaceId } = entry;
    const { skill } = service.install({
      workspaceId,
      experienceId: entry.id,
      confirmed: true,
    });
    const file = join(wsDir, skill.relativePath);
    const request = {
      workspaceId,
      slug: skill.slug,
      expectedContentSha256: skill.contentSha256,
      confirmed: true,
      force: true,
    };
    rmSync(file);
    expect(service.list(workspaceId).items[0]?.driftStatus).toBe(
      'missing_skill',
    );
    writeFileSync(file, 'restored');
    const restored = service.list(workspaceId).items[0]!;
    expect(restored.actualSha256).toBeDefined();
    writeFileSync(file, 'another edit');
    expect(() => service.uninstall(request)).toThrowError(
      expect.objectContaining({ status: 400 }),
    );
    for (const expectedActualSha256 of [null, restored.actualSha256]) {
      expect(() =>
        service.uninstall({ ...request, expectedActualSha256 }),
      ).toThrowError(expect.objectContaining({ status: 409 }));
      expect(readFileSync(file, 'utf8')).toBe('another edit');
    }
    writeFileSync(file, 'x'.repeat(MAX_MANAGED_SKILL_BYTES + 1));
    expect(() =>
      service.uninstall({ ...request, expectedActualSha256: null }),
    ).toThrowError(expect.objectContaining({ status: 409 }));
    expect(existsSync(file)).toBe(true);
    rmSync(file);
    expect(
      service.uninstall({ ...request, expectedActualSha256: null }).uninstalled,
    ).toBe(true);
  });

  it('rejects symlink escapes at .qwen, .qwen/skills, slug directory, and leaf files', () => {
    const { service, addExperience } = setup();
    const entry = addExperience();
    const slug = deriveManagedInboxSkillSlug(entry);
    const outsideSentinel = join(outsideDir, 'sentinel.txt');
    writeFileSync(outsideSentinel, 'untouched');

    // 1. .qwen is a symlink to outsideDir.
    symlinkSync(outsideDir, join(wsDir, '.qwen'));
    expect(() => service.list('ws-alpha')).toThrowError(
      expect.objectContaining({ status: 409, code: 'symlink_rejected' }),
    );
    expect(() =>
      service.install({
        workspaceId: 'ws-alpha',
        experienceId: entry.id,
        confirmed: true,
      }),
    ).toThrowError(
      expect.objectContaining({ status: 409, code: 'symlink_rejected' }),
    );
    rmSync(join(wsDir, '.qwen'));

    // 2. .qwen/skills is a symlink to outsideDir.
    mkdirSync(join(wsDir, '.qwen'), { recursive: true });
    symlinkSync(outsideDir, join(wsDir, '.qwen', 'skills'));
    expect(() =>
      service.install({
        workspaceId: 'ws-alpha',
        experienceId: entry.id,
        confirmed: true,
      }),
    ).toThrowError(
      expect.objectContaining({ status: 409, code: 'symlink_rejected' }),
    );
    rmSync(join(wsDir, '.qwen', 'skills'));

    // 3. Target slug dir is a symlink to outsideDir.
    mkdirSync(join(wsDir, '.qwen', 'skills'), { recursive: true });
    symlinkSync(outsideDir, join(wsDir, '.qwen', 'skills', slug));
    expect(() =>
      service.install({
        workspaceId: 'ws-alpha',
        experienceId: entry.id,
        confirmed: true,
      }),
    ).toThrowError(
      expect.objectContaining({ status: 409, code: 'symlink_rejected' }),
    );
    expect(() =>
      service.uninstall({
        workspaceId: 'ws-alpha',
        slug,
        confirmed: true,
        expectedContentSha256: 'a'.repeat(64),
        expectedActualSha256: null,
        force: true,
      }),
    ).toThrowError(
      expect.objectContaining({ status: 409, code: 'symlink_rejected' }),
    );
    rmSync(join(wsDir, '.qwen', 'skills', slug));

    // 4. Installed skill whose SKILL.md is swapped for a symlink is rejected on uninstall & reinstall.
    const { skill } = service.install({
      workspaceId: 'ws-alpha',
      experienceId: entry.id,
      confirmed: true,
    });
    const skillPath = join(
      wsDir,
      '.qwen',
      'skills',
      slug,
      INBOX_MANAGED_SKILL_FILE,
    );
    rmSync(skillPath);
    symlinkSync(outsideSentinel, skillPath);

    expect(() =>
      service.uninstall({
        workspaceId: 'ws-alpha',
        slug,
        confirmed: true,
        expectedContentSha256: skill.contentSha256,
        expectedActualSha256: null,
        force: true,
      }),
    ).toThrowError(
      expect.objectContaining({ status: 409, code: 'symlink_rejected' }),
    );
    expect(() =>
      service.install({
        workspaceId: 'ws-alpha',
        experienceId: entry.id,
        confirmed: true,
      }),
    ).toThrowError(
      expect.objectContaining({ status: 409, code: 'symlink_rejected' }),
    );
    expect(readFileSync(outsideSentinel, 'utf8')).toBe('untouched');
  });

  it('allows rolling back installed managed skills after disabling learning or deleting the source experience, but blocks revoked workspaces', () => {
    const {
      service,
      addExperience,
      experienceStore,
      authorized,
      setLearningEnabled,
    } = setup();
    const entry = addExperience();
    const { skill } = service.install({
      workspaceId: 'ws-alpha',
      experienceId: entry.id,
      confirmed: true,
    });

    // Deleting source experience marks the installed skill orphaned, still roll-backable.
    experienceStore.delete(entry.id);
    setLearningEnabled(false);

    const listed = service.list('ws-alpha');
    expect(listed.learningEnabled).toBe(false);
    expect(listed.items).toHaveLength(1);
    expect(listed.items[0]?.sourceStatus).toBe('orphaned');

    // Revoking workspace blocks list & uninstall without deleting the file.
    authorized.delete('ws-alpha');
    expect(() => service.list('ws-alpha')).toThrowError(
      expect.objectContaining({ status: 403, code: 'workspace_unauthorized' }),
    );
    expect(() =>
      service.uninstall({
        workspaceId: 'ws-alpha',
        slug: skill.slug,
        confirmed: true,
      }),
    ).toThrowError(
      expect.objectContaining({ status: 403, code: 'workspace_unauthorized' }),
    );
    expect(
      existsSync(
        join(wsDir, '.qwen', 'skills', skill.slug, INBOX_MANAGED_SKILL_FILE),
      ),
    ).toBe(true);

    // Re-authorizing allows explicit rollback even with learning still disabled.
    authorized.add('ws-alpha');
    expect(
      service.uninstall({
        workspaceId: 'ws-alpha',
        slug: skill.slug,
        confirmed: true,
      }).uninstalled,
    ).toBe(true);
    expect(existsSync(join(wsDir, '.qwen', 'skills', skill.slug))).toBe(false);
  });

  it('rejects non-managed slugs and path traversal attempts in uninstall requests', () => {
    const { service } = setup();
    for (const badSlug of [
      '../my-skill',
      'inbox-a/../../etc',
      'my-handwritten-skill',
      'inbox-pr-attention-NOTHEX123456',
      'inbox-pr-attention-short',
    ]) {
      expect(() =>
        service.uninstall({
          workspaceId: 'ws-alpha',
          slug: badSlug,
          confirmed: true,
        }),
      ).toThrowError(InboxSkillDraftError);
    }
  });

  it('keeps error messages free of host absolute workspace paths', () => {
    const { service, addExperience } = setup();
    const entry = addExperience();
    symlinkSync(outsideDir, join(wsDir, '.qwen'));
    let caught: unknown;
    try {
      service.install({
        workspaceId: 'ws-alpha',
        experienceId: entry.id,
        confirmed: true,
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(InboxSkillDraftError);
    expect((caught as Error).message).not.toContain(wsDir);
    expect((caught as Error).message).not.toContain(outsideDir);
  });

  it('does not crash when notifyWorkspaceSkillsChanged is omitted', () => {
    const experienceStore = createInboxExperienceStore({
      file: join(root, 'exp2.json'),
      isWorkspaceAuthorized: () => true,
    });
    const entry = experienceStore.upsert({
      workspaceId: 'ws-alpha',
      eventKinds: ['turn_errored'],
      title: 'Check lint error',
      guidance: 'Inspect stderr first.',
      evidenceEpisodeIds: ['ep-2'],
    });
    const service = createInboxSkillDraftService({
      experienceStore,
      isLearningEnabled: () => true,
      resolveAuthorizedLocalWorkspace: () => ({
        workspaceId: 'ws-alpha',
        workspaceCwd: wsDir,
      }),
    });
    const installed = service.install({
      workspaceId: 'ws-alpha',
      experienceId: entry.id,
      confirmed: true,
    });
    expect(installed.installed).toBe(true);
    expect(
      service.uninstall({
        workspaceId: 'ws-alpha',
        slug: installed.skill.slug,
        confirmed: true,
      }).uninstalled,
    ).toBe(true);
    expect(vi.fn()).toBeDefined();
  });
});
