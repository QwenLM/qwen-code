/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  DaemonChannelInstanceSnapshot,
  DaemonChannelTypeDescriptor,
} from '@qwen-code/sdk/daemon';
import type { DaemonChannelPairingActions } from '../../daemon/workspace/types';
import { useI18n } from '../../i18n';
import { Button } from '../ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '../ui/dialog';
import { configuredPrivatePolicy } from './channel-editor-state';
import {
  isPrivateOnlyChannelType,
  isRepositoryOnlyChannelType,
} from './channel-platform';
import { ChannelPairingRequests } from './ChannelPairingRequests';

export function ChannelPairingManager({
  workspaceCwd,
  descriptor,
  instance,
  pairing,
}: {
  workspaceCwd: string;
  descriptor: DaemonChannelTypeDescriptor;
  instance: DaemonChannelInstanceSnapshot;
  pairing: DaemonChannelPairingActions;
}) {
  const { t } = useI18n();
  if (descriptor.outboundOnly) return null;
  const { name, config } = instance;
  const repositoryOnly = isRepositoryOnlyChannelType(config.type);
  const supportsPairing = (key: string) => {
    const field = descriptor.fields.find((item) => item.key === key);
    return (
      field?.kind !== 'enum' ||
      field.options.some((option) => option.value === 'pairing')
    );
  };
  const privatePairing =
    !repositoryOnly &&
    configuredPrivatePolicy(instance) === 'pairing' &&
    supportsPairing('privatePolicy');
  const groupPairing =
    !isPrivateOnlyChannelType(config.type) &&
    config.groupPolicy === 'pairing' &&
    supportsPairing('groupPolicy');
  if (!privatePairing && !groupPairing) return null;

  const title = t('channels.pairingManager.title', { name });
  const users = config['allowedUsers'];
  return (
    <Dialog key={`${workspaceCwd}\0${name}`}>
      <DialogTrigger asChild>
        <Button size="sm" variant="ghost" aria-label={title}>
          {t('channels.pairingManager.action')}
        </Button>
      </DialogTrigger>
      <DialogContent className="grid-cols-1 sm:max-w-xl">
        <DialogHeader className="pe-7 [overflow-wrap:anywhere]">
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>
            {t('channels.workspace.label')}: <bdi>{workspaceCwd}</bdi>
          </DialogDescription>
        </DialogHeader>
        <ChannelPairingRequests
          channelName={name}
          listRequests={pairing.list}
          approveRequest={pairing.approve}
          listApprovals={pairing.approvals}
          revokeApproval={pairing.revoke}
          staticAllowedUsers={
            !repositoryOnly && Array.isArray(users)
              ? users.filter((id): id is string => typeof id === 'string')
              : undefined
          }
        />
      </DialogContent>
    </Dialog>
  );
}
