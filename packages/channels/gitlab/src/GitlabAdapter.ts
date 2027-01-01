import process from 'node:process';
import type {
  ChannelAgentBridge,
  ChannelBaseOptions,
  ChannelConfig,
  Envelope,
} from '@qwen-code/channel-base';
import {
  lowercaseGroupAllowedUsers,
  PollingChannelBase,
} from '@qwen-code/channel-base';
import { Gitlab, Users, type TodoSchema } from '@gitbeaker/rest';
import { z } from 'zod';
import {
  GITLAB_DEFAULT_BASE_URL,
  extractGitlabNoteIdFromUrl,
  normalizeGitlabBaseUrl,
  normalizeGitlabProjectPath,
  parseGitlabThreadId,
  renderGitlabTodoMetadata,
  resolveGitlabTodoTemplate,
} from './gitlab-protocol.js';
import { testBotMention, stripBotMention } from './mention.js';

interface GitlabConfig extends ChannelConfig {
  baseUrl?: string;
  action_prompt_template?: Record<string, string>;
}

interface GitlabCursor {
  lastProcessedId: number;
  initialized: boolean;
}

interface GitlabTarget {
  iid: number;
  title: string;
  isMr: boolean;
}

const cursorSchema = z.object({
  lastProcessedId: z.number(),
  initialized: z.boolean(),
});

const AUTHOR_PROFILE_TIMEOUT_MS = 3_000;
const AUTHOR_PROFILE_CACHE_LIMIT = 512;
const AUTHOR_PROFILE_CACHE_MS = 10 * 60_000;
const AUTHOR_PROFILE_RETRY_MS = 30_000;
const RESOURCE_BOT_USERNAME =
  /^(?:project|group)_[1-9]\d*_bot_(?:[0-9a-f]{16}|[0-9a-f]{32}(?:[1-9]\d*)?)$/u;

export class GitlabChannel extends PollingChannelBase<GitlabCursor> {
  private api!: InstanceType<typeof Gitlab>;
  private authorProfiles!: InstanceType<typeof Users>;
  private readonly authorBotCache = new Map<
    number,
    { bot: boolean | undefined; expiresAt: number }
  >();
  private apiHost = GITLAB_DEFAULT_BASE_URL;
  private botUsername = '';
  private descriptionCache = new Map<string, string>();
  private readonly reactions = new Map<
    string,
    {
      target: GitlabTarget;
      noteId: number;
      award?: Promise<{ awardId: number }>;
    }
  >();

  constructor(
    name: string,
    config: GitlabConfig & Record<string, unknown>,
    bridge: ChannelAgentBridge,
    options?: ChannelBaseOptions,
  ) {
    super(name, config, bridge, options);
  }

  protected createInitialCursor(): GitlabCursor {
    return { lastProcessedId: 0, initialized: false };
  }

  protected override validateCursor(parsed: unknown): GitlabCursor | null {
    const result = cursorSchema.safeParse(parsed);
    return result.success ? result.data : null;
  }

  /**
   * GitLab routing is case-insensitive, but the API reports the canonical
   * `path_with_namespace` spelling, which preserves case (for example
   * `CalcProgrammer1/OpenRGB`). Match configured groups case-insensitively so
   * an allowlist typed in any case still admits the project — and still applies
   * that project's sender policy — mirroring GitHub.
   */
  protected override normalizeGroupId(groupId: string): string {
    return normalizeGitlabProjectPath(groupId);
  }

  async connect(): Promise<void> {
    const cfg = this.config as GitlabConfig;
    this.apiHost = normalizeGitlabBaseUrl(cfg.baseUrl);

    if (
      !cfg.action_prompt_template ||
      Object.keys(cfg.action_prompt_template).length === 0
    ) {
      process.stderr.write(
        `[Channel:${this.name}] warning: action_prompt_template is not configured; no todos will be processed\n`,
      );
    }

    if (
      cfg.groupPolicy !== 'open' &&
      cfg.groupPolicy !== 'allowlist' &&
      cfg.groupPolicy !== 'pairing'
    ) {
      process.stderr.write(
        `[Channel:${this.name}] warning: groupPolicy is "${cfg.groupPolicy ?? 'disabled'}"; must be "open", "allowlist" (with the project listed), or "pairing" (after one-time group approval) for todos to be dispatched\n`,
      );
    }

    const clientOptions = {
      host: this.apiHost,
      token: cfg.token,
    };
    this.api = new Gitlab(clientOptions);
    this.authorProfiles = new Users({
      ...clientOptions,
      queryTimeout: AUTHOR_PROFILE_TIMEOUT_MS,
    });
    this.authorBotCache.clear();

    const user = await this.api.Users.showCurrentUser();
    this.botUsername = user.username;

    const allowed = (this.config.allowedUsers ?? []).map((u) =>
      u.toLowerCase(),
    );
    this.config.allowedUsers = allowed;
    this.gate.replaceAllowedUsers(allowed);
    lowercaseGroupAllowedUsers(this.config.groups);
    if (this.config.operators) {
      this.config.operators = this.config.operators.map((u) => u.toLowerCase());
    }

    this.startPollLoop();
  }

  disconnect(): void {
    this.stopPollLoop();
  }

  async sendMessage(_chatId: string, _text: string): Promise<void> {
    throw new Error(
      `[Channel:${this.name}] sendMessage requires a threadId; use sendThreadMessage`,
    );
  }

  protected override async sendThreadMessage(
    chatId: string,
    threadId: string | undefined,
    text: string,
    sourceLabel?: string,
  ): Promise<void> {
    if (!threadId) {
      throw new Error(
        `[Channel:${this.name}] sendThreadMessage requires a threadId (e.g. "issue:42" or "mr:7")`,
      );
    }
    const parsed = parseGitlabThreadId(threadId);
    if (!parsed) {
      throw new Error(
        `[Channel:${this.name}] invalid threadId format: ${threadId}`,
      );
    }
    await this.createNote(
      chatId,
      parsed.targetType,
      parsed.iid,
      this.formatMarkdownAttributedText(text, sourceLabel),
    );
  }

  protected override onPromptStart(
    chatId: string,
    _sessionId: string,
    messageId?: string,
  ): void {
    if (!messageId) return;
    const entry = this.reactions.get(messageId);
    if (!entry || entry.award) return;
    const api = entry.target.isMr
      ? this.api.MergeRequestNoteAwardEmojis
      : this.api.IssueNoteAwardEmojis;
    entry.award = api
      .award(chatId, entry.target.iid, entry.noteId, 'eyes')
      .then((r) => ({ awardId: r.id }));
    void entry.award.catch((err) => {
      entry.award = undefined;
      process.stderr.write(
        `[Channel:${this.name}] failed to acknowledge note ${entry.noteId}: ${err}\n`,
      );
    });
  }

  protected override onPromptEnd(
    chatId: string,
    _sessionId: string,
    messageId?: string,
  ): void {
    if (!messageId) return;
    const entry = this.reactions.get(messageId);
    if (!entry) return;
    this.reactions.delete(messageId);
    if (!entry.award) return;
    const api = entry.target.isMr
      ? this.api.MergeRequestNoteAwardEmojis
      : this.api.IssueNoteAwardEmojis;
    void entry.award
      .then(({ awardId }) =>
        api.remove(chatId, entry.target.iid, entry.noteId, awardId),
      )
      .catch((err) => {
        process.stderr.write(
          `[Channel:${this.name}] failed to remove acknowledgement from note ${entry.noteId}: ${err}\n`,
        );
      });
  }

  protected async pollOnce(): Promise<void> {
    const templates = (this.config as GitlabConfig).action_prompt_template;
    if (!templates || Object.keys(templates).length === 0) return;

    this.descriptionCache.clear();
    const lastId = this.cursor.lastProcessedId;

    const allTodos = (await this.api.TodoLists.all({
      state: 'pending',
    })) as TodoSchema[];

    // First poll: drain all pre-existing todos without processing them.
    if (!this.cursor.initialized) {
      if (allTodos.length > 0) {
        const maxId = allTodos.reduce((m, t) => (t.id > m ? t.id : m), 0);
        for (const t of allTodos) {
          this.api.TodoLists.done({ todoId: t.id }).catch(() => {});
        }
        this.cursor.lastProcessedId = maxId;
      }
      this.cursor.initialized = true;
      return;
    }

    const todos = allTodos
      .filter((t) => t.id > lastId)
      .sort((a, b) => a.id - b.id);

    for (const t of allTodos) {
      if (t.id <= lastId) {
        this.api.TodoLists.done({ todoId: t.id }).catch(() => {});
      }
    }

    for (const todo of todos) {
      if (
        !todo.project ||
        (todo.target_type !== 'Issue' && todo.target_type !== 'MergeRequest')
      ) {
        await this.skipTodo(todo);
        continue;
      }
      const raw = (todo.target || {}) as { iid?: number; title?: string };
      if (!raw.iid) {
        await this.skipTodo(todo);
        continue;
      }
      const target: GitlabTarget = {
        iid: raw.iid,
        title: raw.title ?? '',
        isMr: todo.target_type === 'MergeRequest',
      };

      const template = this.resolveTemplate(templates, todo.action_name);
      if (!template) {
        await this.skipTodo(todo);
        continue;
      }

      const chatId = todo.project.path_with_namespace;

      try {
        await this.processTodo(todo, target, template, chatId);
      } catch (err) {
        process.stderr.write(
          `[Channel:${this.name}] error processing todo ${todo.id}: ${err}\n`,
        );
        try {
          await this.createNote(
            chatId,
            target.isMr ? 'mr' : 'issue',
            target.iid,
            '⚠️ Failed to process this request. Please re-mention the bot to retry.',
          );
        } catch {
          // best-effort error comment
        }
      }

      this.cursor.lastProcessedId = todo.id;

      try {
        await this.api.TodoLists.done({ todoId: todo.id });
      } catch {
        // best-effort cleanup
      }
    }
  }

  private async skipTodo(todo: TodoSchema): Promise<void> {
    try {
      await this.api.TodoLists.done({ todoId: todo.id });
    } catch {
      // best-effort cleanup
    }
    this.cursor.lastProcessedId = todo.id;
  }

  private resolveTemplate(
    templates: Record<string, string>,
    actionName: string,
  ): string | undefined {
    return resolveGitlabTodoTemplate(templates, actionName);
  }

  private async isBotAuthor(author: TodoSchema['author']): Promise<boolean> {
    const eventBot = author['bot'];
    if (typeof eventBot === 'boolean') return eventBot;
    // Prefer an authoritative profile over the documented generated username.
    const generatedBot = RESOURCE_BOT_USERNAME.test(author.username);
    if (!Number.isSafeInteger(author.id) || author.id < 1) return generatedBot;

    const cached = this.authorBotCache.get(author.id);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.bot ?? generatedBot;
    }

    // Todo authors use GitLab's basic user response. The user profile supplies
    // the bot flag, and an unavailable profile must not block this Todo.
    const profile = await this.authorProfiles.show(author.id).catch(() => null);
    const confirmedBot =
      typeof profile?.bot === 'boolean' ? profile.bot : undefined;
    const bot = confirmedBot ?? cached?.bot;
    this.authorBotCache.delete(author.id);
    this.authorBotCache.set(author.id, {
      bot,
      expiresAt:
        Date.now() +
        (confirmedBot === undefined
          ? AUTHOR_PROFILE_RETRY_MS
          : AUTHOR_PROFILE_CACHE_MS),
    });
    if (this.authorBotCache.size > AUTHOR_PROFILE_CACHE_LIMIT) {
      this.authorBotCache.delete(this.authorBotCache.keys().next().value!);
    }
    return bot ?? generatedBot;
  }

  private async processTodo(
    todo: TodoSchema,
    target: GitlabTarget,
    template: string,
    chatId: string,
  ): Promise<void> {
    if (todo.author.username === this.botUsername) return;

    const targetType = target.isMr ? 'mr' : 'issue';
    const threadId = `${targetType}:${target.iid}`;
    const noteId = extractGitlabNoteIdFromUrl(todo.target_url);
    const isNoteMention = noteId !== null;
    const messageId = String(todo.id);
    const needsDescription =
      !isNoteMention || template.includes('%description%');

    let description = '';
    if (needsDescription) {
      if (isNoteMention) {
        try {
          description = await this.fetchDescription(
            chatId,
            targetType,
            target.iid,
          );
        } catch (err) {
          process.stderr.write(
            `[Channel:${this.name}] fetchDescription failed (metadata only): ${err}\n`,
          );
        }
      } else {
        description = await this.fetchDescription(
          chatId,
          targetType,
          target.iid,
        );
      }
    }

    const text = isNoteMention
      ? todo.body || ''
      : description || todo.body || '';
    if (!text) return;

    const envelope = this.buildEnvelope(
      text,
      todo.author.username,
      chatId,
      threadId,
      messageId,
      this.buildMetadata(
        template,
        todo,
        target,
        chatId,
        todo.author.username,
        String(todo.id),
        description,
      ),
      true,
    );
    if (
      (todo.action_name !== 'mentioned' &&
        todo.action_name !== 'directly_addressed') ||
      (await this.isBotAuthor(todo.author))
    ) {
      envelope.inputSource = 'automated';
    }

    if (noteId !== null) {
      this.reactions.set(messageId, {
        target,
        noteId,
      });
    }
    try {
      await this.handleInbound(envelope);
    } catch (err) {
      process.stderr.write(
        `[Channel:${this.name}] error processing todo ${todo.id}: ${err}\n`,
      );
      try {
        await this.createNote(
          chatId,
          targetType,
          target.iid,
          this.formatMarkdownAttributedText(
            '⚠️ Failed to process this request. Please re-mention the bot to retry.',
            this.getInboundErrorSourceLabel(envelope),
          ),
        );
      } catch {
        // best-effort error comment
      }
    } finally {
      this.reactions.delete(messageId);
    }
  }

  private async fetchDescription(
    chatId: string,
    targetType: string,
    iid: number,
  ): Promise<string> {
    const cacheKey = `${chatId}/${targetType}/${iid}`;
    const cached = this.descriptionCache.get(cacheKey);
    if (cached !== undefined) return cached;

    let description: string;
    if (targetType === 'mr') {
      const mr = await this.api.MergeRequests.show(chatId, iid);
      description = mr.description || '';
    } else {
      const issue = await this.api.Issues.show(iid, { projectId: chatId });
      description = issue.description || '';
    }
    this.descriptionCache.set(cacheKey, description);
    return description;
  }

  private buildEnvelope(
    rawBody: string,
    authorUsername: string,
    chatId: string,
    threadId: string,
    messageId: string,
    metadata: string,
    forceMentioned = false,
  ): Envelope {
    const isMentioned =
      forceMentioned || testBotMention(rawBody, this.botUsername);
    return {
      channelName: this.name,
      senderId: authorUsername.toLowerCase(),
      senderName: authorUsername,
      chatId,
      threadId,
      messageId,
      text: stripBotMention(rawBody, this.botUsername),
      isGroup: true,
      isMentioned,
      isReplyToBot: false,
      metadata,
    };
  }

  private buildMetadata(
    template: string,
    todo: TodoSchema,
    target: GitlabTarget,
    chatId: string,
    author: string,
    commentId: string,
    description: string,
  ): string {
    const vars: Record<string, string> = {
      project: chatId,
      project_url: `${this.apiHost}/${chatId}`,
      author,
      target_type: todo.target_type,
      iid: String(target.iid),
      title: target.title,
      description,
      todo_id: commentId,
    };
    return renderGitlabTodoMetadata(template, vars);
  }

  private async createNote(
    chatId: string,
    targetType: string,
    iid: number,
    body: string,
  ): Promise<void> {
    if (targetType === 'mr') {
      await this.api.MergeRequestNotes.create(chatId, iid, body);
    } else {
      await this.api.IssueNotes.create(chatId, iid, body);
    }
  }
}
