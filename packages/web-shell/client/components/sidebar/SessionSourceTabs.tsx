import {
  CalendarClockIcon,
  ListTodoIcon,
  MessageCircleIcon,
} from 'lucide-react';
import { useI18n } from '../../i18n';
import { Tabs, TabsList, TabsTrigger } from '../ui/tabs';
export type SidebarSessionSource = 'default' | 'channel' | 'scheduled_task';
export function SessionSourceTabs({
  sessionSource,
  setSessionSource,
}: {
  sessionSource: SidebarSessionSource;
  setSessionSource: (source: SidebarSessionSource) => void;
}) {
  const { t } = useI18n();
  return (
    <Tabs
      className="px-2 pb-2"
      value={sessionSource}
      onValueChange={(value) => setSessionSource(value as SidebarSessionSource)}
    >
      <TabsList className="w-full" aria-label={t('sidebar.sessionSource')}>
        <TabsTrigger value="default" className="min-w-0 flex-initial">
          <ListTodoIcon />
          <span className="min-w-0 truncate">
            {t('sidebar.sessionSource.tasks')}
          </span>
        </TabsTrigger>
        <TabsTrigger value="channel" className="min-w-0 flex-initial">
          <MessageCircleIcon />
          <span className="min-w-0 truncate">
            {t('sidebar.sessionSource.channels')}
          </span>
        </TabsTrigger>
        <TabsTrigger value="scheduled_task" className="min-w-0 flex-initial">
          <CalendarClockIcon />
          <span className="min-w-0 truncate">
            {t('sidebar.sessionSource.scheduledTasks')}
          </span>
        </TabsTrigger>
      </TabsList>
    </Tabs>
  );
}
