import type { WebShellLanguage } from '../../i18n-language';

const en = {
  wrap: 'Wrap lines',
  explain: 'Draft explanation request',
  modify: 'Draft change request',
  explainPrompt: 'Explain the following SQL without executing it:',
  modifyPrompt:
    'Suggest changes to the following SQL without executing it. Ask me what to change first:',
  blocked: 'Switch to a message draft to draft a SQL request.',
};

export const sqlResultMessages: Record<WebShellLanguage, typeof en> = {
  en,
  'zh-CN': {
    wrap: '自动换行',
    explain: '起草解释请求',
    modify: '起草修改请求',
    explainPrompt: '请解释以下 SQL，不要执行：',
    modifyPrompt: '请先询问我的修改需求，再建议如何修改以下 SQL，不要执行：',
    blocked: '请先切换到普通消息草稿，再起草 SQL 请求。',
  },
  'zh-TW': {
    wrap: '自動換行',
    explain: '草擬說明請求',
    modify: '草擬修改請求',
    explainPrompt: '請說明以下 SQL，不要執行：',
    modifyPrompt: '請先詢問我的修改需求，再建議如何修改以下 SQL，不要執行：',
    blocked: '請先切換至一般訊息草稿，再草擬 SQL 請求。',
  },
  ja: {
    wrap: '折り返す',
    explain: '説明依頼の下書き',
    modify: '変更依頼の下書き',
    explainPrompt: '次の SQL を実行せずに説明してください：',
    modifyPrompt:
      'まず変更の希望を確認し、次の SQL を実行せずに変更案を提示してください：',
    blocked:
      '通常のメッセージに切り替えてから SQL の依頼を下書きしてください。',
  },
  ru: {
    wrap: 'Перенос строк',
    explain: 'Черновик запроса на пояснение',
    modify: 'Черновик запроса на изменение',
    explainPrompt: 'Объясни следующий SQL, не выполняя его:',
    modifyPrompt:
      'Сначала уточни, что изменить, затем предложи правки для следующего SQL, не выполняя его:',
    blocked: 'Перейдите к обычному сообщению, чтобы подготовить запрос по SQL.',
  },
  ar: {
    wrap: 'التفاف الأسطر',
    explain: 'مسودة طلب شرح',
    modify: 'مسودة طلب تعديل',
    explainPrompt: 'اشرح استعلام SQL التالي دون تنفيذه:',
    modifyPrompt:
      'اسألني أولاً عما أريد تغييره، ثم اقترح تعديلات على استعلام SQL التالي دون تنفيذه:',
    blocked: 'انتقل إلى مسودة رسالة عادية لصياغة طلب SQL.',
  },
};
