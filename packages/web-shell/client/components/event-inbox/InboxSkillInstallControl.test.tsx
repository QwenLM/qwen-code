// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  DaemonInboxExperienceEntry,
  DaemonInboxLearningClient,
  DaemonInboxManagedSkillRecord,
  DaemonInboxSkillDraftSummary,
  DaemonInboxSkillsListResponse,
} from '@qwen-code/sdk/daemon';
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import {
  InboxManagedSkillsSection,
  InboxSkillInstallControl,
  useInboxManagedSkills,
} from './InboxSkillInstallControl';

afterEach(cleanup);

const slug = 'inbox-pr-attention-0123456789ab';
const fp1 = 'a'.repeat(64);
const fp2 = 'b'.repeat(64);

const sampleEntry: DaemonInboxExperienceEntry = {
  id: 'exp-1',
  workspaceId: 'alpha',
  eventKinds: ['pr_attention'],
  prSignals: ['failingCi'],
  title: 'Check shard logs',
  guidance: 'Inspect failing shard logs before retrying.',
  evidenceEpisodeIds: ['ep-1'],
  status: 'active',
  createdAt: 1750000001000,
  updatedAt: 1750000002000,
};

const sampleDraft: DaemonInboxSkillDraftSummary = {
  experienceId: 'exp-1',
  slug,
  relativePath: `.qwen/skills/${slug}/SKILL.md`,
  eligible: true,
  fingerprint: fp1,
  content: `---\nname: ${slug}\ndescription: Review Inbox events.\n---\n`,
};

const sampleInstalled: DaemonInboxManagedSkillRecord = {
  workspaceId: 'alpha',
  experienceId: 'exp-1',
  slug,
  relativePath: `.qwen/skills/${slug}/SKILL.md`,
  installedAt: 1750000003000,
  contentSha256: fp1,
  actualSha256: fp1,
  driftStatus: 'clean',
  sourceStatus: 'in_sync',
  latestFingerprint: fp1,
};

function createLearningMock(
  overrides: Partial<DaemonInboxLearningClient> = {},
): DaemonInboxLearningClient {
  return {
    listInboxSkills: vi.fn().mockResolvedValue({
      workspaceId: 'alpha',
      learningEnabled: true,
      items: [],
      drafts: [sampleDraft],
    } satisfies DaemonInboxSkillsListResponse),
    installInboxSkill: vi.fn().mockResolvedValue({
      installed: true,
      skill: sampleInstalled,
    }),
    uninstallInboxSkill: vi.fn().mockResolvedValue({
      uninstalled: true,
      slug,
      workspaceId: 'alpha',
    }),
    ...overrides,
  } as unknown as DaemonInboxLearningClient;
}

function Harness({
  learning,
  entry = sampleEntry,
  workspaceIds = ['alpha'],
  onDraftConflict = vi.fn(),
  renderedActiveKeys = new Set<string>([`${entry.workspaceId}:${entry.id}`]),
}: {
  learning: DaemonInboxLearningClient;
  entry?: DaemonInboxExperienceEntry;
  workspaceIds?: string[];
  onDraftConflict?: (signal: AbortSignal) => Promise<void>;
  renderedActiveKeys?: ReadonlySet<string>;
}) {
  const state = useInboxManagedSkills(learning, workspaceIds, 0, 'sig');
  return (
    <I18nProvider language="en">
      <InboxSkillInstallControl
        learning={learning}
        entry={entry}
        state={state}
        onDraftConflict={onDraftConflict}
      />
      <InboxManagedSkillsSection
        learning={learning}
        state={state}
        renderedActiveExperienceKeys={renderedActiveKeys}
      />
    </I18nProvider>
  );
}

describe('InboxSkillInstallControl', () => {
  it('installs with two-step confirmation, restores keyboard focus on cancel, and uninstalls cleanly', async () => {
    let installedState: DaemonInboxManagedSkillRecord[] = [];
    const learning = createLearningMock({
      listInboxSkills: vi.fn().mockImplementation(async () => ({
        workspaceId: 'alpha',
        learningEnabled: true,
        items: installedState,
        drafts: [sampleDraft],
      })),
      installInboxSkill: vi.fn().mockImplementation(async () => {
        installedState = [sampleInstalled];
        return { installed: true, skill: sampleInstalled };
      }),
      uninstallInboxSkill: vi.fn().mockImplementation(async () => {
        installedState = [];
        return { uninstalled: true, slug, workspaceId: 'alpha' };
      }),
    });

    render(<Harness learning={learning} />);

    const installBtn = await screen.findByRole('button', {
      name: 'Install to workspace: Check shard logs',
    });
    expect(screen.getByText(`.qwen/skills/${slug}/SKILL.md`)).toBeTruthy();

    // Open confirm, verify focus moves to Confirm install, cancel restores focus.
    fireEvent.click(installBtn);
    const confirmInstall = await screen.findByRole('button', {
      name: 'Confirm install: Check shard logs',
    });
    await waitFor(() => {
      expect(document.activeElement).toBe(confirmInstall);
    });
    fireEvent.click(
      screen.getByRole('button', { name: 'Cancel: Check shard logs' }),
    );
    await waitFor(() => {
      expect(document.activeElement).toBe(
        screen.getByRole('button', {
          name: 'Install to workspace: Check shard logs',
        }),
      );
    });

    // Confirm install passes expectedFingerprint & confirmed: true.
    fireEvent.click(
      screen.getByRole('button', {
        name: 'Install to workspace: Check shard logs',
      }),
    );
    fireEvent.click(
      await screen.findByRole('button', {
        name: 'Confirm install: Check shard logs',
      }),
    );

    await waitFor(() => {
      expect(learning.installInboxSkill).toHaveBeenCalledWith(
        {
          workspaceId: 'alpha',
          experienceId: 'exp-1',
          confirmed: true,
          expectedFingerprint: fp1,
        },
        expect.any(AbortSignal),
      );
    });
    expect(await screen.findByText('Installed')).toBeTruthy();
    expect(screen.getByRole('status').textContent).toContain(
      'Skill installed to workspace.',
    );
    await waitFor(() => {
      expect(document.activeElement).toBe(
        screen.getByRole('button', {
          name: 'Uninstall / Rollback: Check shard logs',
        }),
      );
    });

    // Two-step clean uninstall.
    fireEvent.click(
      screen.getByRole('button', {
        name: 'Uninstall / Rollback: Check shard logs',
      }),
    );
    fireEvent.click(
      await screen.findByRole('button', {
        name: 'Confirm uninstall: Check shard logs',
      }),
    );

    await waitFor(() => {
      expect(learning.uninstallInboxSkill).toHaveBeenCalledWith(
        {
          workspaceId: 'alpha',
          slug,
          confirmed: true,
          expectedContentSha256: fp1,
        },
        expect.any(AbortSignal),
      );
    });
    const reinstallTrigger = await screen.findByRole('button', {
      name: 'Install to workspace: Check shard logs',
    });
    expect(reinstallTrigger).toBeTruthy();
    await waitFor(() => {
      expect(document.activeElement).toBe(reinstallTrigger);
    });
  });

  it('shows the fresh server content and submits its fingerprint after a conflict', async () => {
    let draft = sampleDraft;
    const refreshExperiences = vi.fn().mockResolvedValue(undefined);
    const learning = createLearningMock({
      listInboxSkills: vi.fn(async () => ({
        workspaceId: 'alpha',
        learningEnabled: true,
        items: [],
        drafts: [draft],
      })),
      installInboxSkill: vi
        .fn()
        .mockRejectedValueOnce({
          status: 409,
          body: { code: 'fingerprint_mismatch' },
        })
        .mockResolvedValue({
          installed: true,
          skill: {
            ...sampleInstalled,
            contentSha256: fp2,
            actualSha256: fp2,
            latestFingerprint: fp2,
          },
        }),
    });
    const { container } = render(
      <Harness learning={learning} onDraftConflict={refreshExperiences} />,
    );
    const start = async () =>
      fireEvent.click(
        await screen.findByRole('button', { name: /^Install to workspace/ }),
      );
    const confirm = async () => {
      await act(async () => {
        fireEvent.click(
          screen.getByRole('button', { name: /^Confirm install/ }),
        );
      });
    };
    await start();
    expect(container.querySelector('details')?.open).toBe(true);
    expect(container.querySelector('pre')?.textContent).toBe(
      sampleDraft.content,
    );
    draft = {
      ...sampleDraft,
      fingerprint: fp2,
      content: sampleDraft.content + 'Revised guidance',
    };
    await confirm();
    await screen.findByText(/Skill draft changed since preview/);
    expect(refreshExperiences).toHaveBeenCalledOnce();
    await waitFor(() =>
      expect(container.querySelector('pre')?.textContent).toBe(draft.content),
    );
    await start();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(container.querySelector('pre')?.textContent).toBe(draft.content);
    const download = screen.getByRole('link', { name: /Download draft/ });
    expect(
      decodeURIComponent(download.getAttribute('href')!.split(',')[1]!),
    ).toBe(draft.content);
    await confirm();
    expect(
      vi
        .mocked(learning.installInboxSkill)
        .mock.calls.map(([req]) => req.expectedFingerprint),
    ).toEqual([fp1, fp2]);
    await screen.findByText('Skill installed to workspace.');
  });

  it('supports updating an outdated installed skill with two-step confirmation', async () => {
    const learning = createLearningMock({
      listInboxSkills: vi.fn().mockResolvedValue({
        workspaceId: 'alpha',
        learningEnabled: true,
        items: [
          {
            ...sampleInstalled,
            sourceStatus: 'outdated',
            latestFingerprint: fp2,
          },
        ],
        drafts: [{ ...sampleDraft, fingerprint: fp2 }],
      } satisfies DaemonInboxSkillsListResponse),
    });

    render(<Harness learning={learning} />);

    expect(await screen.findByText('Draft updated')).toBeTruthy();
    fireEvent.click(
      screen.getByRole('button', {
        name: 'Update installed skill: Check shard logs',
      }),
    );
    fireEvent.click(
      await screen.findByRole('button', {
        name: 'Confirm install: Check shard logs',
      }),
    );

    await waitFor(() => {
      expect(learning.installInboxSkill).toHaveBeenCalledWith(
        {
          workspaceId: 'alpha',
          experienceId: 'exp-1',
          confirmed: true,
          expectedFingerprint: fp2,
        },
        expect.any(AbortSignal),
      );
    });
  });

  it('warns on external disk drift and requires explicit force rollback confirmation', async () => {
    const learning = createLearningMock({
      listInboxSkills: vi.fn().mockResolvedValue({
        workspaceId: 'alpha',
        learningEnabled: true,
        items: [
          {
            ...sampleInstalled,
            driftStatus: 'modified',
            actualSha256: fp2,
          },
        ],
        drafts: [sampleDraft],
      } satisfies DaemonInboxSkillsListResponse),
    });

    render(<Harness learning={learning} />);

    expect(await screen.findByText('Modified on disk')).toBeTruthy();
    expect(
      screen.getByText(/SKILL\.md was modified or removed outside Inbox/),
    ).toBeTruthy();
    expect(
      screen.queryByRole('button', { name: /Uninstall \/ Rollback/ }),
    ).toBeNull();

    fireEvent.click(
      screen.getByRole('button', {
        name: 'Force rollback: Check shard logs',
      }),
    );
    fireEvent.click(
      await screen.findByRole('button', {
        name: 'Confirm force rollback: Check shard logs',
      }),
    );

    await waitFor(() => {
      expect(learning.uninstallInboxSkill).toHaveBeenCalledWith(
        {
          workspaceId: 'alpha',
          slug,
          confirmed: true,
          expectedContentSha256: fp1,
          expectedActualSha256: fp2,
          force: true,
        },
        expect.any(AbortSignal),
      );
    });
  });

  it('invalidates pending confirmation when a refresh replaces the reviewed file', async () => {
    const learning = createLearningMock();
    const renderControl = (actualSha256?: string) => (
      <I18nProvider language="en">
        <InboxSkillInstallControl
          entry={sampleEntry}
          learning={learning}
          onDraftConflict={vi.fn()}
          state={{
            unsupported: false,
            refresh: vi.fn(),
            applyInstalled: vi.fn(),
            applyUninstalled: vi.fn(),
            byWorkspace: {
              alpha: {
                workspaceId: 'alpha',
                learningEnabled: true,
                items: [
                  { ...sampleInstalled, driftStatus: 'modified', actualSha256 },
                ],
                drafts: [sampleDraft],
              },
            },
          }}
        />
      </I18nProvider>
    );
    const { rerender } = render(renderControl(fp2));
    fireEvent.click(screen.getByRole('button', { name: /^Force rollback/ }));
    expect(screen.getByRole('button', { name: /^Confirm force/ })).toBeTruthy();
    rerender(renderControl('c'.repeat(64)));
    expect(screen.queryByRole('button', { name: /^Confirm force/ })).toBeNull();
    rerender(renderControl());
    expect(
      screen.queryByRole('button', { name: /^Force rollback/ }),
    ).toBeNull();
    expect(screen.getByText(/too large to verify/)).toBeTruthy();
    expect(learning.uninstallInboxSkill).not.toHaveBeenCalled();
  });

  it('keeps an older installation of the same experience visible for separate rollback', async () => {
    const older = {
      ...sampleInstalled,
      slug: 'inbox-turn-completed-0123456789ab',
      relativePath: '.qwen/skills/inbox-turn-completed-0123456789ab/SKILL.md',
      driftStatus: 'missing_skill',
      actualSha256: undefined,
    };
    const learning = createLearningMock({
      listInboxSkills: vi.fn().mockResolvedValue({
        workspaceId: 'alpha',
        learningEnabled: true,
        items: [sampleInstalled, older],
        drafts: [sampleDraft],
      }),
    });
    render(<Harness learning={learning} />);
    const section = within(
      await screen.findByTestId('inbox-managed-skills-section'),
    );
    expect(section.queryByText(sampleInstalled.relativePath)).toBeNull();
    fireEvent.click(section.getByRole('button', { name: /^Force rollback/ }));
    fireEvent.click(
      section.getByRole('button', { name: /^Confirm force rollback/ }),
    );
    expect(learning.uninstallInboxSkill).toHaveBeenCalledWith(
      {
        workspaceId: 'alpha',
        slug: older.slug,
        confirmed: true,
        force: true,
        expectedContentSha256: fp1,
        expectedActualSha256: null,
      },
      expect.any(AbortSignal),
    );
    await section.findByText('Managed skill uninstalled and rolled back.');
  });

  it('blocks uninstall controls when extra unmanaged files exist and hides install on server-blocked drafts', async () => {
    const learningExtra = createLearningMock({
      listInboxSkills: vi.fn().mockResolvedValue({
        workspaceId: 'alpha',
        learningEnabled: true,
        items: [{ ...sampleInstalled, driftStatus: 'extra_files' }],
        drafts: [sampleDraft],
      } satisfies DaemonInboxSkillsListResponse),
    });

    const { unmount } = render(<Harness learning={learningExtra} />);
    expect(await screen.findByText('Unmanaged files found')).toBeTruthy();
    expect(
      screen.getByText(/Extra unmanaged files or links exist/),
    ).toBeTruthy();
    expect(screen.queryByRole('button')).toBeNull();
    unmount();

    const learningBlocked = createLearningMock({
      listInboxSkills: vi.fn().mockResolvedValue({
        workspaceId: 'alpha',
        learningEnabled: true,
        items: [],
        drafts: [
          {
            experienceId: 'exp-1',
            slug,
            relativePath: `.qwen/skills/${slug}/SKILL.md`,
            eligible: false,
            blockedReason: 'sensitive_text',
          },
        ],
      } satisfies DaemonInboxSkillsListResponse),
    });

    render(<Harness learning={learningBlocked} />);
    expect(await screen.findByText(/Server blocked installation/)).toBeTruthy();
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('degrades silently on 404 from older daemons and maps 409 error codes safely without raw messages', async () => {
    const oldDaemon = createLearningMock({
      listInboxSkills: vi.fn().mockRejectedValue({ status: 404 }),
    });
    const { container, unmount } = render(<Harness learning={oldDaemon} />);
    await waitFor(() => {
      expect(oldDaemon.listInboxSkills).toHaveBeenCalledTimes(1);
    });
    expect(container.textContent).toBe('');
    unmount();

    const conflictDaemon = createLearningMock({
      installInboxSkill: vi.fn().mockRejectedValue({
        status: 409,
        body: {
          code: 'unmanaged_conflict',
          error: 'RAW_INTERNAL_PATH_/home/secret/repo',
        },
      }),
    });
    render(<Harness learning={conflictDaemon} />);
    fireEvent.click(
      await screen.findByRole('button', {
        name: 'Install to workspace: Check shard logs',
      }),
    );
    fireEvent.click(
      await screen.findByRole('button', {
        name: 'Confirm install: Check shard logs',
      }),
    );
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain(
      'Target folder is not managed by Inbox and was left untouched.',
    );
    expect(alert.textContent).not.toContain('RAW_INTERNAL_PATH');
  });

  it('surfaces orphaned or learning-disabled installed skills for explicit rollback', async () => {
    const orphanSlug = 'inbox-turn-errored-fedcba987654';
    const orphanSkill: DaemonInboxManagedSkillRecord = {
      workspaceId: 'alpha',
      experienceId: 'exp-deleted',
      slug: orphanSlug,
      relativePath: `.qwen/skills/${orphanSlug}/SKILL.md`,
      installedAt: 1750000000000,
      contentSha256: fp1,
      actualSha256: fp1,
      driftStatus: 'clean',
      sourceStatus: 'orphaned',
    };
    const learning = createLearningMock({
      listInboxSkills: vi.fn().mockResolvedValue({
        workspaceId: 'alpha',
        learningEnabled: false,
        items: [orphanSkill],
        drafts: [],
      } satisfies DaemonInboxSkillsListResponse),
      uninstallInboxSkill: vi.fn().mockResolvedValue({
        uninstalled: true,
        slug: orphanSlug,
        workspaceId: 'alpha',
      }),
    });

    render(
      <Harness learning={learning} renderedActiveKeys={new Set<string>()} />,
    );

    const section = await screen.findByTestId('inbox-managed-skills-section');
    expect(within(section).getByText('Source experience removed')).toBeTruthy();

    fireEvent.click(
      within(section).getByRole('button', {
        name: `Uninstall / Rollback: ${orphanSlug}`,
      }),
    );
    fireEvent.click(
      within(section).getByRole('button', {
        name: `Confirm uninstall: ${orphanSlug}`,
      }),
    );

    await waitFor(() => {
      expect(learning.uninstallInboxSkill).toHaveBeenCalledWith(
        {
          workspaceId: 'alpha',
          slug: orphanSlug,
          confirmed: true,
          expectedContentSha256: fp1,
        },
        expect.any(AbortSignal),
      );
    });
  });
});
