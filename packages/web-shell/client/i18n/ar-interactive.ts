import { WORKSPACE_HOOKS_MESSAGES_AR } from '../components/dialogs/workspace-hooks-messages.js';
import { PORTABLE_SESSION_MESSAGES_AR } from '../components/dialogs/portable-session-messages.js';
import { arPlural } from '../utils/plural.js';
import type { ArMessageValue } from './ar-transcript.js';
import { WEB_SHELL_LANGUAGES } from '../i18n-language.js';
import { OAUTH_SESSION_MESSAGES_AR } from '../components/oauth-session-messages.js';
import { REMOTE_ACCESS_APPROVAL_MESSAGES_AR } from '../components/remote-access-approval-messages.js';

/**
 * Arabic translations for interactive Web Shell surfaces (composers, panels,
 * dialogs, settings, sidebar, and management screens).
 *
 * Replaced with `./ar-interactive.transcript-stub.ts` during
 * `--mode transcript` builds so read-only `/export html` bundles stay lean.
 */
export const AR_INTERACTIVE_MESSAGES: Record<string, ArMessageValue> = {
  ...OAUTH_SESSION_MESSAGES_AR,
  ...REMOTE_ACCESS_APPROVAL_MESSAGES_AR,
  'runningCommands.history.succeeded': (v) => `نجح: ${v?.count}`,
  'runningCommands.history.failed': (v) => `فشل: ${v?.count}`,
  'runningCommands.history.cancelled': (v) => `أُلغي: ${v?.count}`,
  'runningCommands.history.unknown': (v) => `غير معروف: ${v?.count}`,
  'runningCommands.history.first': 'الانتقال إلى أول أمر فشل',
  'runningCommands.history.poll': (v) =>
    `مرات الانتظار: ${v?.waits} · عمليات الفحص: ${v?.checks}`,
  'subscription.entryTitle': 'حساب Qwen مع اشتراك',
  'subscription.entryDescription':
    'افتح Qwen Code + Agent مع باقة Plus/Pro عبر chat.qwen.ai',
  'subscription.new': 'جديد',
  'subscription.openPlansDescription': 'يفتح صفحة باقات Qwen Code في متصفحك',
  'subscription.switchProviderDescription': 'اختر مزود نماذج آخر',
  'subscription.upgradeDescription': 'افتح باقات اشتراك Qwen',
  'subscription.commandUnavailable':
    'سجّل الدخول إلى Qwen واختر نموذج اشتراك Qwen لاستخدام هذا الأمر.',
  'subscription.upgradeFailed':
    'تعذر فتح باقات اشتراك Qwen. يُرجى المحاولة مرة أخرى.',
  'subscription.signOutDescription': 'افصل هذا الجهاز عن حساب Qwen الخاص بك',
  'subscription.title': 'اشتراك Qwen',
  'subscription.waiting':
    'جارٍ فتح chat.qwen.ai في متصفحك… سجّل الدخول هناك لربط Qwen Code.',
  'subscription.browserFallback': 'إذا لم يفتح المتصفح، تفضل بزيارة:',
  'subscription.pending': 'في انتظار تسجيل الدخول…',
  'subscription.checking': 'جارٍ التحقق من اشتراكك…',
  'subscription.waitingForPurchase': 'في انتظار تفعيل اشتراكك…',
  'subscription.included': 'Qwen Code مضمّن مع Qwen Plus وPro',
  'subscription.openAuthorization': 'فتح صفحة التفويض',
  'subscription.openPlans': 'عرض الباقات',
  'subscription.checkAgain': 'إعادة محاولة الاتصال',
  'subscription.switchProvider': 'تبديل المزود',
  'subscription.useAnotherAccount': 'استخدام حساب آخر',
  'subscription.successTitle': 'تم تسجيل الدخول بنجاح',
  'subscription.successDescription': 'يمكنك الآن استخدام Qwen Code.',
  'subscription.accountLabel': 'الحساب',
  'subscription.planLabel': 'الباقة',
  'subscription.modelLabel': 'النموذج',
  'subscription.startUsing': 'ابدأ الاستخدام',
  'subscription.signOut': 'تسجيل الخروج',
  'subscription.signedOut':
    'تم تسجيل الخروج من Qwen. استخدم /auth لتسجيل الدخول مرة أخرى.',
  'subscription.signedOutLocally':
    'تم تسجيل خروجك محليًا، ولكن تعذر إبطال الجلسة البعيدة.',
  'subscription.signOutFailed':
    'تعذر تسجيل الخروج من Qwen. يُرجى المحاولة مرة أخرى.',
  'subscription.logoutNotRequired':
    'هذا الاتصال لا يتطلب /logout. استخدم /auth لتبديل مزودي النماذج.',
  'subscription.unavailable': 'اشتراك Qwen غير متوفر في هذا الإصدار.',
  'subscription.cancel': 'إلغاء',
  'subscription.connecting': 'جارٍ تحميل النماذج من المزود…',
  'subscription.refreshFailed':
    'تعذر تحديث جلسة Qwen الخاصة بك. يُرجى المحاولة مرة أخرى.',
  'subscription.credentialsFailed':
    'تعذر قراءة بيانات اعتماد Qwen أو حفظها. تحقق من أذونات الملفات المحلية ومساحة القرص.',
  'subscription.rateLimited':
    'طلبات كثيرة جدًا. يُرجى المحاولة مرة أخرى لاحقًا.',
  'subscription.networkFailed': 'فشل طلب الشبكة أو انتهت مهلتُه.',
  'subscription.modelsUnavailable':
    'تعذر تحميل النماذج. ما زال حسابك مسجل الدخول. يُرجى المحاولة مرة أخرى.',
  'subscription.connected': (v) =>
    `✓ تم تسجيل الدخول بنجاح · ${v?.['email'] ?? ''}  \n✓ الباقة الحالية: Qwen ${v?.['plan'] ?? ''}. Qwen Code جاهز.${v?.['model'] ? `  \nالنموذج: ${v['model']}. شغّل /upgrade لترقية باقتك، أو /usage لعرض الاستخدام، أو /model لتبديل النماذج.` : ''}${v?.['url'] ? `  \nإذا لم يفتح المتصفح، تفضل بزيارة:  \n${v['url']}` : ''}  \nالأوامر الشائعة: /usage   /upgrade   /model   /status   /logout`,
  'subscription.signedIn': (v) =>
    `تم تسجيل الدخول بنجاح · ${v?.['email'] ?? ''}`,
  'subscription.modelSummary': (v) =>
    `النموذج: ${v?.['model'] ?? ''}. شغّل /upgrade لترقية باقتك، أو /usage لعرض الاستخدام، أو /model لتبديل النماذج.`,
  'subscription.commonCommands':
    'الأوامر الشائعة: /usage   /upgrade   /model   /status   /logout',
  'subscription.signedInWithPlan': (v) =>
    `تم تسجيل الدخول باسم ${v?.['email'] ?? ''} (Qwen ${v?.['plan'] ?? ''})`,
  'subscription.ready': (v) =>
    `الباقة الحالية: Qwen ${v?.['plan'] ?? ''}. Qwen Code جاهز.`,
  'subscription.purchase-required': (v) =>
    `أنت مسجل الدخول بحساب ${v?.['plan'] ?? ''}، وهو لا يتضمن Qwen Code. اختر Plus أو Pro في متصفحك؛ وسيستمر Qwen Code تلقائيًا بعد الاشتراك.`,
  'remoteAccess.title': 'السماح بالاتصالات البعيدة',
  'remoteAccess.description':
    'فعّل الوصول إلى هذا الخادم دون إعادة تشغيله. تستمر الجلسات والمهام المحلية في العمل.',
  'remoteAccess.server': 'الخادم الحالي',
  'remoteAccess.loading': 'جارٍ قراءة حالة الوصول البعيد…',
  'remoteAccess.on': 'الوصول البعيد مُفعّل.',
  'remoteAccess.off':
    'الوصول البعيد متوقف. فعّله هنا عند الحاجة؛ ويعود افتراضيًا إلى الإيقاف بعد إعادة تشغيل الخادم.',
  'remoteAccess.external':
    'تمت تهيئة المستمع الأساسي خارجيًا. لا يمكن لهذا المفتاح إغلاق الوصول المفتوح عبر إعدادات بدء التشغيل أو الوكيل.',
  'remoteAccess.localOnly':
    'افتح إعدادات هذا الخادم عبر اتصاله المحلي المصرح به لإدارة الوصول البعيد.',
  'remoteAccess.unavailable':
    'لا تدعم هذه الخدمة الخلفية إعدادات الوصول البعيد.',
  'remoteAccess.network': 'واجهة الشبكة',
  'remoteAccess.noNetwork': 'لا تتوفر واجهة IPv4 خارجية على هذا الخادم.',
  'remoteAccess.address': 'عنوان الاتصال',
  'remoteAccess.reveal': 'إظهار الرمز المميز',
  'remoteAccess.hide': 'إخفاء الرمز المميز',
  'remoteAccess.copyToken': 'نسخ الرمز المميز',
  'remoteAccess.reset': 'إعادة تعيين الرمز المميز',
  'remoteAccess.resetHint':
    'يؤدي إيقاف الوصول أو إعادة تعيين الرمز المميز إلى فصل العملاء البعيدين، بينما تستمر مهام الخادم الجارية.',
  'remoteAccess.http':
    'بروتوكول HTTP غير مشفر. استخدم هذا العنوان على شبكة موثوقة فقط؛ تتطلب صفحات HTTPS نقطة نهاية HTTPS.',
  'remoteAccess.encrypted':
    'تستخدم نقطة النهاية هذه HTTPS. يجب أن يثق العميل بشهادتها.',
  'remoteAccess.advanced': 'إعدادات الاتصال المتقدمة',
  'remoteAccess.port': 'المنفذ (تركه فارغًا يستخدم منفذ الخادم الحالي)',
  'remoteAccess.origins': 'مصادر الصفحات الإضافية (واحد في كل سطر)',
  'remoteAccess.originsHint':
    'صفحات HTTP على localhost و127.0.0.1 على أي منفذ مسموح بها بالفعل. يؤدي تطبيق المصادر إلى إعادة اتصال العملاء البعيدين.',
  'remoteAccess.apply': 'تطبيق المصادر',
  'remoteAccess.copied': 'تم النسخ.',
  'remoteAccess.copyFailed': 'تعذر النسخ. أظهر القيمة وحددها لنسخها يدويًا.',
  'capacityChoice.persistenceUnconfirmed':
    'تعذر تأكيد حفظ الدور المتقطع الأخير.',
  'capacityChoice.title': 'اختر مساحة عمل لإيقافها',
  'capacityChoice.description':
    'لا تتوفر سعة ACP. اختر مساحة العمل التي تريد إيقاف جلساتها، أو ألغِ وتابع العمل.',
  'capacityChoice.warning':
    'يؤدي الإيقاف إلى مقاطعة جميع الجلسات المدرجة وأدواتها. وتبقى الملفات وتسجيل مساحة العمل والسجل المحفوظ. قد يُفقد العمل غير المحفوظ. إغلاق مربع الحوار بعد التأكيد لا يتراجع عن الإيقاف.',
  'capacityChoice.outdated':
    'تغيّرت المسودة أو الجلسة أو الخدمة الخلفية. ألغِ وأعد محاولة العملية الأصلية.',
  'capacityChoice.inProgress':
    'لا يزال الإيقاف المحدد قيد المعالجة. حدّث حالته قبل المتابعة.',
  'capacityChoice.failedUnreleased':
    'فشل الإيقاف. تبقى مساحة العمل هذه غير متاحة حتى يتم تأكيد إيقاف عملياتها القديمة. ما زالت السعة محجوزة. حدّث للتحقق من التنظيف.',
  'capacityChoice.failedUnknownCleanup':
    'فشل الإيقاف. تعذر تأكيد التنظيف. حدّث حالته قبل المتابعة.',
  'capacityChoice.workspaces': 'مساحة العمل المراد إيقافها',
  'capacityChoice.requester':
    'مساحة العمل هذه تملك العملية التي تحاول متابعتها.',
  'capacityChoice.running': 'قيد التشغيل',
  'capacityChoice.waiting': 'في انتظار ردك',
  'capacityChoice.background': 'عمل في الخلفية قيد التشغيل',
  'capacityChoice.backgroundUnknown': 'حالة العمل في الخلفية غير معروفة',
  'capacityChoice.none':
    'لا يمكن إيقاف أي مساحة عمل هنا حاليًا. راجع الأسباب أعلاه، أو أوقف العمل المستقل، أو ألغِ.',
  'capacityChoice.refresh': 'تحديث الحالة',
  'capacityChoice.continue': 'متابعة العملية الأصلية',
  'capacityChoice.confirm': 'إيقاف هذه الجلسات والمتابعة',
  'capacityChoice.stopped':
    'تم إيقاف مساحة العمل هذه لتحرير سعة ACP. استأنف هذه المحادثة عند الحاجة.',
  'capacityChoice.resume': 'استئناف المحادثة',
  'capacityChoice.blocked.stopping': 'جارٍ الإيقاف',
  'capacityChoice.blocked.not_live': 'لا يوجد ACP نشط',
  'capacityChoice.blocked.release_unavailable':
    'لا يمكن رصد تحرير العملية المملوكة',
  'capacityChoice.blocked.session_start_pending':
    'بدء تشغيل الجلسة أو استعادتها قيد التقدم',
  'capacityChoice.blocked.workspace_control_pending':
    'إدارة مساحة العمل أو عمل MCP قيد التقدم',
  'capacityChoice.blocked.session_closing':
    'إغلاق الجلسة أو إعادة تعيينها قيد التقدم',
  'capacityChoice.blocked.runtime_unavailable':
    'مساحة العمل غير متاحة أو غير موثوقة',
  'capacityChoice.blocked.special_runtime': 'مساحة عمل لغرض خاص',
  'capacityChoice.blocked.unsupported': 'إيقاف بيئة التشغيل غير مدعوم',
  'capacityChoice.blocked.activity_unknown': 'تعذر رصد النشاط',
  'capacityChoice.blocked.pendingSessionStarts': 'بدء الجلسة معلق',
  'capacityChoice.blocked.acpConnections': 'يوجد عميل ACP متصل',
  'capacityChoice.blocked.memoryTasks': 'مهمة ذاكرة قيد التشغيل',
  'capacityChoice.blocked.channelWorkers': 'عامل قناة قيد التشغيل',
  'capacityChoice.blocked.voiceSessions': 'جلسة صوتية نشطة',
  'capacityChoice.blocked.management_pending': 'إدارة مساحة العمل معلقة',
  'capacityChoice.blocked.scheduler_pending':
    'استعادة الجلسة المجدولة قيد التقدم',
  'capacityChoice.blocked.enabled_scheduled_tasks':
    'عطّل المهام المجدولة المُفعّلة أولًا',
  'capacityChoice.blocked.scheduled_tasks_unknown':
    'تعذرت قراءة المهام المجدولة',
  'capacityChoice.capacity': (v) =>
    `سعة ACP: ${v?.['used'] ?? 0} / ${v?.['limit'] ?? 0}`,
  'capacityChoice.sessions': (v) =>
    arPlural(
      v?.['count'],
      '0 جلسات محمّلة',
      'جلسة واحدة محمّلة',
      'جلستان محمّلتان',
      `${v?.['count']} جلسات محمّلة`,
      `${v?.['count']} جلسة محمّلة`,
      `${v?.['count']} جلسة محمّلة`,
    ),
  'capacityChoice.queued': (v) => `${v?.['count'] ?? 0} في قائمة الانتظار`,
  'capacityChoice.outcome': (v) =>
    `تم إغلاق ${v?.['closed'] ?? 0} جلسة؛ المتبقي ${v?.['remaining'] ?? 0}.`,
  'footnotes.citations': (v) =>
    arPlural(
      v?.['count'],
      '0 اقتباسات',
      'اقتباس واحد',
      'اقتباسان',
      `${v?.['count']} اقتباسات`,
      `${v?.['count']} اقتباسًا`,
      `${v?.['count']} اقتباس`,
    ),
  'daemon.connection.paused':
    'تعذر الوصول إلى الخدمة. تم إيقاف التحديث التلقائي مؤقتًا أثناء إعادة الاتصال.',
  'daemon.connection.offline':
    'أنت غير متصل بالإنترنت حاليًا. ستُستأنف إعادة الاتصال تلقائيًا عند عودة الشبكة.',
  'daemon.connection.authRequired':
    'فشلت مصادقة الخدمة. تحقق من بيانات اعتمادك؛ التحديث التلقائي متوقف مؤقتًا.',
  'daemon.connection.unavailable': 'تعذر الوصول إلى الخدمة.',
  'localControl.connectionRetry': 'انقطع الاتصال. أعد المحاولة لتحديث رمز QR.',
  'daemon.connection.retry': 'إعادة محاولة الاتصال',
  ...WORKSPACE_HOOKS_MESSAGES_AR,
  ...PORTABLE_SESSION_MESSAGES_AR,
  'sidebar.overview.hooksBroken': (v) =>
    `عدد الخطافات: ${v?.count ?? 0}، المعطوبة منها: ${v?.broken ?? 0}. افتح إدارة الخطافات لتعطيلها أو إصلاحها.`,
  'hooks.source.user': 'المستخدم',
  'hooks.source.project': 'المشروع',
  'hooks.source.system': 'النظام',
  'hooks.source.extensions': 'الإضافة',
  'hooks.source.session': 'الجلسة',
  'hooks.source.unknown': 'مصدر غير معروف',
  'hooksApproval.title': 'يرغب هذا المشروع في تشغيل خطافات (Hooks)',
  'hooksApproval.description':
    'تُشغّل الخطافات الموجودة في .qwen/settings.json الخاص بهذا المشروع أوامر على جهازك. وتبقى معطّلة حتى توافق على هذا التكوين بالضبط. أي تغيير في الخطافات أو ملف .env الخاص بالمشروع سيعيد طلب الموافقة.',
  'hooksApproval.scopeNote':
    'تسجّل الموافقة قرارًا لهذا المشروع فقط. إذا كانت ثقة المجلدات مفعّلة ولم يكن هذا المجلد موثوقًا، فستبقى الخطافات معطّلة حتى يُوثق المجلد.',
  'hooksApproval.approve': 'الموافقة على الخطافات',
  'hooksApproval.reject': 'إبقاؤها معطّلة',
  'hooksApproval.failed':
    'تعذر حفظ القرار. لم يتغير شيء؛ يُرجى المحاولة مرة أخرى.',
  'daemon.capacity.exhausted':
    'وصلت الخدمة إلى حد السعة المتزامنة ولا يمكنها بدء هذه الجلسة. حاول لاحقًا أو ألغِ هذه العملية.',
  'managed.title': 'الوكلاء المُدارون',
  'managed.executionMode': 'وضع التنفيذ',
  'workspace.executionDaemon': 'محلي (الخدمة الخلفية)',
  'workspace.executionManaged': 'مُدار (الوكيل المُدار)',
  'workspace.executionHint':
    'تستخدم المهام الجديدة في مساحة العمل هذه الخدمة المحددة.',
  'managed.localMode': 'محلي',
  'managed.managedMode': 'مُدار',
  'managed.sessions': 'الجلسات المُدارة',
  'managed.conversation': 'محادثة مُدارة',
  'managed.new': 'مهمة مُدارة جديدة',
  'managed.refresh': 'تحديث',
  'managed.empty': 'لا توجد مهام مُدارة بعد.',
  'managed.listLoadFailed': 'تعذر تحميل الجلسات المُدارة.',
  'managed.listRetry': 'إعادة محاولة تحميل الجلسات',
  'managed.errorDetails': (v) =>
    `HTTP ${v?.['status'] ?? ''} · ${v?.['code'] ?? ''}${v?.['requestId'] ? ` · معرف الطلب: ${v['requestId']}` : ''}`,
  'managed.todo.loadedWindow': 'من نص الجلسة المحمّل.',
  'managed.more': 'تحميل المزيد',
  'managed.titleSearch': 'البحث في عناوين الجلسات',
  'managed.titleSearchPlaceholder': 'تصفية حسب العنوان…',
  'managed.searchTruncated': 'يتم عرض أبرز النتائج. عدّل البحث لعرض المزيد.',
  'managed.prompt': 'أرسل رسالة إلى الوكيل المُدار',
  'managed.queue.title': 'الرسائل في قائمة الانتظار',
  'managed.queue.pausedTitle': 'قائمة انتظار الرسائل · متوقف مؤقتًا',
  'managed.queue.emptyPausedNotice':
    'لا توجد رسائل في قائمة الانتظار. ستبقى الرسائل الجديدة متوقفة مؤقتًا في القائمة حتى تستأنفها.',
  'managed.queue.paused': 'متوقف مؤقتًا',
  'managed.queue.resume': 'متابعة الإرسال',
  'managed.queue.resumeEmpty': 'استئناف القائمة',
  'managed.queue.edit': 'تعديل',
  'managed.queue.withdraw': 'سحب',
  'managed.queue.discard': 'تجاهل من قائمة الانتظار',
  'managed.queue.unknownDelivery':
    'التسليم غير مؤكد. يوقف التجاهل هذه الرسالة عن حجب قائمة الانتظار؛ ولا يتراجع عن أي إدخال تم استلامه بالفعل. تابع الإرسال صراحةً بعد ذلك.',
  'managed.queue.save': 'حفظ',
  'managed.queue.cancelEdit': 'إلغاء التعديل',
  'managed.queue.waiting': 'في انتظار الإدراج',
  'managed.queue.claimed': 'جارٍ التحضير للتسليم',
  'managed.queue.blocked': 'يتطلب التسليم استردادًا',
  'managed.queue.imagesIdleOnly': 'انتظر انتهاء الدور الحالي قبل إرسال الصور.',
  'managed.queue.attachmentsIdleOnly':
    'انتظر انتهاء الدور الحالي قبل إرسال المرفقات.',
  'managed.acp.attachments.imageUnsupported':
    'مرفقات الصور غير مدعومة في هذه الجلسة.',
  'managed.acp.attachments.fileUnsupported':
    'مرفقات الملفات غير مدعومة في هذه الجلسة.',
  'managed.acp.attachments.fileNotUtf8': (v) =>
    `لا يمكن إرسال مرفق الملف "${v?.['name'] ?? ''}" كنص UTF-8.`,
  'managed.queue.placeholder': 'أضف توجيهًا إلى الدور الجاري',
  'managed.runtime': 'البيئة',
  'managed.unavailable': 'الوكلاء المُدارون غير متاحين على هذه الخدمة الخلفية.',
  'managed.send': 'إرسال',
  'managed.sending': 'جارٍ الإرسال…',
  'managed.elapsed': (v) => `انقضت ${v?.['seconds'] ?? 0} ث`,
  'managed.runningHint':
    'هذا الدور قيد التشغيل. تم إيقاف إرسال رسالة أخرى مؤقتًا.',
  'managed.retry': 'إعادة محاولة نفس الطلب',
  'managed.cancel': 'إلغاء الدور',
  'managed.uncertain':
    'لم يتم تأكيد إرسال الرسالة السابقة. تعيد إعادة المحاولة استخدام الطلب نفسه ولن تُشغّله مرتين.',
  'managed.pendingElsewhere':
    'توجد لدى محادثة أخرى رسالة غير مؤكدة. عُد إليها قبل إرسال رسالة جديدة.',
  'managed.openPendingOwner': 'فتح المحادثة الأصلية',
  'managed.discard': 'تجاهل هذا الطلب',
  'managed.pendingRestoreFailed':
    'لا يمكن استعادة الطلب المعلق وقد يكون أُرسل بالفعل. تحقق من الجلسة قبل تجاهل هذا السجل المعلق.',
  'managed.pendingDiscardFailed':
    'تعذر تجاهل هذا الطلب. مساحة تخزين المتصفح غير متاحة. أعد المحاولة أو أعد تحميل الصفحة.',
  'managed.discarded': 'تم تجاهل الطلب. عادت المسودة إلى محرر الكتابة.',
  'managed.newRequired': 'ابدأ مهمة جديدة لإرسال رسالة أخرى.',
  'managed.truncated': '[تم اقتطاع التفاصيل]',
  'managed.question.title': 'أجب عن الأسئلة',
  'managed.actions.title': 'الطلبات المعلقة',
  'managed.actions.root': 'هذه الجلسة',
  'managed.actions.child': (v) => `جلسة فرعية · ${v?.['session'] ?? ''}`,
  'managed.actions.childSource': 'طلب جلسة فرعية',
  'managed.actions.question': 'سؤال',
  'managed.actions.permission': 'إذن',
  'managed.actions.expired': 'منتهي الصلاحية',
  'managed.actions.expires': (v) => `ينتهي ${v?.['time'] ?? ''}`,
  'managed.question.other': 'إجابة أخرى',
  'managed.question.expired': 'انتهت صلاحية هذا السؤال. حدّث للتحقق من الجلسة.',
  'managed.question.tooLarge':
    'اجعل كل إجابة نصية ضمن 8192 حرفًا وجميع الإجابات ضمن 32 KiB.',
  'managed.question.failed':
    'تعذر تأكيد الإجابة. أعد إرسال الإجابات نفسها أو حدّث للتحقق من حالتها.',
  'managed.question.forbidden':
    'فقط مالك الجلسة أو مشغّل مساحة العمل يمكنه الإجابة عن هذه الأسئلة.',
  'managed.approval.failed':
    'تعذر تأكيد إجابة الموافقة. أعد محاولة الخيار نفسه أو حدّث للتحقق من حالته.',
  'managed.approval.loadFailed': 'تعذر تحميل الطلبات المعلقة.',
  'managed.approval.refreshFailed': 'تعذر تحديث الطلبات المعلقة.',
  'managed.approval.retry': 'إعادة محاولة تحميل الطلبات',
  'managed.approval.forbidden':
    'فقط مالك الجلسة أو مشغّل مساحة العمل يمكنه الرد على هذه الموافقة.',
  'managed.approval.argumentsUnavailable':
    'وسائط الأداة غير متوفرة لهذه الموافقة.',
  'managed.approval.previewComplete': (v) =>
    `معاينة الإدخال: ${v?.['bytes'] ?? 0} بايت.`,
  'managed.approval.previewTruncated': (v) =>
    `تم اقتطاع معاينة الإدخال. الإدخال الكامل: ${v?.['bytes'] ?? 0} بايت.`,
  'managed.result.range': (v) =>
    `البايتات ${v?.['start'] ?? 0}–${v?.['end'] ?? 0} من ${v?.['total'] ?? 0}`,
  'managed.result.outputs': 'المخرجات',
  'managed.result.empty': 'لا توجد مخرجات منشورة بعد.',
  'managed.result.description': 'اقرأ المخرجات المحفوظة دون إعادة تشغيل الأمر.',
  'managed.result.preview': 'المعاينة المعتمدة',
  'managed.result.previewTruncated':
    'تم اقتصاص المعاينة؛ ولا يعني ذلك أن المخرجات الملتقطة غير مكتملة.',
  'managed.result.forbidden': 'المخرجات الأصلية غير متاحة لحسابك.',
  'managed.result.unavailable': 'البايتات المحفوظة غير متاحة حاليًا.',
  'managed.result.downloadUnsupported':
    'يحتاج هذا المتصفح إلى تكامل مع المضيف لحفظ التنزيل المتدفق.',
  'managed.result.previous': 'الصفحة السابقة',
  'managed.result.next': 'الصفحة التالية',
  'managed.result.expired': 'انتهت صلاحية نسخة المخرجات هذه.',
  'managed.result.changed':
    'تغيّرت نسخة المخرجات هذه. حدّث لاختيار النسخة الحالية.',
  'managed.result.reading': 'جارٍ قراءة المخرجات…',
  'managed.result.emptyStream': 'مخرجات فارغة (0 بايت)',
  'managed.result.close': 'إغلاق المخرجات',
  'managed.result.refresh': 'تحديث المخرجات',
  'managed.result.catalog.itemId': 'معرّف العنصر',
  'managed.result.catalog.turnId': 'معرّف الدور',
  'managed.result.catalog.reasonCode': 'رمز السبب',
  'managed.result.catalog.stdoutArtifact': 'أثر stdout موجود',
  'managed.result.catalog.noStdoutArtifact': 'لا يوجد أثر stdout',
  // `المخرجات` is already the panel title (`environment.artifacts`), so reuse
  // the `workflow.deliverables.title` term to keep the two headings apart.
  'managed.deliverables.groupDeliverables': (v) =>
    `مخرجات الجلسة (${v?.count ?? 0})`,
  'managed.deliverables.groupReferences': (v) => `المراجع (${v?.count ?? 0})`,
  'managed.deliverables.truncatedNotice': (v) =>
    `عرض أول ${arPlural(
      v?.count,
      '0 مخرجات',
      'مخرج واحد',
      'مخرجان',
      `${v?.count ?? 0} مخرجات`,
      `${v?.count ?? 0} مخرجًا`,
      `${v?.count ?? 0} مخرج`,
    )}؛ تم إخفاء العناصر الأقدم.`,
  'managed.deliverables.previewTooLarge':
    'يتجاوز محتوى الملف الحد الأقصى لحجم المعاينة المضمنة.',
  'managed.deliverables.noticeOversized':
    'يتجاوز محتوى الملف الحد الأقصى لحجم التنزيل؛ البيانات الوصفية فقط.',
  'managed.deliverables.noticeUnavailable':
    'محتوى المخرج غير متاح حالياً؛ البيانات الوصفية فقط.',
  'managed.deliverables.noticeManaged':
    'مخرج منطقي مُدار (بيانات وصفية فقط، لا يوجد محتوى ثنائي قابل للتنزيل).',
  'managed.deliverables.field.id': 'المعرّف',
  'managed.deliverables.field.path': 'المسار',
  'managed.deliverables.field.managedId': 'المعرّف المُدار',
  'managed.deliverables.turnHistory': 'سجل الأدوار',
  'managed.phase.created': 'تم الإنشاء',
  'managed.creationSkillsFromSettings':
    'تُضاف المهارات المفعّلة في صفحة المهارات إلى الجلسات المُدارة الجديدة. تحتفظ الجلسات الحالية بمهاراتها الأصلية.',
  'managed.creationSkillsSourceChanged':
    'تغيّر مصدر المهارات. أعد المحاولة بالمصدر المحدد.',
  'managed.creationSkillsUnavailable':
    'تعذر تحميل المهارات المفعّلة لهذه الجلسة المُدارة.',
  'managed.workspaceCreateTitle': 'إنشاء جلسة مساحة عمل',
  'managed.workspaceLabel': 'مساحة العمل',
  'managed.modelPreset': 'النموذج / الإعداد المسبق للوكيل',
  'managed.modelDefault': 'النموذج الافتراضي للخادم',
  'managed.modelPinned':
    'اختر النموذج الأولي والإعداد المسبق للوكيل. يمكن للمحادثات المدعومة تغيير النموذج أثناء الخمول.',
  'managed.workspaceChoose': 'اختر مساحة عمل',
  'managed.workspaceDirectory': 'المسار النسبي',
  'managed.workspaceWorkingDirectory': 'دليل العمل',
  'managed.workspaceWorkingDirectoryDescription':
    'اختر مكان بدء هذه الجلسة داخل مساحة العمل. استخدم . لجذر مساحة العمل.',
  'managed.cwd.path': 'دليل نسبي إلى جذر مساحة العمل',
  'managed.workspaceCreate': 'إنشاء جلسة',
  'managed.workspaceBound': 'مساحة العمل المرتبطة',
  'managed.workspaceExecutionUnavailable':
    'مساحة العمل مرتبطة. لا يمكنك إرسال رسائل في هذه الجلسة.',
  'managed.workspaceSharedFiles':
    'تتشارك الجلسات في مساحة العمل نفسها الملفات. يُتحقق من توفر الدليل قبل التنفيذ.',
  'send.commandCase': 'استخدم ‎/send بأحرف صغيرة.',
  'send.managedNewOnly':
    'ابدأ جلسة مُدارة جديدة من جلسة محلية من دون ‎--daemon أو ‎--session-id.',
  'send.managedUnavailable':
    'لا توجد مساحة عمل مُدارة مطابقة يمكن بدء جلسة فيها.',
  'send.managedInvalid':
    'استخدم محدد managed:<workspaceId> صالحًا بأحرف صغيرة.',
  'managed.workspaceEmpty': 'لا تتوفر مساحات عمل قابلة للقراءة.',
  'managed.newWorkspaceTitle': 'مساحة عمل جديدة',
  'managed.modelFixed':
    'النموذج ثابت لهذه المهمة. ابدأ مهمة جديدة لاختيار نموذج آخر.',
  'managed.approvalChange.loading': 'جارٍ تحميل سياسات الموافقة…',
  'managed.approvalChange.optionsError': 'تعذر تحميل سياسات الموافقة.',
  'managed.approvalChange.reload': 'إعادة تحميل السياسات',
  'managed.approvalChange.nextTurn':
    'تُطبّق تغييرات سياسة الموافقة على الدور التالي.',
  'managed.approvalChange.live':
    'تُطبّق تغييرات سياسة الموافقة على استدعاءات الأدوات اللاحقة في هذا الدور.',
  'managed.approvalChange.changing': 'جارٍ تغيير سياسة الموافقة…',
  'managed.approvalChange.unconfirmed':
    'تغيير الموافقة غير مؤكد. واصل تأكيد الطلب الأصلي.',
  'managed.approvalChange.confirm': 'متابعة التأكيد',
  'managed.approvalChange.busy':
    'أنهِ الدور الحالي أو الاسترداد قبل تغيير سياسة الموافقة.',
  'managed.approvalChange.storage':
    'تخزين جلسة المتصفح غير متاح. لم يُرسل تغيير الموافقة.',
  'managed.approvalChange.conflict':
    'تغيّرت سياسة الموافقة في مكان آخر. راجع التحديد الحالي.',
  'managed.approvalChange.failed':
    'رُفض تغيير الموافقة. راجع السياسات المتاحة.',
  'managed.permissionRules.title': 'قواعد الأذونات',
  'managed.permissionRules.description':
    'تنتمي القواعد إلى هذه المحادثة. عدّلها أثناء الخمول. للرفض الأولوية، ويتطلب السؤال الصريح موافقتك دائمًا، حتى في وضع YOLO.',
  'managed.permissionRules.syntax':
    'قاعدة واحدة في كل سطر: Read أو Bash(git status*) أو WebFetch(domain:example.com) أو mcp__server__tool. قواعد المسارات غير مدعومة. حتى 64 في السماح و32 في كل من السؤال والرفض و64 إجمالًا.',
  'managed.permissionRules.allow': 'سماح',
  'managed.permissionRules.ask': 'السؤال كل مرة',
  'managed.permissionRules.deny': 'رفض',
  'managed.permissionRules.invalid':
    'تحقق من صيغة القواعد والتكرار والحدود: 512 بايت UTF-8 لكل قاعدة و8 KiB إجمالًا.',
  'managed.permissionRules.clear': 'مسح القواعد',
  'managed.permissionRules.save': 'حفظ القواعد',
  'managed.model.loading': 'جارٍ تحميل النماذج المتاحة…',
  'managed.model.optionsError': 'تعذر تحميل النماذج المتاحة.',
  'managed.model.reload': 'إعادة تحميل النماذج',
  'managed.model.nextTurn':
    'تستخدم رسالتك التالية النموذج المحدد. تحتفظ المهمة الجارية بنموذجها؛ ويُحتفظ بسجل المحادثة.',
  'managed.model.changing': 'جارٍ تغيير النموذج…',
  'managed.model.busy':
    'تغييرات النموذج غير متاحة مؤقتًا لهذه الجلسة. حاول مرة أخرى بعد قليل.',
  'managed.model.conflict':
    'تغيّر النموذج. راجع التحديد الحالي وحاول مرة أخرى.',
  'managed.model.failed':
    'تعذر تغيير النموذج. تحقق من التحديد الحالي وحاول مرة أخرى.',
  'managed.approvalOptionsLoading': 'جارٍ تحميل أوضاع الموافقة…',
  'managed.approvalOptionsLoadFailed': 'تعذر تحميل أوضاع الموافقة.',
  'managed.approvalOptionsInvalid': 'أعادت الخدمة أوضاع موافقة غير مدعومة.',
  'managed.approvalFixed': 'لا تدعم هذه الجلسة تغيير سياسة الموافقة.',
  'managed.newWorkspaceDescription':
    'اختر دليل مشروع قائمًا، أو سمِّ مساحة عمل فارغة جديدة.',
  'managed.workspaceDirectoryRoot': 'الأدلة المصرح بها',
  'managed.localDirectoryHint':
    'اختر مشروعًا قائمًا على هذا الكمبيوتر. يتم إعداد مساحة العمل تلقائيًا.',
  'managed.workspaceDirectoryHint':
    'اختر مشروعًا قائمًا على مضيف التنفيذ ضمن هذا الجذر المصرح به.',
  'managed.workspaceChooseDirectory': 'اختر دليلًا قائمًا',
  'managed.workspaceDirectoryScope': 'اختر دليلًا داخل الجذر المحدد.',
  'managed.newWorkspaceName': 'اسم مساحة العمل',
  'managed.newWorkspaceNameInvalid':
    'استخدم اسمًا من 1–128 حرفًا دون أحرف تحكم.',
  'managed.newWorkspaceCreate': 'إنشاء مساحة عمل',
  'managed.newWorkspaceCreating': 'جارٍ إنشاء مساحة العمل…',
  'managed.newWorkspaceUncertain':
    'لم يُؤكد الإنشاء بعد. أعد المحاولة للتحقق من مساحة العمل نفسها، أو تخلَّ عن التأكيد المحلي للبدء من جديد. لا يحذف التخلي مساحة عمل قد تكون أُنشئت بالفعل.',
  'managed.newWorkspaceResume': 'استئناف إنشاء مساحة العمل',
  'managed.newWorkspaceClose': 'إغلاق',
  'managed.workspaceUnsupported': 'لا تدعم هذه الخدمة ربط مساحة العمل.',
  'managed.workspacePermission': 'ليس لديك إذن لاكتشاف مساحات العمل.',
  'managed.workspaceLoadFailed': 'تعذر تحميل مساحات العمل.',
  'managed.workspaceStorageUnavailable':
    'تخزين جلسة المتصفح غير متاح. لا يمكن بدء الإنشاء بأمان.',
  'managed.workspaceUncertain':
    'الإنشاء غير مؤكد. أعد محاولة الطلب المحفوظ أو اقرأ الجلسة المحفوظة.',
  'managed.workspaceRetryRead': 'إعادة محاولة قراءة الجلسة',
  'managed.workspaceSessionId': 'معرّف الجلسة',
  'managed.workspaceProtocolError': (v) =>
    `تم إنشاء الجلسة ${v?.['sessionId'] ?? ''}، ولكن تعذر تأكيد ربطها بمساحة العمل.`,
  'managed.workspaceAbandon': 'التخلي عن التأكيد المحلي',
  'managed.workspaceAbandonWarning':
    'قد لا تزال الجلسة الفارغة الأصلية موجودة. لا يؤدي التخلي عن هذا السجل إلى حذفها.',
  'managed.workspaceAbandonInputWarning':
    'قد توجد بالفعل جلسة بهذا الإدخال أو تكون قيد التشغيل. لا يلغي التخلي عن هذا السجل تشغيلها. إعادة إرسالها يبدأ طلبًا جديدًا وقد يكرر آثارها.',
  'managed.workspaceSwitchTitle': 'تبديل مساحة العمل؟',
  'managed.workspaceSwitchDescription':
    'يؤدي التبديل إلى إعادة تعيين الدليل النسبي إلى جذر مساحة العمل.',
  'managed.workspaceKeep': 'إبقاء التحديد',
  'managed.workspaceSwitch': 'تبديل',
  'managed.phase.admitted': 'مقبول',
  'managed.phase.runtime_starting': 'جارٍ تحضير البيئة',
  'managed.phase.agent_running': 'جارٍ التفكير / الرد',
  'managed.phase.waiting_runtime': 'في انتظار البيئة',
  'managed.phase.tool_running': 'جارٍ تنفيذ الأداة',
  'managed.phase.cancelling': 'جارٍ الإلغاء',
  'managed.phase.completed': 'مكتمل',
  'managed.phase.failed': 'فشل',
  'managed.phase.cancelled': 'ملغى',
  'managed.runtime.unknown': 'غير معروف',
  'managed.runtime.starting': 'قيد التحضير',
  'managed.runtime.ready': 'جاهز',
  'managed.runtime.failed': 'فشل التحضير',
  'git.currentBranch': (v) => `فرع Git الحالي: ${v?.['branch'] ?? ''}`,
  'git.detached': 'HEAD منفصل',
  'git.clean': 'شجرة العمل نظيفة',
  'git.operation.merge': 'جارٍ الدمج',
  'git.operation.rebase': 'جارٍ إعادة الأساس',
  'git.operation.cherry-pick': 'جارٍ الانتقاء',
  'git.operation.revert': 'جارٍ التراجع',
  'git.operation.bisect': 'جارٍ البحث الثنائي',
  'git.conflicted': (v) => `${v?.['count'] ?? 0} متعارض`,
  'git.staged': (v) => `${v?.['count'] ?? 0} مُجهّز`,
  'git.unstaged': (v) => `${v?.['count'] ?? 0} معدّل`,
  'git.untracked': (v) => `${v?.['count'] ?? 0} غير متتبّع`,
  'git.ahead': (v) => `${v?.['count'] ?? 0} متقدّم`,
  'git.behind': (v) => `${v?.['count'] ?? 0} متأخر`,
  'git.stash': (v) => `${v?.['count'] ?? 0} مخبّأ`,
  'branchPicker.label': 'Git',
  'branchPicker.search': 'ابحث عن الفروع والإجراءات',
  'branchPicker.loading': 'جارٍ تحميل الفروع…',
  'branchPicker.noBranches': 'لا توجد فروع',
  'branchPicker.noTags': 'لا توجد وسوم',
  'branchPicker.action.pull': 'تحديث المشروع',
  'branchPicker.action.push': 'دفع (Push)',
  'branchPicker.action.commit': 'إيداع (Commit)',
  'branchPicker.action.newBranch': 'فرع جديد…',
  'branchPicker.action.checkoutRef': 'التحويل إلى وسم أو مراجعة…',
  'branchPicker.action.viewChanges': 'عرض التغييرات',
  'branchPicker.action.worktrees': 'أشجار العمل…',
  'branchPicker.action.history': 'السجل',
  'branchPicker.newBranchPlaceholder': 'اسم الفرع',
  'branchPicker.invalidBranchName':
    'اسم فرع غير صالح — تجنّب المسافات و~ و^ و: و? * و- في البداية',
  'branchPicker.checkoutRefPlaceholder': 'اسم الوسم أو تجزئة الإيداع (SHA)',
  'branchPicker.section.recent': 'الأحدث',
  'branchPicker.section.local': 'محلي',
  'branchPicker.section.remote': 'بعيد',
  'branchPicker.section.tags': 'الوسوم',
  'branchPicker.checkedOut': (v) => `تم التحويل إلى ${v?.['branch'] ?? ''}`,
  'branchPicker.createdBranch': (v) => `تم إنشاء الفرع ${v?.['branch'] ?? ''}`,
  'branchPicker.pushSuccess': 'تم الدفع بنجاح',
  'branchPicker.pullSuccess': 'تم التحديث بنجاح',
  'branchPicker.pullBlocked': 'توقّف التحديث بسبب تغييرات غير مودَعة',
  'branchPicker.pullStash': 'تخبئة التغييرات والتحديث',
  'branchPicker.pullDiscard': 'تجاهل التغييرات والتحديث…',
  'branchPicker.pullDiscardConfirm':
    'تجاهل جميع التغييرات غير المودَعة (بما في ذلك الملفات غير المتتبّعة)؟ لا يمكن التراجع عن هذا.',
  'branchPicker.pullDiscardGo': 'تجاهل وتحديث',
  'branchPicker.pullStashConflict': (v) =>
    `تم التحديث، ولكن فشلت استعادة تغييراتك المخبّأة. ما زالت محفوظة في مدخل stash ${String(v?.['sha'] ?? '').slice(0, 12) || '(راجع git stash list)'} — عالج علامات التعارض، ثم استعدها يدويًا.`,
  'branchPicker.cancel': 'إلغاء',
  'branchPicker.hint.upToDate': 'مُحدّث',
  'branchPicker.hint.noUpstream': 'لا يوجد فرع منبع',
  'branchPicker.hint.upstreamGone': 'فرع المنبع محذوف',
  'branchPicker.hint.behindDirty': (v) =>
    `↓${v?.['count'] ?? 0} · تغييرات غير مودَعة`,
  'branchPicker.hint.setsUpstream': 'يعيّن فرع المنبع عند الدفع',
  'branchPicker.hint.createsPushBranch': (v) => `ينشئ ${v?.['target'] ?? ''}`,
  'branchPicker.hint.aheadBehind': (v) =>
    `↑${v?.['ahead'] ?? 0} ↓${v?.['behind'] ?? 0} · متفرّع`,
  'branchPicker.hint.nothingToPush': 'لا شيء للدفع',
  'branchPicker.hint.noChanges': 'لا توجد تغييرات',
  'branchPicker.hint.changes': (v) =>
    arPlural(
      v?.['count'],
      '0 تغييرات',
      'تغيير واحد',
      'تغييران',
      `${v?.['count']} تغييرات`,
      `${v?.['count']} تغييرًا`,
      `${v?.['count']} تغيير`,
    ),
  'branchPicker.hint.changesUntracked': (v) =>
    `${arPlural(v?.['count'], '0 تغييرات', 'تغيير واحد', 'تغييران', `${v?.['count']} تغييرات`, `${v?.['count']} تغييرًا`, `${v?.['count']} تغيير`)} (${v?.['untracked'] ?? 0} غير متتبّع)`,
  'branchPicker.action.manageRemotes': 'إدارة المستودعات البعيدة…',
  'branchPicker.remotes.title': 'المستودعات البعيدة',
  'branchPicker.remotes.back': 'العودة إلى الفروع',
  'branchPicker.remotes.loading': 'جارٍ تحميل المستودعات البعيدة…',
  'branchPicker.remotes.empty': 'لا توجد مستودعات بعيدة مُعدّة',
  'branchPicker.remotes.noMatches': 'لا تطابق أي مستودعات بعيدة البحث',
  'branchPicker.remotes.namePlaceholder': 'اسم المستودع البعيد',
  'branchPicker.remotes.urlPlaceholder': 'رابط المستودع البعيد',
  'branchPicker.remotes.add': 'إضافة',
  'branchPicker.remotes.remove': (v) => `إزالة ${v?.['name'] ?? ''}`,
  'branchPicker.remotes.removeConfirm': 'تأكيد',
  'branchPicker.remotes.removeConfirmFor': (v) =>
    `تأكيد إزالة ${v?.['name'] ?? ''}${v?.['extras'] ? ` (${v['extras']})` : ''}`,
  'branchPicker.remotes.invisibleName': '(اسم غير مرئي)',
  'branchPicker.remotes.hiddenChars': '(أحرف مخفية)',
  'branchPicker.remotes.lookalikeName': '(اسم متشابه شكليًا)',
  'branchPicker.remotes.searchPlaceholder': 'البحث في المستودعات البعيدة',
  'branchPicker.remotes.urlTooltipFetch': (v) => `fetch: ${v?.['url'] ?? ''}`,
  'branchPicker.remotes.urlTooltipPush': (v) => `push: ${v?.['url'] ?? ''}`,
  'branchPicker.remotes.promisor': 'استنساخ جزئي',
  'branchPicker.remotes.partialClone': (v) =>
    `استنساخ جزئي (${v?.['filter'] ?? ''})`,
  'branchPicker.remotes.customRefspec': 'محدد مراجع مخصص (refspec)',
  'branchPicker.remotes.extraUrls': (v) =>
    `+${arPlural(v?.['count'], '0 روابط', 'رابط واحد', 'رابطان', `${v?.['count']} روابط`, `${v?.['count']} رابطًا`, `${v?.['count']} رابط`)}`,
  'branchPicker.remotes.otherSettings': (v) =>
    arPlural(
      v?.['count'],
      '0 إعدادات أخرى',
      'إعداد آخر واحد',
      'إعدادان آخران',
      `${v?.['count']} إعدادات أخرى`,
      `${v?.['count']} إعدادًا آخر`,
      `${v?.['count']} إعداد آخر`,
    ),
  'branchPicker.remotes.added': (v) =>
    `تمت إضافة المستودع البعيد ${v?.['name'] ?? ''}`,
  'branchPicker.remotes.removed': (v) =>
    `تمت إزالة المستودع البعيد ${v?.['name'] ?? ''}`,
  'branchPicker.remotes.invalidInput':
    'أدخل اسم المستودع البعيد ورابطه (دون - في البداية)',
  'gitCommit.title': 'إيداع (Commit)',
  'gitCommit.messagePlaceholder': 'رسالة الإيداع (⌘/Ctrl+Enter للإيداع)',
  'gitCommit.generating': 'جارٍ توليد رسالة الإيداع…',
  'gitCommit.genFailed': 'فشل التوليد التلقائي — اكتب رسالتك',
  'gitCommit.prLogUnavailable': 'تعذر تحميل الإيداعات لفرع الأساس المحدد.',
  'gitCommit.prPushFirst': 'ادفع فرعك إلى مستودع بعيد قبل إنشاء طلب سحب.',
  'gitCommit.commit': 'إيداع',
  'gitCommit.commitAndPush': 'إيداع ودفع',
  'gitCommit.createPr': 'إنشاء طلب سحب',
  'gitCommit.prTitlePlaceholder': 'عنوان طلب السحب',
  'gitCommit.prBodyPlaceholder': 'الوصف (اختياري)',
  'gitCommit.prEdit': 'تحرير',
  'gitCommit.prPreview': 'معاينة',
  'gitCommit.prSubmit': 'إنشاء',
  'gitCommit.prCreated': (v) => `تم إنشاء طلب السحب #${v?.['number'] ?? ''}`,
  'gitCommit.commitSuccess': (v) => `تم الإيداع ${v?.['sha'] ?? ''}`,
  'gitCommit.commitPushSuccess': (v) => `تم الإيداع والدفع ${v?.['sha'] ?? ''}`,
  'gitCommit.commitSuccessPushFailed': (v) =>
    `تم الإيداع ${v?.['sha'] ?? ''} — فشل الدفع: ${v?.['error'] ?? 'غير معروف'}`,
  'branchSelect.baseBranch': 'فرع الأساس',
  'branchSelect.search': 'البحث في الفروع…',
  'branchSelect.loading': 'جارٍ التحميل…',
  'branchSelect.noMatches': 'لا توجد نتائج مطابقة',
  'branchSelect.error': 'فشل تحميل الفروع',
  'branchSelect.retry': 'إعادة المحاولة',
  'branchSelect.local': 'محلي',
  'gitDiff.title': 'التغييرات',
  'gitDiff.summary': (v) =>
    `${v?.['count'] ?? 0} ملفات · +${v?.['added'] ?? 0} −${v?.['removed'] ?? 0}`,
  'gitDiff.loading': 'جارٍ تحميل التغييرات…',
  'gitDiff.empty': 'لا توجد تغييرات في شجرة العمل',
  'gitDiff.unavailable': 'Git غير متوفر لمساحة العمل هذه',
  'gitDiff.error': 'فشل تحميل التغييرات',
  'gitDiff.binary': 'ثنائي',
  'gitDiff.untracked': 'غير متتبّع',
  'gitDiff.deleted': 'محذوف',
  'gitDiff.noDiff': 'لا توجد تغييرات للعرض',
  'gitDiff.fileError': 'فشل تحميل هذا الفرق',
  'gitDiff.truncated': 'تم اقتطاع الفرق — الملف كبير جدًا للعرض كاملًا',
  'gitDiff.hidden': (v) => `${v?.['count'] ?? 0} ملفات إضافية غير معروضة`,
  'gitDiff.expand': (v) => `عرض التغييرات للملف ${v?.['path'] ?? 'الملف'}`,
  'gitDiff.collapse': (v) => `إخفاء التغييرات للملف ${v?.['path'] ?? 'الملف'}`,
  'gitMode.title': 'وضع Git',
  'gitMode.current': 'الفرع الحالي',
  'gitMode.currentDesc': (v) => `طوّر مباشرة على ${v?.['branch'] ?? 'main'}`,
  'gitMode.branch': 'فرع جديد',
  'gitMode.branchDesc': (v) =>
    `أنشئ فرعًا جديدًا من ${v?.['branch'] ?? 'main'}`,
  'gitMode.branchPlaceholder': 'feat/my-feature',
  'gitMode.branchLabel': 'اسم الفرع',
  'gitMode.branchConflictWarning':
    'جلسة فرع واحدة فقط لكل مساحة عمل في المرة الواحدة',
  'gitMode.branchHint': 'ينقل دليل العمل إلى فرع جديد',
  'gitMode.branchInvalidName': 'اسم فرع غير صالح',
  'gitMode.worktree': 'شجرة عمل (Worktree)',
  'gitMode.worktreeDesc': 'ينشئ نسخة معزولة عند إرسال رسالتك الأولى',
  'gitMode.confirmBranch': 'إنشاء فرع',
  'gitMode.worktreeBaseRefLabel': 'المرجع الأساسي',
  'gitMode.worktreeBaseRefPlaceholder': 'origin/main',
  'gitMode.worktreeHint':
    'اترك المرجع فارغًا للاختيار التلقائي أو أدخل HEAD لاستخدام الالتزام الحالي. اترك الفرع فارغًا للبقاء في وضع منفصل.',
  'gitMode.confirmWorktree': 'إنشاء worktree',
  'gitMode.resetToCurrent': 'إعادة التعيين إلى الفرع الحالي',
  'gitLog.title': 'السجل',
  'gitLog.subtitle': (v) => `${v?.['count'] ?? 0} إيداعات`,
  'gitLog.loading': 'جارٍ تحميل السجل…',
  'gitLog.empty': 'لا توجد إيداعات بعد',
  'gitLog.unavailable': 'Git غير متوفر لمساحة العمل هذه',
  'gitLog.error': 'فشل تحميل السجل',
  'gitLog.loadMore': 'تحميل المزيد',
  'gitLog.loadingMore': 'جارٍ التحميل…',
  'gitLog.files': (v) =>
    `${v?.['count'] ?? 0} ملفات · +${v?.['added'] ?? 0} −${v?.['removed'] ?? 0}`,
  'gitLog.detailError': 'فشل تحميل تفاصيل الإيداع',
  'gitLog.hidden': (v) => `${v?.['count'] ?? 0} ملفات إضافية غير معروضة`,
  'gitLog.copySha': (v) => `نسخ الإيداع ${v?.['sha'] ?? ''}`,
  'gitLog.allBranches': 'جميع الفروع',
  'gitLog.search': 'ابحث في الرسالة أو المؤلف أو التجزئة',
  'gitLog.noMatches': 'لا توجد إيداعات مطابقة',
  'gitWorktrees.title': 'أشجار العمل',
  'gitWorktrees.subtitle': (v) => `${v?.['count'] ?? 0} أشجار عمل`,
  'gitWorktrees.loading': 'جارٍ تحميل أشجار العمل…',
  'gitWorktrees.error': 'فشل تحميل أشجار العمل',
  'gitWorktrees.unavailable': 'Git غير متوفر لمساحة العمل هذه',
  'gitWorktrees.empty': 'لا توجد أشجار عمل',
  'gitWorktrees.noMatches': 'لا توجد أشجار عمل مطابقة',
  'gitWorktrees.newSession': 'جلسة شجرة عمل جديدة…',
  'gitWorktrees.main': 'رئيسي',
  'gitWorktrees.current': 'مساحة العمل هذه',
  'gitWorktrees.detached': 'HEAD منفصل',
  'gitWorktrees.bare': 'مجرد (bare)',
  'gitWorktrees.locked': 'مقفل',
  'gitWorktrees.prunable': 'قديم',
  'gitWorktrees.clean': 'نظيفة',
  'gitWorktrees.dirty': (v) => `${v?.['count'] ?? 0} تغيير`,
  'gitWorktrees.statusError': 'الحالة غير متاحة',
  'gitWorktrees.remove': 'إزالة',
  'gitWorktrees.removeLabel': (v) => `إزالة شجرة العمل ${v?.['name'] ?? ''}`,
  'gitWorktrees.removing': 'جارٍ الإزالة…',
  'gitWorktrees.cancel': 'إلغاء',
  'gitWorktrees.confirm':
    'إزالة شجرة العمل هذه؟ يُحذف دليلها من القرص مع الإبقاء على الفرع.',
  'gitWorktrees.confirmStale':
    'إزالة هذا المدخل القديم؟ سيتوقف Git عن تتبّع أشجار العمل التي لم يعد يعثر عليها. يبقى ما تبقى في دليلها، بينما تُحذف سجلات التتبع لدى Git.',
  'gitWorktrees.confirmDetached':
    'إزالة شجرة العمل هذه؟ يُحذف دليلها من القرص. وبما أنها على HEAD منفصل فلا يوجد فرع للإبقاء عليه.',
  'gitWorktrees.blockedDirty': (v) =>
    `سيتم تجاهل ${v?.['count'] ?? 0} تغييرات غير مودَعة.`,
  'gitWorktrees.blockedInUse': (v) =>
    `ستفقد ${v?.['count'] ?? 0} جلسات جارية نسخة العمل الخاصة بها.`,
  'gitWorktrees.blockedInUseUnknown': (v) =>
    `تعذرت معرفة مكان عمل ${v?.['count'] ?? 0} جلسات جارية. أي جلسة تعمل هنا ستفقد نسخة العمل الخاصة بها.`,
  'gitWorktrees.blockedUnknown':
    'تعذر فحص شجرة العمل بحثًا عن تغييرات غير مودَعة، وأي تغييرات موجودة هناك سيتم تجاهلها.',
  'gitWorktrees.blockedOperation': (v) =>
    `ستُفقد عملية ${v?.['operation'] ?? 'git'} غير مكتملة.`,
  'gitWorktrees.blockedUnmerged': (v) =>
    `لا يحتفظ أي فرع بالإيداعات هنا؛ سيُترك ${String(v?.['head'] ?? '').slice(0, 7)} ليجمعه Git لاحقًا.`,
  'gitWorktrees.blockedLocked': (v) =>
    v?.['reason']
      ? `شجرة العمل هذه مقفلة: ${v['reason']}`
      : 'شجرة العمل هذه مقفلة.',
  'gitWorktrees.blockedRefused': 'رفض Git إزالة شجرة العمل هذه.',
  'gitWorktrees.blockedWorkspaceHere': (v) =>
    v?.['name']
      ? `تقع مساحة العمل ${v['name']} داخل شجرة العمل هذه، لذا فإن إزالتها ستزيل مساحة العمل أيضًا. أزل مساحة العمل أولًا.`
      : 'تقع مساحة عمل مسجّلة داخل شجرة العمل هذه، لذا فإن إزالتها ستزيل مساحة العمل أيضًا. أزل مساحة العمل أولًا.',
  'gitWorktrees.blockedSubmodules':
    'تحتفظ وحدة فرعية (submodule) في شجرة العمل هذه بمستودع خاص بها، وإزالة شجرة العمل تحذف ذلك المستودع أيضًا.',
  'gitWorktrees.blockedSubmodulesUnknown':
    'تعذر التحقق مما إذا كانت وحدة فرعية في شجرة العمل هذه تحتفظ بمستودع خاص بها. وإذا وجد فستحذفه إزالة شجرة العمل أيضًا.',
  'gitWorktrees.refreshFailed': 'تعذر تحديث القائمة، لذا قد تكون قديمة.',
  'gitWorktrees.removeAnyway': 'الإزالة على أي حال',
  'gitWorktrees.removeFailed': 'فشلت إزالة شجرة العمل',
  'gitWorktrees.keptDirectory': (v) =>
    `لم يعد Git يتتبّع ${v?.['name'] ?? ''}، ولكن دليله ما زال موجودًا على القرص.`,
  'gitWorktrees.refusedElsewhere': (v) =>
    v?.['reason']
      ? `تم رفض إزالة ${v?.['name'] ?? ''} أثناء عرضك لموضع آخر: ${v['reason']}`
      : `تم رفض إزالة ${v?.['name'] ?? ''} أثناء عرضك لموضع آخر.`,
  'githubPrs.title': 'طلبات السحب',
  'githubPrs.subtitle': (v) => `${v?.['count'] ?? 0} مفتوح`,
  'githubPrs.loading': 'جارٍ تحميل طلبات السحب…',
  'githubPrs.empty': 'لا توجد طلبات سحب مفتوحة',
  'githubPrs.unavailable': 'مساحة العمل هذه ليست مستودع git',
  'githubPrs.error': 'فشل تحميل طلبات السحب',
  'githubPrs.cliUnavailable':
    'أداة GitHub CLI (gh) غير مثبّتة على مضيف الخدمة الخلفية.\nثبّتها وشغّل `gh auth login`، ثم حاول مرة أخرى.',
  'githubPrs.reviewApproved': 'تمت الموافقة',
  'githubPrs.reviewChanges': 'مطلوب تغييرات',
  'githubPrs.reviewRequired': 'المراجعة مطلوبة',
  'githubPrs.checksPassing': 'الفحوصات ناجحة',
  'githubPrs.checksFailing': 'الفحوصات فاشلة',
  'githubPrs.checksPending': 'الفحوصات معلقة',
  'githubPrs.open': (v) => `فتح طلب السحب #${v?.['number'] ?? ''} على GitHub`,
  'sessionsOverview.bindPr': 'ربط PR',
  'sessionsOverview.bindPrPlaceholder': 'رقم PR أو الرابط',
  'sessionsOverview.bindPrSubmit': 'ربط',
  'sessionsOverview.bindPrInvalid': 'أدخل رقم PR أو رابط PR كامل.',
  'sessionsOverview.bindPrNotInList': (v) =>
    `طلب السحب #${v?.['number'] ?? ''} غير موجود في قائمة طلبات السحب المفتوحة. الصق رابطه الكامل بدلًا من ذلك.`,
  'sessionsOverview.bindPrListFailed':
    'تعذر تحميل قائمة طلبات السحب. الصق رابط PR الكامل بدلًا من ذلك.',
  'sessionsOverview.bindPrFailed': 'فشل ربط طلب السحب',
  'sessionsOverview.bindPrUnavailable':
    'مساحة العمل هذه ليست مستودع git، لذا لا يمكن البحث عن أرقام PR. الصق رابط PR الكامل بدلًا من ذلك.',
  'sessionsOverview.boundPrsLabel': 'طلبات السحب المرتبطة',
  'sessionsOverview.unbindPrAction': (v) =>
    `إزالة طلب السحب #${v?.['number'] ?? ''}`,
  'sessionsOverview.unbindPrFailed': 'فشل إلغاء ربط طلب السحب',
  'workspace.paneLabel': (v) => `مساحة العمل: ${v?.['name'] ?? ''}`,
  'agent.back': 'رجوع',
  'agent.builtInBadge': '(مدمج)',
  'agent.action.delete': 'حذف الوكيل',
  'agent.action.edit': 'تعديل الوكيل',
  'agent.action.view': 'عرض الوكيل',
  'agent.chooseAction': (v) => `اختر إجراءً لـ ${v?.['name'] ?? ''}`,
  'agent.chooseActionTitle': 'اختر إجراءً',
  'agent.colorLabel': 'اللون: ',
  'agent.colorUpdated': (v) => `تم تحديث اللون لـ ${v?.['name'] ?? ''}`,
  'agent.create': 'إنشاء وكيل فرعي جديد',
  'agent.create.button': 'إنشاء',
  'agent.create.confirm': 'تأكيد وحفظ',
  'agent.create.desc': 'إنشاء وكيل فرعي جديد',
  'agent.create.descPlaceholder': 'ماذا يفعل هذا الوكيل؟',
  'agent.create.describeAgent': 'وصف المتطلبات',
  'agent.create.description': 'الوصف',
  'agent.create.editAgain': 'تعديل',
  'agent.create.enterDescription': 'أدخل الوصف',
  'agent.create.enterName': 'أدخل اسم الوكيل الفرعي',
  'agent.create.enterPrompt': 'أدخل موجه النظام',
  'agent.create.generateFailed': (v) =>
    `فشل توليد الوكيل الفرعي: ${v?.['error'] ?? 'خطأ غير معروف'}`,
  'agent.create.generate': 'توليد',
  'agent.create.generatedDescription': 'الوصف',
  'agent.create.generatedSystemPrompt': 'موجه النظام',
  'agent.create.generatingConfig': 'جارٍ توليد تكوين الوكيل الفرعي...',
  'agent.create.generatingPrompt': 'جارٍ التوليد...',
  'agent.create.loading': 'جارٍ الإنشاء...',
  'agent.create.location': 'اختر الموقع',
  'agent.create.method': 'اختر طريقة التوليد',
  'agent.create.method.manual': 'إنشاء يدوي',
  'agent.create.method.qwen': 'توليد باستخدام Qwen Code',
  'agent.create.method.qwen.recommended': 'توليد باستخدام Qwen Code (موصى به)',
  'agent.create.method.qwen.desc': 'يولّد النموذج اللغوي الوصف وموجه النظام',
  'agent.create.name': 'الاسم',
  'agent.create.namePlaceholder': 'my-agent',
  'agent.create.nameHelp': 'أدخل اسمًا واضحًا وفريدًا لهذا الوكيل الفرعي.',
  'agent.create.project': 'المشروع',
  'agent.create.project.cli': 'مساحة العمل',
  'agent.create.project.desc': 'إنشاء وكيل فرعي على مستوى المشروع',
  'agent.create.prompt': 'موجه النظام',
  'agent.create.promptPlaceholder': 'أنت وكيل متخصص يقوم بـ...',
  'agent.create.promptPlaceholder.cli': 'مثلًا: أنت مراجع برمجي خبير...',
  'agent.create.promptHelp':
    'اكتب موجه النظام الذي يحدد سلوك هذا الوكيل الفرعي. كن شاملًا للحصول على أفضل النتائج.',
  'agent.create.preview': 'معاينة',
  'agent.create.qwenHint':
    'اشرح المسؤوليات وسيناريوهات الاستخدام والقيود المهمة، ثم ولّد كل حقل على حدة.',
  'agent.create.qwenPlaceholder':
    '> مثلًا: مراجع برمجي خبير يراجع الشيفرة وفق أفضل الممارسات...',
  'agent.create.regenerate': 'إعادة توليد المسودة',
  'agent.create.required': 'الاسم والوصف وموجه النظام مطلوبة.',
  'agent.create.tools': 'الأدوات المسموح بها',
  'agent.create.toolsHelp':
    'أدخل أسماء الأدوات القياسية مفصولة بفواصل أو أسطر. تستخدم أدوات MCP الصيغة mcp__server__tool؛ اتركه فارغًا لوراثة جميع الأدوات.',
  'agent.create.disallowedTools': 'الأدوات غير المسموح بها',
  'agent.create.model': 'النموذج',
  'agent.create.approvalMode': 'وضع الموافقة',
  'agent.create.maxTurns': 'الحد الأقصى لأدوار التنفيذ',
  'agent.create.maxTurnsHelp':
    'يقيّد جولات استدلال النموذج لمهمة واحدة. يتوقف التنفيذ عند الحد؛ اتركه فارغًا دون حد خاص بالوكيل.',
  'agent.create.maxTurnsInvalid':
    'يجب أن يكون الحد الأقصى لأدوار التنفيذ عددًا صحيحًا موجبًا.',
  'agent.create.mcpServers': 'خوادم MCP',
  'agent.create.mcpServers.empty': 'لا تتوفر خوادم MCP.',
  'agent.create.mcpServers.select': 'اختر خادم MCP',
  'agent.create.mcpServers.noneSelected': 'لم يتم تحديد خوادم MCP.',
  'agent.create.modelGenerate': 'توليد بالنموذج',
  'agent.create.modelGenerate.description':
    'صِف ما تحتاج إليه، ثم ولّد الوصف وموجه النظام وراجعهما على حدة.',
  'agent.create.color': 'اللون',
  'agent.create.jsonObjectHelp': 'أدخل كائن JSON، أو اتركه فارغًا.',
  'agent.create.save': 'حفظ الوكيل',
  'agent.create.scope': 'الفئة',
  'agent.create.manualDescHelp':
    'صِف متى وكيف ينبغي استخدام هذا الوكيل الفرعي.',
  'agent.create.manualDescPlaceholder':
    'مثلًا: يراجع الشيفرة بحثًا عن أفضل الممارسات والأخطاء المحتملة.',
  'agent.create.tools.builtin': 'الأدوات المدمجة',
  'agent.create.tools.empty': 'لا تتوفر أدوات.',
  'agent.create.tools.mcp': 'أدوات MCP',
  'agent.create.tools.type': 'نوع الأداة',
  'agent.create.tools.selectServer': 'اختر خادم MCP',
  'agent.create.tools.selectTool': 'اختر أداة',
  'agent.create.tools.noneSelected': 'لم يتم تحديد أدوات.',
  'agent.create.tools.initializing': 'جارٍ تهيئة فهارس الأدوات...',
  'agent.create.tools.preheatFailed': 'لم يكتمل التسخين المسبق لـ ACP.',
  'agent.create.tools.loadFailed': 'فشل تحميل الأدوات المدمجة.',
  'agent.create.removeSelection': (v) => `إزالة ${v?.['name'] ?? ''}`,
  'agent.create.toolsSelectHelp':
    'حدد الأدوات التي يجوز لهذا الوكيل الفرعي استخدامها. اتركها جميعًا غير محددة لوراثة كل الأدوات.',
  'agent.create.toolsSelection': 'تحديد الأدوات',
  'agent.create.tools.all': 'جميع الأدوات',
  'agent.create.tools.allDefault': 'جميع الأدوات (افتراضي)',
  'agent.create.tools.allInfo': 'تم تحديد جميع الأدوات، بما في ذلك أدوات MCP',
  'agent.create.tools.allInfoFallback':
    'تم تحديد جميع الأدوات، بما في ذلك أدوات MCP',
  'agent.create.tools.editLabel': '• أدوات التعديل:',
  'agent.create.tools.executionLabel': '• أدوات التنفيذ:',
  'agent.create.tools.none': '(لا شيء)',
  'agent.create.tools.readEdit': 'أدوات القراءة والتعديل',
  'agent.create.tools.readEditExecute': 'أدوات القراءة والتعديل والتنفيذ',
  'agent.create.tools.readOnlyLabel': '• أدوات للقراءة فقط:',
  'agent.create.tools.readOnly': 'أدوات للقراءة فقط',
  'agent.create.tools.selected': 'الأدوات المحددة:',
  'agent.create.user': 'المستخدم',
  'agent.create.user.cli': 'عام',
  'agent.create.user.desc': 'إنشاء وكيل فرعي على مستوى المستخدم',
  'agent.create.useGenerated': 'استخدام هذه المسودة',
  'agent.approval.inherit': 'افتراضي',
  'agent.approval.default': 'الموافقة الافتراضية',
  'agent.approval.plan': 'تخطيط فقط',
  'agent.approval.auto-edit': 'الموافقة التلقائية على التعديلات',
  'agent.approval.yolo': 'الموافقة التلقائية على جميع الإجراءات',
  'agent.approval.bubble': 'تصعيد الموافقة',
  'agent.approval.desc.inherit':
    'استخدم قواعد الموافقة الافتراضية للوكيل الفرعي.',
  'agent.approval.desc.bubble':
    'أعد توجيه طلبات الموافقة على الأدوات إلى الجلسة الأصلية.',
  'agent.createFirstHint': "استخدم '/agents create' لإنشاء أول وكيل فرعي لديك.",
  'agent.created': (v) => `تم إنشاء ${v?.['name'] ?? ''}`,
  'agent.edit.save': 'حفظ التغييرات',
  'agent.updated': (v) => `تم تحديث ${v?.['name'] ?? ''}`,
  'agent.turnsBadge': (v) => `${v?.['count'] ?? 0} أدوار`,
  'agent.delete': 'حذف',
  'agent.delete.confirm': (v) =>
    `هل أنت متأكد من رغبتك في حذف "${v?.['name'] ?? ''}"؟`,
  'agent.delete.loading': 'جارٍ الحذف...',
  'agent.delete.no': 'لا',
  'agent.delete.title': (v) => `حذف ${v?.['name'] ?? ''}`,
  'agent.delete.yes': 'نعم، احذف',
  'agent.deleted': (v) => `تم حذف ${v?.['name'] ?? ''}`,
  'agent.edit': 'تعديل',
  'agent.edit.color': 'تعديل اللون',
  'agent.edit.tools': 'تعديل الأدوات',
  'agent.editColorTitle': (v) => `تعديل اللون: ${v?.['name'] ?? ''}`,
  'agent.editTitle': (v) => `تعديل ${v?.['name'] ?? ''}`,
  'agent.empty': 'لم يتم العثور على وكلاء فرعيين.',
  'agent.noMatches': 'لم يتم العثور على وكلاء فرعيين مطابقين.',
  'agent.footer.back': 'Esc للرجوع',
  'agent.footer.cliBack': 'Enter للاختيار، ↑↓ للتنقل، Esc للرجوع',
  'agent.footer.cliSelect': 'Enter للاختيار، ↑↓ للتنقل، Esc للإغلاق',
  'agent.footer.close': 'Esc للإغلاق',
  'agent.footer.deleteConfirm': 'Enter للتأكيد، Esc للإلغاء',
  'agent.footer.enterNext': 'اضغط Enter للمتابعة، Esc للرجوع',
  'agent.footer.generating': 'Esc للإلغاء',
  'agent.footer.createLocation': 'اضغط Enter للمتابعة، ↑↓ للتنقل، Esc للإلغاء',
  'agent.footer.createContinue': 'اضغط Enter للمتابعة، ↑↓ للتنقل، Esc للرجوع',
  'agent.footer.final': 'اضغط Enter للحفظ، وe للحفظ والتعديل، وEsc للرجوع',
  'agent.footer.nav': '↑↓ للتنقل · Enter للاختيار · Esc للرجوع',
  'agent.footer.navBack': '↑↓ للتنقل · Enter للاختيار · Esc للرجوع',
  'agent.footer.navSelect': '↑↓ للتنقل · Enter للاختيار · Esc للإغلاق',
  'agent.footer.viewerBack': 'Esc للرجوع',
  'agent.filePathLabel': 'مسار الملف: ',
  'agent.location': 'الموقع',
  'agent.level.builtin': 'مدمج',
  'agent.level.extension': 'امتداد',
  'agent.level.project': 'المشروع',
  'agent.level.user': 'المستخدم',
  'agent.level.filter': 'تصفية حسب مستوى الوكيل',
  'agent.manage': 'إدارة',
  'agent.manage.desc': 'إدارة الوكلاء الفرعيين الحاليين',
  'agent.modelLabel': 'النموذج: ',
  'agent.overriddenBadge': '(تم تجاوزه بواسطة وكيل على مستوى المشروع)',
  'agent.readonly': 'هذا الوكيل للقراءة فقط.',
  'agent.select': 'اختر وكيلًا.',
  'agent.selectAction': 'اختر إجراءً',
  'agent.descriptionLabel': 'الوصف:',
  'agent.systemPromptLabel': 'موجه النظام:',
  'agent.level.label': 'المستوى',
  'agent.step': (v) => `الخطوة ${v?.['n'] ?? ''}`,
  'agent.tools': 'الأدوات',
  'agent.toolsLabel': 'الأدوات: ',
  'agent.detail.overview': 'معلومات أساسية',
  'agent.detail.tools': 'الأدوات',
  'agent.detail.mcp': 'MCP',
  'agent.detail.hooks': 'الخطافات',
  'agent.detail.systemPrompt': 'موجه النظام',
  'agent.toolsUpdated': (v) => `تم تحديث الأدوات لـ ${v?.['name'] ?? ''}`,
  'agent.usingCount': (v) => `قيد الاستخدام: ${v?.['count'] ?? 0} وكلاء`,
  'agent.view': 'عرض',
  'agents.closed': 'تم إغلاق لوحة الوكلاء.',
  'agents.title': 'الوكلاء',
  'subagent.paused': 'متوقف مؤقتًا',
  'subagent.detailsLoading': 'جارٍ تحميل تفاصيل الوكيل…',
  'subagent.detailsLoadFailed': 'فشل تحميل تفاصيل الوكيل.',
  'excel.worksheet': 'ورقة العمل',
  'excel.row': 'صف',
  'excel.truncated': (v) =>
    `المعاينة محدودة بـ ${v?.['cells'] ?? 0} خلية لكل ورقة عمل. نزّل الملف الأصلي لعرض كل المحتوى.`,
  'excel.previousWorksheets': 'أوراق العمل السابقة',
  'excel.nextWorksheets': 'أوراق العمل التالية',
  'excel.empty': 'ورقة العمل هذه فارغة.',
  'excel.notCalculated': 'غير محسوب',
  'excel.tooLarge':
    'تدعم معاينة Excel ملفات حتى 10 MiB. نزّل الملف الأصلي لفتحه.',
  'excel.invalid':
    'تعذرت معاينة مصنف العمل هذا. قد يكون تالفًا أو محميًا بكلمة مرور أو معقدًا جدًا أو غير مدعوم في هذا المتصفح. يمكنك تنزيل الملف الأصلي.',
  'excel.timeout':
    'استغرقت معاينة هذا المصنف وقتًا طويلًا جدًا. نزّل الملف الأصلي لفتحه.',
  'docx.tooLarge':
    'تدعم معاينة DOCX ملفات حتى 10 MiB. نزّل الملف الأصلي لفتحه.',
  'docx.invalid': 'تعذرت معاينة مستند DOCX هذا. يمكنك تنزيل الملف الأصلي.',
  'docx.timeout':
    'استغرقت معاينة هذا المستند وقتًا طويلًا جدًا. نزّل الملف الأصلي أو حاول مرة أخرى.',
  'artifact.openWith': 'فتح باستخدام',
  'artifact.openFolder': 'فتح المجلد المحتوي',
  'artifact.saveAs': 'حفظ باسم…',
  'artifact.videoDecodeFailed': 'تعذّر تشغيل الفيديو في المتصفح.',
  'artifact.openLink': 'فتح الرابط',
  'artifact.longDocument': 'الملف كبير. يُعرض المصدر افتراضيًا.',
  'artifact.renderFullPreview': 'عرض المعاينة الكاملة',
  'artifact.registrationFailed': (v) =>
    `تعذرت إضافة العنصر المُصدَّر: ${v?.['message'] ?? ''}`,
  'artifact.previewFailed': (v) =>
    `تعذر تحميل المعاينة: ${v?.['message'] ?? ''}`,
  'artifact.showSource': 'إظهار المصدر',
  'artifact.field.turn': 'الدور',
  'artifact.field.revision': 'الإصدار',
  'artifact.field.content': 'المحتوى',
  'artifact.field.updated': 'آخر تحديث',
  'artifact.value.status.changed': 'تم التعديل',
  'artifact.value.status.missing': 'مفقود',
  'common.na': 'غير متاح',
  'common.auto': 'تلقائي',
  'common.runtime': 'بيئة التشغيل',
  'common.failedToLoad': 'فشل التحميل',
  'auth.notSet': '(غير معيّن)',
  'auth.apiKeyPlaceholder': 'sk-...',
  'auth.modelsPlaceholder': 'model-id-1, model-id-2',
  'model.usingModel': (v) =>
    `جارٍ استخدام نموذج${v?.['isRuntime'] ? ' بيئة التشغيل' : ''}: ${v?.['modelId'] ?? ''}`,
  'resume.failedToLoad': 'فشل تحميل الجلسات',
  'toast.dismiss': 'تجاهل الإشعار',
  'toast.dismissShort': 'تجاهل',
  'approval.goal.title': 'تأكيد هدف الجلسة',
  'approval.goal.overview': 'نظرة عامة على الهدف',
  'approval.goal.full': 'المحتوى الكامل',
  'approval.goal.outcome': 'النتيجة',
  'approval.goal.doneWhen': 'معايير الإنجاز',
  'approval.goal.mustNot': 'القيود',
  'approval.goal.budget': 'الميزانية',
  'approval.goal.onBlock': 'عند التعثّر',
  'approval.goal.context': 'السياق',
  'approval.goal.confirm': 'تعيين الهدف والمتابعة',
  'approval.goal.reject': 'ليس الآن',
  'approval.goal.hint':
    'تعيين هذا الهدف يواصل التنفيذ ويتحقق من التقدم بعد كل دور. سيتم الإبلاغ عن أي معوّقات.',
  'approval.goal.pending': 'جارٍ الإرسال…',
  'approval.goal.failed': 'تعذر إرسال اختيارك. يُرجى المحاولة مرة أخرى.',
  'approval.execQuestion': (v) => `السماح بتنفيذ: '${v?.['tool'] ?? ''}'؟`,
  'approval.changeQuestion': 'تطبيق هذا التغيير؟',
  'approval.launchAgentQuestion': 'تشغيل هذا الوكيل؟',
  'approval.autoMode.external_read':
    'تتطلب القراءة خارج مساحة العمل موافقة يدوية في الوضع التلقائي.',
  'approval.autoMode.external_write':
    'تتطلب الكتابة خارج مساحة العمل موافقة يدوية في الوضع التلقائي.',
  'approval.autoMode.external_directory':
    'يتطلب تنفيذ الأوامر خارج مساحة العمل موافقة يدوية في الوضع التلقائي.',
  'approval.autoMode.safety_check':
    'تتطلب إعادة كتابة التزام Git موافقة يدوية في الوضع التلقائي.',
  'approval.autoMode.classifier_blocked_retry':
    'سبق أن حظر الوضع التلقائي هذا الإجراء نفسه. راجعه يدويًا.',
  'approval.autoMode.consecutive_block': (vars) =>
    `بلغ الوضع التلقائي الحد الأقصى لمرات الرفض المتتالية لهذا الإجراء${vars?.['detail'] ?? ''}. راجعه يدويًا.`,
  'approval.autoMode.total_denial': (vars) =>
    `بلغ الوضع التلقائي الحد الأقصى لمرات الرفض في هذه الجلسة${vars?.['detail'] ?? ''}. راجع الإجراء يدويًا.`,
  'approval.autoMode.consecutive_unavailable':
    'تعذّر على الوضع التلقائي تصنيف عدة إجراءات متتالية. راجع هذا الإجراء يدويًا.',
  'approval.autoMode.classifier_unavailable': (vars) =>
    `تعذّر على الوضع التلقائي تصنيف هذا الإجراء${vars?.['detail'] ?? ''}. راجعه يدويًا. نوصي بالتبديل إلى الوضع الافتراضي للمتابعة دون المصنّف.`,
  'approval.autoMode.plan_classifier_unavailable': (vars) =>
    `تعذّر على الوضع التلقائي تصنيف هذا الإجراء${vars?.['detail'] ?? ''}. راجعه يدويًا.`,
  'approval.option.allowOnce': 'نعم، السماح مرة واحدة',
  'approval.option.allowOnceAndSwitchToDefault':
    'السماح مرة واحدة والتبديل إلى الوضع الافتراضي',
  'approval.option.restorePrevious': 'نعم، استعادة الوضع السابق',
  'approval.option.rejectOnce': 'رفض',
  'approval.option.allowAllEdits': 'السماح بجميع التعديلات',
  'approval.option.allowAlwaysProject': 'السماح دائمًا في هذا المشروع',
  'approval.option.sessionWorkspace':
    'السماح بالوصول إلى مساحة العمل هذه خلال الجلسة',
  'approval.option.sessionDirectory':
    'السماح بالوصول إلى هذا المجلد خلال الجلسة',
  'approval.option.allowAlwaysUser': 'السماح دائمًا لهذا المستخدم',
  'approval.option.allowAlwaysServer': 'السماح دائمًا لهذا الخادم',
  'approval.option.allowAlwaysTool': 'السماح دائمًا لهذه الأداة',
  'assistant.selectionCopy': 'نسخ التحديد',
  'assistant.copyPlainText': 'نسخ كنص عادي',
  'assistant.copyMarkdown': 'نسخ بصيغة Markdown',
  'artifact.selectionPromptPlaceholder': 'اسأل Qwen عن هذا التحديد…',
  'artifact.selectionPromptLabel': 'تعليمات للنص المحدد',
  'artifact.selectionMenuLabel': 'إجراءات التحديد',
  'artifact.selectionAddToChat': 'إضافة إلى المحادثة',
  'artifact.selectionAddNote': 'حفظ ملاحظة',
  'artifact.selectionAddNoteHint': 'اكتب ملاحظة أولًا لحفظها للمراجعة المجمّعة',
  'artifact.selectionNotesCountOne': 'ملاحظة واحدة',
  'artifact.selectionNotesCount': (v) => `${v?.count ?? 0} ملاحظات`,
  'artifact.selectionNotesShow': 'إظهار الملاحظات',
  'artifact.selectionNotesHide': 'إخفاء الملاحظات',
  'artifact.selectionNotesInsertAll': 'إدراج الكل في المحادثة',
  'artifact.selectionNotesClearAll': 'مسح الكل',
  'artifact.selectionNoteOutdated': 'تغيّر النص',
  'artifact.selectionNoteOutdatedTitle': 'تغيّر هذا المقطع في المستند',
  'artifact.selectionNoteLocate': 'الانتقال إلى المقطع',
  'artifact.selectionNoteInsert': 'إدراج في المحادثة',
  'artifact.selectionNoteEdit': 'تعديل الملاحظة',
  'artifact.selectionNoteSave': 'حفظ',
  'artifact.selectionNoteCancel': 'إلغاء',
  'artifact.selectionNoteDelete': 'حذف الملاحظة',
  'artifact.selectionActionRemove': 'إزالة هذا',
  'artifact.selectionActionRemovePrefix': 'أزل هذا: ',
  'artifact.selectionActionGoDeeper': 'تعمّق أكثر',
  'artifact.selectionActionGoDeeperPrefix': 'تعمّق أكثر في هذا: ',
  'artifact.selectionActionRephrase': 'إعادة صياغة',
  'artifact.selectionActionRephrasePrefix': 'أعد صياغة هذا: ',
  'at.category.extensions': 'الامتدادات',
  'at.category.extensions.description': 'الإشارة إلى الامتدادات النشطة',
  'at.category.files': 'الملفات',
  'at.category.files.description': 'الإشارة إلى ملفات مساحة العمل',
  'at.files.upload': 'رفع ملف',
  'at.files.upload.description': 'رفع ملف إلى هذا المجلد',
  'composer.upload.pending': 'في الانتظار',
  'composer.upload.uploading': 'جارٍ الرفع',
  'composer.upload.done': 'تم الرفع',
  'composer.upload.error': 'فشل',
  'composer.upload.error.noDaemon': 'لا يوجد اتصال بالخدمة الخلفية',
  'composer.upload.error.tooLarge': (v) =>
    `يتجاوز الملف حد الرفع البالغ ${v?.['limit'] ?? ''}`,
  'composer.upload.error.tooManyFiles': (v) =>
    `لم تتم إضافة ${v?.['count'] ?? 0} ملفات إضافية (الحد لكل دفعة)`,
  'composer.upload.cancel': 'إلغاء الرفع',
  'composer.upload.dismiss': 'إغلاق',
  'composer.upload.renamed': 'حُفظ باسم',
  'composer.upload.drop': 'إفلات الملفات',
  'composer.dropChoice.title': (v) =>
    Number(v?.['count']) === 1
      ? 'إضافة الملف المُفلت'
      : `إضافة ${v?.['count'] ?? 0} ملفات مُفلتة`,
  'composer.dropChoice.description':
    'أرفِق الملفات بهذه الرسالة ليقرأها الوكيل، أو ارفعها إلى مساحة العمل وأدرج مراجع @.',
  'composer.dropChoice.cancel': 'إلغاء',
  'composer.dropChoice.upload': 'رفع إلى مساحة العمل',
  'composer.dropChoice.reference': 'إرفاق بالرسالة',
  'composer.dropChoice.moreFiles': (v) => `و${v?.['count'] ?? 0} ملفات أخرى`,
  'composerAdd.trigger': 'إضافة إلى الرسالة',
  'composerMobile.expand': 'توسيع المحرر',
  'composerMobile.advancedMode': 'التبديل إلى الوضع المتقدم',
  'composerMobile.tapOrHold': 'اضغط للكتابة أو اضغط مطولًا للتحدث',
  'composerMobile.simpleMode': 'التبديل إلى الوضع البسيط',
  'composerMobile.hideKeyboard': 'إخفاء لوحة المفاتيح',
  'composerMobile.collapseComposer': 'إخفاء حقل الإدخال',
  'composerMobile.expandComposer': 'إظهار حقل الإدخال',
  'composerMobile.expandComposerWithDraft':
    'إظهار حقل الإدخال (توجد مسودة غير مُرسلة)',
  'composerMobile.expandComposerRunning': 'إظهار حقل الإدخال (جارٍ إنشاء الرد)',
  'composerMobile.expandComposerRunningWithDraft':
    'إظهار حقل الإدخال (جارٍ إنشاء الرد، توجد مسودة غير مُرسلة)',
  'composerMobile.done': 'تم',
  'composerMobile.photos': 'الصور',
  'composerMobile.camera': 'التقاط صورة',
  'composerMobile.files': 'إرفاق ملفات',
  'composerMobile.commands': 'جميع الأوامر',
  'composerMobile.searchCommands': 'البحث في الأوامر',
  'composerMobile.history': 'سجل الإدخال',
  'composerMobile.stop': 'إيقاف',
  'composerMobile.attachments': (v) =>
    `الملفات/الصور المرفقة: ${v?.['count'] ?? 0}`,
  'composerAdd.emptyState': 'لا تتوفر إجراءات إضافة هنا',
  'composerAdd.noResults': 'لا توجد نتائج',
  'composerAdd.loadError': 'فشل تحميل النتائج',
  'composerAdd.unavailable': 'غير متاح',
  'composerAdd.file.label': 'إضافة ملف',
  'composerAdd.file.description': 'إرفاق أو رفع ملفات',
  'composerAdd.file.attachDisabled': 'مرفقات الرسائل غير متاحة',
  'composerAdd.file.uploadDisabled': 'الرفع إلى مساحة العمل غير متاح',
  'composerAdd.referenceFile.label': 'الإشارة إلى ملف',
  'composerAdd.referenceFile.description': 'الإشارة إلى ملفات أو مجلدات',
  'composerAdd.referenceFile.searchPlaceholder': 'البحث في ملفات مساحة العمل',
  'composerAdd.extensions.label': 'الامتدادات',
  'composerAdd.extensions.description': 'الإشارة إلى الامتدادات المفعّلة',
  'composerAdd.extensions.empty': 'لا توجد امتدادات مفعّلة',
  'composerAdd.mcp.label': 'MCP',
  'composerAdd.mcp.description': 'الإشارة إلى خادم MCP',
  'composerAdd.mcp.empty': 'لا تتوفر خوادم MCP',
  'managed.mcp.catalog': (v) =>
    `لقطة الفهرس: ${arPlural(v?.['tools'], '0 أدوات', 'أداة واحدة', 'أداتان', `${v?.['tools']} أدوات`, `${v?.['tools']} أداة`, `${v?.['tools']} أداة`)} (${v?.['toolsState'] ?? ''})؛ ${arPlural(v?.['resources'], '0 موارد', 'مورد واحد', 'موردان', `${v?.['resources']} موارد`, `${v?.['resources']} موردًا`, `${v?.['resources']} مورد`)} (${v?.['resourcesState'] ?? ''})؛ ${arPlural(v?.['prompts'], '0 موجهات', 'موجه واحد', 'موجهان', `${v?.['prompts']} موجهات`, `${v?.['prompts']} موجهًا`, `${v?.['prompts']} موجه`)} (${v?.['promptsState'] ?? ''})`,
  'managed.mcp.discovery.complete': 'مكتمل',
  'managed.mcp.discovery.partial': 'جزئي',
  'managed.mcp.discovery.failed': 'فشل',
  'managed.mcp.discovery.stale': 'قديم',
  'composerAdd.skills.label': 'المهارات',
  'composerAdd.skills.description': 'استخدام مهارات متخصصة',
  'composerAdd.plan.label': 'وضع التخطيط',
  'composerAdd.plan.description': 'خطّط أولًا، ونفّذ بعد موافقتك',
  'composerAdd.plan.busy': 'جارٍ تبديل الوضع',
  'composerAdd.btw.label': 'طرح سؤال جانبي',
  'composerAdd.btw.description': 'إبقاء المهمة الرئيسية قيد التشغيل',
  'composerAdd.btw.textOnly': 'أزل المرفقات أولًا',
  'at.category.mcpResources': 'موارد MCP',
  'at.category.mcpResources.description': 'الإشارة إلى موارد خادم MCP',
  'at.menu': 'قائمة الإشارة',
  'common.back': 'رجوع',
  'common.all': 'الكل',
  'common.add': 'إضافة',
  'common.close': 'إغلاق',
  'common.done': 'تم',
  'common.continue': 'متابعة',
  'common.current': 'الحالي',
  'common.disabled': 'معطّل',
  'common.enabled': 'مفعّل',
  'common.enterSelect': 'Enter للاختيار',
  'common.invalid': 'غير صالح',
  'common.loading': 'جارٍ التحميل...',
  'session.recovery.interrupted_prompt':
    'تمت مقاطعة الطلب السابق قبل اكتمال الرد.',
  'session.recovery.interrupted_turn':
    'تمت مقاطعة المهمة السابقة. لم تُحفظ بعض نتائج الأدوات.',
  'session.recovery.degraded_history':
    'سجل المحادثة غير مكتمل. لا يمكن متابعة المهمة المتقطعة.',
  'session.recovery.continue': 'متابعة التنفيذ',
  'session.recovery.switchRetry': 'تبديل النموذج وإعادة المحاولة',
  'session.recovery.switchContinue': 'تبديل النموذج والمتابعة',
  'session.recovery.switchConfirm': (v) =>
    `التبديل إلى ${v?.['model']} لهذه الجلسة فقط؟ قد تتكرر الإجراءات.`,
  'session.recovery.confirmContinue': 'تأكيد ومتابعة',
  'session.recovery.continuing': 'جارٍ المتابعة…',
  'session.recovery.failed': 'تعذرت متابعة المحادثة.',
  'session.recovery.unknownCancellation':
    'تم إلغاء هذه الجلسة الأقدم، ولكن لم يُسجّل السبب. أكّد قبل المتابعة.',
  'session.recovery.confirmCancellation':
    'ربما أُوقف هذا الدور عمدًا. هل تريد متابعته؟',
  'session.archived': 'هذه المحادثة مؤرشفة',
  'session.archivedDescription': 'أزل أرشفتها قبل فتح المحادثة.',
  'session.capabilitiesFailed':
    'تعذر تحميل قدرات الخدمة الخلفية. أعد المحاولة قبل فتح هذه المحادثة.',
  'session.contextConflict':
    'لا يمكن أن يتضمن رابط المحادثة المستقلة أو المباشرة هدف مساحة عمل.',
  'session.loadFailed': 'فشل تحميل المحادثة',
  'session.splitAddFailed':
    'تعذرت إضافة بعض الجلسات إلى العرض المقسم. يُرجى المحاولة مرة أخرى.',
  'session.notFound': 'المحادثة غير موجودة',
  'session.notFoundDescription': 'لم تعد هذه المحادثة المستقلة موجودة.',
  'session.resolving': 'جارٍ فتح المحادثة...',
  'session.standaloneUnavailable': 'المحادثات المستقلة غير متاحة',
  'session.standaloneUpgradeRequired':
    'قم بترقية الخدمة الخلفية لفتح المحادثات المستقلة.',
  'session.stillCreating':
    'لا يزال إنشاء المحادثة قيد التقدم. حاول التحقق مرة أخرى.',
  'session.recoveryPending':
    'ربما نجح الإنشاء، ولكن تعذر تأكيد النتيجة. تم إيقاف الإرسال مؤقتًا لتجنب إنشاء محادثة مكررة.',
  'session.recoveryChecking': 'جارٍ التحقق من معرّف المحادثة المحجوز...',
  'session.recoveryStillCreating':
    'لا يزال إنشاء المحادثة قيد التقدم. تحقق مرة أخرى بعد لحظات.',
  'session.recoveryAbsent':
    'لا توجد محادثة للمعرّف المحجوز. يمكنك بدء محادثة جديدة صراحةً.',
  'session.recoveryUnknown':
    'نتيجة الإنشاء ما زالت غير معروفة. تحقق مرة أخرى قبل بدء محادثة أخرى.',
  'session.recoveryArchived':
    'المحادثة المستردة مؤرشفة. أزل أرشفتها قبل فتحها.',
  'session.recoveryCheckFailed': 'فشل التحقق من إنشاء المحادثة',
  'session.recoveryBlocksAction':
    'عالج حالة المحادثة المستقلة المعلقة قبل المتابعة.',
  'session.checkStatus': 'التحقق من الحالة',
  'session.retryCreation': 'بدء محادثة جديدة',
  'session.writerBlocked':
    'قد تحجب عملية Qwen أخرى أو قفل كتابة غير محلول هذه المحادثة. أغلقها في العمليات الأخرى وحاول مرة أخرى. إذا استمر الفشل، تحقق من تشخيصات الخدمة الخلفية المحلية قبل الاسترداد.',
  'session.directoryRecreated':
    'تم استرداد النص، ولكن الملفات من الدليل الخاص السابق لم تكن متاحة.',
  'session.directoryMissing':
    'الدليل الخاص بهذه المحادثة مفقود. أصلحه قبل إرسال موجه آخر.',
  'session.directoryCompromised':
    'هذا الدليل الخاص غير آمن ولا يمكن إصلاحه تلقائيًا. صدّر النص، ثم احذف المحادثة.',
  'session.repair': 'إصلاح الدليل',
  'session.repairing': 'جارٍ الإصلاح...',
  'session.repairFailed': 'فشل إصلاح الدليل الخاص',
  'session.repairSucceeded': 'تم إصلاح الدليل الخاص.',
  'session.unarchive': 'إلغاء الأرشفة',
  'session.unarchiveFailed': 'فشل إلغاء أرشفة هذه المحادثة.',
  'session.workspaceActionUnavailable':
    'يتوفر هذا الإجراء في محادثات المشاريع فقط.',
  'common.save': 'حفظ',
  'common.navigate': '↑↓ للتنقل',
  'common.next': 'التالي',
  'common.noResults': 'لا توجد نتائج',
  'common.previous': 'السابق',
  'common.refresh': 'تحديث',
  'common.search': 'بحث',
  'common.valid': 'صالح',
  'common.clients': (v) =>
    arPlural(
      v?.['count'],
      '0 عملاء',
      'عميل واحد',
      'عميلان',
      `${v?.['count']} عملاء`,
      `${v?.['count']} عميلًا`,
      `${v?.['count']} عميل`,
    ),
  'agent.count': (v) =>
    arPlural(
      v?.['count'],
      '0 وكلاء',
      'وكيل واحد',
      'وكيلان',
      `${v?.['count']} وكلاء`,
      `${v?.['count']} وكيلًا`,
      `${v?.['count']} وكيل`,
    ),
  'askUser.submit': 'إرسال',
  'askUser.submitting': 'جارٍ الإرسال...',
  'askUser.submitFailed': 'فشل إرسال الإجابة',
  'askUser.submitOptionUnavailable': 'خيار الإرسال غير متاح',
  'askUser.ignore': 'تجاهل',
  'askUser.askDetails': 'اسأل عن التفاصيل',
  'askUser.askDetailsHint': 'افتح مهمة جانبية تشرح هذا السؤال قبل أن تجيب',
  'askUser.detailsPrompt': (v) =>
    import.meta.env.MODE === 'transcript'
      ? ''
      : `${v?.['questions'] ?? ''}

الجلسة الرئيسية تنتظر مني الإجابة عن الأسئلة أعلاه. أريد فهم التفاصيل قبل الإجابة. اقرأ الشيفرة والسياق ذوي الصلة أولًا. ابنِ كل ادعاء على ما تتحقق منه، وحدّد أي شيء غير مُتحقّق منه.

اكتب الشرح كملف HTML واحد ذاتي الاحتواء (CSS مضمّن، دون موارد خارجية). متطلب اللغة: اكتب الصفحة بأكملها باللغة العربية الفصحى — كل عنوان وجملة متن وعنصر قائمة وتسمية يجب أن تكون بالعربية؛ لا تخلط لغة أخرى. استلهم قواعد الصياغة المنضبطة ASD-STE100: فكرة واحدة لكل جملة، مبني للمعلوم، جمل قصيرة (نحو 20 كلمة كحد أقصى)، مصطلح واحد لكل مفهوم، الشروط قبل الإجراءات، قوائم لثلاثة عناصر فأكثر، بلا استعارات أو علامات تعجب. أبقِ الشيفرة والأوامر والمسارات ومفاتيح الإعداد حرفيًا كما هي. غطِّ خلفية كل سؤال، ومعنى كل خيار، والفروق، والأثر والمخاطر، وتوصية مع الأسباب. لا تُجب عن الأسئلة نيابةً عني ولا تغيّر الجلسة الرئيسية. احفظ الملف ضمن .qwen/tmp/ (مثل .qwen/tmp/ask-details.html). لا تُسجّل الملفات ضمن .qwen/tmp/ تلقائيًا كمخرجات للجلسة. بعد الحفظ استدعِ أداة record_artifact مع عنوان قصير في title والقيمة html في kind ومسار الملف المحفوظ في workspacePath. أخيرًا ردّ بمساره وملخص من جملة واحدة.`,
  'askUser.multiHint': 'اختيار متعدد',
  'askUser.recommended': 'موصى به',
  'askUser.progress': (v) =>
    `${v?.['current'] ?? 0}/${v?.['total'] ?? 0} أسئلة`,
  'askUser.selectAnswer': 'اختر إجابة',
  'askUser.typePlaceholder': 'اكتب شيئًا...',
  'chat.promptNotConfirmed': 'لم يتم تأكيد الرسالة',
  'chat.promptNotAdmitted': 'لم يتم قبول الرسالة',
  'chat.failedToSend': 'فشل إرسال الرسالة',
  'chat.approvalNotAccepted': 'لم يتم قبول الموافقة',
  'chat.acknowledgeUnknown': 'لقد تحققت من الجلسة',
  'chat.stopNotConfirmed': 'لم يتم تأكيد طلب الإيقاف',
  'chat.followupSuggestions': 'قد ترغب أيضًا في السؤال',
  'askUser.shortcuts.previous': '→ السابق',
  'askUser.shortcuts.optionsSingle': '↑↓ للاختيار · Enter للإرسال',
  'askUser.shortcuts.optionsNext': '↑↓ للاختيار · Enter للتالي',
  'askUser.shortcuts.optionsFinal': '↑↓ للاختيار · Enter للإرسال',
  'askUser.shortcuts.multiSingle':
    '↑↓ للتحرك · Space للتحديد/الإلغاء · Enter للتحديد والإرسال',
  'askUser.shortcuts.multiNext':
    '↑↓ للتحرك · Space للتحديد/الإلغاء · Enter للتحديد والتالي',
  'askUser.shortcuts.multiFinal':
    '↑↓ للتحرك · Space للتحديد/الإلغاء · Enter للتحديد والإرسال',
  'askUser.shortcuts.customTrigger': '↑↓ للاختيار · Enter للتعديل',
  'askUser.shortcuts.customTriggerMulti': '↑↓ للتحرك · Enter للتعديل',
  'askUser.shortcuts.inputEmpty': 'اكتب إجابة · Esc لإيقاف التعديل',
  'askUser.shortcuts.inputSingle': 'Enter للإرسال · Esc لإيقاف التعديل',
  'askUser.shortcuts.inputNext': 'Enter للتالي · Esc لإيقاف التعديل',
  'askUser.shortcuts.inputFinal': 'Enter للإرسال · Esc لإيقاف التعديل',
  'copy.inlineLatexMissing':
    'لم يُعثر على تعبير LaTeX مضمّن مطابق في آخر مخرجات الذكاء الاصطناعي.',
  'copy.latexMissing':
    'لم يُعثر على كتلة LaTeX مطابقة في آخر مخرجات الذكاء الاصطناعي.',
  'copy.noOutput': 'لا توجد مخرجات في السجل',
  'copy.noText': 'لا تحتوي آخر مخرجات الذكاء الاصطناعي على نص للنسخ.',
  'copy.codeMissing':
    'لم يُعثر على كتلة شيفرة مطابقة في آخر مخرجات الذكاء الاصطناعي.',
  'copy.outputCopied': 'تم نسخ آخر مخرجات إلى الحافظة',
  'copy.toClipboard': (v) => `تم نسخ ${v?.['label'] ?? 'التحديد'} إلى الحافظة`,
  'markdownTable.hint': 'انقر على الترويسات للفرز، وافتح المرشحات من ▾.',
  'markdownTable.density': (v) => `الكثافة: ${v?.['density'] ?? ''}`,
  'markdownTable.hideColumn': 'إخفاء العمود',
  'markdownTable.showHiddenColumns': (v) =>
    arPlural(
      v?.['count'],
      'إظهار 0 أعمدة مخفية',
      'إظهار عمود واحد مخفي',
      'إظهار عمودين مخفيين',
      `إظهار ${v?.['count']} أعمدة مخفية`,
      `إظهار ${v?.['count']} عمودًا مخفيًا`,
      `إظهار ${v?.['count']} عمود مخفي`,
    ),
  'markdownTable.rowDetails': 'التفاصيل',
  'markdownTable.sort.asc': 'فرز تصاعدي',
  'markdownTable.sort.desc': 'فرز تنازلي',
  'markdownTable.sort.clear': 'مسح الفرز',
  'contextUsage.active': 'نشط',
  'contextUsage.unattributed': 'غير منسوب',
  'contextUsage.noSession':
    'لا توجد جلسة نشطة بعد. أرسل رسالتك الأولى قبل عرض استخدام السياق.',
  'daemon.title': 'حالة الخدمة الخلفية',
  'daemon.connection.title': 'الاتصالات',
  'daemon.connection.target': 'الهدف الحالي',
  'daemon.connection.state': 'حالة الاتصال',
  'daemon.connection.address': 'عنوان الخدمة الخلفية',
  'daemon.connection.token': 'رمز Bearer (اختياري)',
  'daemon.connection.connect': 'اتصال',
  'daemon.connection.add': 'إضافة اتصال',
  'daemon.connection.saved': 'الأجهزة المتصلة',
  'daemon.connection.forget': (v) => `نسيان ${v?.['address'] ?? ''}`,
  'workspaceHost.local': 'محلي',
  'workspaceHost.remote': 'بعيد',
  'workspaceHost.openHost': (v) => `فتح ${v?.['host'] ?? ''}`,
  'workspaceHost.statusOffline': 'غير متصل',
  'workspaceHost.statusUnauthorized': 'غير مصرح به',
  'workspaceHost.focused': 'متصل',
  'workspaceHost.focusedHint':
    'هذه الصفحة متصلة بهذه الخدمة الخلفية — وتعمل الدردشة عليها.',
  'workspaceHost.offlineHint':
    'تعذر الوصول إلى هذا المضيف؛ تُعرض آخر مشاريع معروفة لديه.',
  'workspaceHost.unauthorizedHint':
    'رُفضت بيانات الاعتماد المحفوظة. افتح هذا المضيف لتسجيل الدخول مرة أخرى.',
  'daemon.connection.invalid': 'أدخل مصدر HTTP أو HTTPS صالحًا.',
  'daemon.connection.notReady':
    'لم تقبل الخدمة الخلفية الاتصال؛ تُركت بيانات الاعتماد المخزنة دون تغيير.',
  'daemon.connection.authFailed':
    'رفضت الخدمة الخلفية ذلك الرمز؛ تُركت بيانات الاعتماد المخزنة دون تغيير.',
  'daemon.connection.unreachable':
    'تعذر على المتصفح الوصول إلى الخدمة الخلفية. قد يكون السبب عطلًا في الشبكة أو الشهادة أو المشاركة عبر المصادر. تحقق من إعداد الاتصال البعيد أدناه؛ لم يتغير رمزك المحفوظ.',
  'daemon.connection.policyBlocked':
    'رفض الخادم أو الوكيل الطلب (HTTP 403). تحقق من قواعد الوصول وسياسة Host ومصادر الصفحات المسموح بها.',
  'daemon.connection.mixedContent':
    'لا يمكن لصفحة HTTPS هذه الاتصال بخدمة خلفية بعيدة عبر HTTP. استخدم عنوان HTTPS للخدمة البعيدة.',
  'daemon.connection.setup': 'إعداد الاتصال البعيد',
  'daemon.connection.pageOrigin': 'مصدر هذه الصفحة',
  'daemon.connection.setupCommand':
    'على الخادم، افتح الإعدادات ← الاتصالات وفعّل السماح بالاتصالات البعيدة. ثم أدخل العنوان المعروض ورمز Bearer هنا.',
  'daemon.connection.setupHttps':
    'يتطلب عنوان HTTPS شهادة TLS موثوقة أو وكيل HTTPS. استخدم HTTPS على الشبكات غير الموثوقة.',
  'daemon.connection.setupOrigins':
    'لصفحة HTTPS أو اسم مضيف صفحة مخصص، أضف مصدر الصفحة الموضح أعلاه في إعدادات الاتصال البعيد المتقدمة على الخادم.',
  'daemon.connection.existingService':
    'يسري المفتاح دون إعادة تشغيل الخادم. وتبقى المستمعات أو الوكلاء المهيّأون بشكل منفصل مُدارين باستقلالية.',
  'daemon.connection.reloadUnavailable':
    'تخزين المتصفح غير متاح، لذا تعذر تطبيق الرمز الجديد على هذا الاتصال.',
  'daemon.connection.switchUnavailable':
    'تخزين المتصفح غير متاح، لذا تعذر نقل الرمز إلى تلك الخدمة الخلفية.',
  'daemon.connection.status.idle': 'خامل',
  'daemon.connection.status.connecting': 'جارٍ الاتصال',
  'daemon.connection.status.adding': 'جارٍ الإضافة',
  'daemon.connection.status.connected': 'متصل',
  'daemon.connection.status.error': 'خطأ',
  'daemon.details.loading': 'جارٍ تحميل التشخيصات...',
  'daemon.details.failed': 'فشل تحميل التشخيصات.',
  'daemon.refresh': 'تحديث',
  'daemon.pauseRefresh': 'إيقاف التحديث مؤقتاً',
  'daemon.resumeRefresh': 'استئناف التحديث',
  'daemon.autoRefreshPaused': 'التحديث التلقائي متوقف مؤقتاً',
  'daemon.copyDiagnostics': 'نسخ التشخيص',
  'daemon.diagnosticsCopied': 'تم النسخ',
  'daemon.loading': 'جارٍ تحميل حالة الخدمة الخلفية...',
  'daemon.loadFailed': 'فشل تحميل حالة الخدمة الخلفية',
  'daemon.updatedAt': (v) => `تم التحديث ${v?.['time'] ?? ''}`,
  'daemon.none': 'لا شيء',
  'daemon.level.ok': 'سليم',
  'daemon.level.warning': 'تحذير',
  'daemon.level.error': 'خطأ',
  'daemon.level.unavailable': 'غير متاح',
  'daemon.issues.title': 'المشكلات',
  'daemon.overview.title': 'الخدمة الخلفية',
  'daemon.overview.version': 'الإصدار',
  'daemon.overview.pid': 'PID',
  'daemon.overview.mode': 'الوضع',
  'daemon.overview.uptime': 'مدة التشغيل',
  'daemon.overview.workspace': 'مساحة العمل',
  'daemon.runtime.title': 'بيئة التشغيل',
  'daemon.runtime.activeSessions': 'الجلسات النشطة',
  'daemon.runtime.activePrompts': 'الموجهات النشطة',
  'daemon.runtime.idle': 'خامل منذ',
  'daemon.runtime.noActivity': 'لا يوجد نشاط بعد',
  'daemon.runtime.pendingPermissions': 'الأذونات المعلقة',
  'daemon.runtime.permissionPolicy': 'سياسة الأذونات',
  'daemon.runtime.channel': 'قناة ACP',
  'daemon.runtime.channelLive': 'نشطة',
  'daemon.runtime.channelDown': 'متوقفة',
  'daemon.runtime.startingUp': 'بيئة التشغيل قيد البدء...',
  'daemon.runtime.startFailed': 'فشل بدء بيئة التشغيل',
  'daemon.runtime.channelWorker': 'عامل قنوات الرسائل',
  'daemon.runtime.channelWorkerRestarts': 'مرات إعادة تشغيل العامل',
  'daemon.runtime.memory': 'الذاكرة (RSS / heap)',
  'daemon.transport.title': 'النقل',
  'daemon.transport.restSse': 'تدفقات REST SSE',
  'daemon.transport.sseAdmission': 'قبول SSE (المستخدم / الحد)',
  'daemon.transport.acpDisabled': 'نقل ACP معطّل',
  'daemon.transport.acpConnections': 'اتصالات ACP',
  'daemon.transport.acpStreams': 'تدفقات ACP (جلسة/SSE/WS)',
  'daemon.transport.pendingRequests': 'طلبات العميل المعلقة',
  'daemon.transport.rateLimitRejected': 'المرفوضات بسبب حد المعدل',
  'daemon.security.title': 'الأمان',
  'daemon.security.token': 'رمز Bearer',
  'daemon.security.requireAuth': 'طلب المصادقة',
  'daemon.security.loopback': 'ربط Loopback',
  'daemon.security.allowOrigin': 'المصادر المسموح بها',
  'daemon.security.shell': 'أوامر الطرفية للجلسة',
  'daemon.security.configured': 'مهيّأ',
  'daemon.security.notConfigured': 'غير مهيّأ',
  'daemon.limits.title': 'الحدود',
  'daemon.limits.unlimited': 'غير محدود',
  'daemon.limits.maxSessions': 'الحد الأقصى للجلسات',
  'daemon.limits.maxPendingPrompts': 'الحد الأقصى للموجهات المعلقة / جلسة',
  'daemon.limits.maxConnections': 'الحد الأقصى لاتصالات المستمع',
  'daemon.limits.eventRing': 'حجم حلقة الأحداث',
  'daemon.limits.promptDeadline': 'مهلة الموجه',
  'daemon.limits.sessionIdle': 'مهلة خمول الجلسة',
  'daemon.capabilities.title': 'القدرات',
  'daemon.capabilities.titleCount': (v) => `القدرات (${v?.['count'] ?? 0})`,
  'daemon.full.sessions.title': 'الجلسات',
  'daemon.full.sessions.empty': 'لا توجد جلسات نشطة',
  'daemon.full.session.pendingPrompts': (v) =>
    `${v?.['count'] ?? 0} موجهات معلقة`,
  'daemon.full.session.pendingPermissions': (v) =>
    `${v?.['count'] ?? 0} أذونات معلقة`,
  'daemon.full.session.prompting': 'قيد التوجيه',
  'daemon.full.workspace.title': 'تشخيصات مساحة العمل',
  'daemon.full.workspace.empty': 'لم يتم الإبلاغ عن تشخيصات لمساحة العمل',
  'daemon.full.auth.title': 'المصادقة',
  'daemon.full.auth.providers': 'مزودو تدفق الجهاز',
  'daemon.full.auth.pending': 'تدفقات الأجهزة المعلقة',
  'daemon.full.acp.title': 'اتصالات ACP',
  'daemon.tab.overview': 'نظرة عامة',
  'daemon.tab.usage': 'الاستخدام',
  'daemon.tab.metrics': 'المقاييس',
  'daemon.tab.diagnostics': 'التشخيصات',
  'daemon.charts.title': 'المقاييس',
  'daemon.charts.empty':
    'جارٍ جمع المقاييس… تظهر الرسوم البيانية بعد أول عينة.',
  'daemon.charts.concurrency': 'التزامن',
  'daemon.charts.activePrompts': 'المهام النشطة',
  'daemon.charts.activeSessions': 'الجلسات',
  'daemon.charts.requests': 'الطلبات',
  'daemon.charts.reqTotal': 'الإجمالي',
  'daemon.charts.reqErrors': 'الأخطاء',
  'daemon.charts.apiLatency': 'كمون API',
  'daemon.charts.promptLatency': 'كمون الموجه',
  'daemon.charts.queueWait': 'انتظار الطابور',
  'daemon.charts.promptDuration': 'المدة',
  'daemon.charts.eventLoop': 'تأخر حلقة الأحداث',
  'daemon.charts.eventLoopLag': 'التأخر p99',
  'daemon.charts.queuedPrompts': 'في الانتظار',
  'daemon.charts.reqRejected': 'المرفوضة',
  'daemon.charts.llmLatency': 'كمون LLM API',
  'daemon.charts.apiHealth': 'صحة واجهة النموذج',
  'daemon.charts.apiErrors': 'أخطاء API',
  'daemon.charts.apiRetries': 'إعادات المحاولة',
  'daemon.charts.cpu': 'المعالج (CPU)',
  'daemon.charts.pipe': 'أنبوب IPC',
  'daemon.charts.pipeIn': 'داخل',
  'daemon.charts.pipeOut': 'خارج',
  'daemon.charts.connections': 'الاتصالات',
  'daemon.charts.cpuDaemon': 'الخدمة الخلفية',
  'daemon.charts.cpuChild': 'العملية الفرعية',
  'daemon.charts.rssDaemon': 'RSS الخدمة الخلفية',
  'daemon.charts.rssChild': 'RSS العملية الفرعية',
  'daemon.charts.memory': 'الذاكرة',
  'daemon.charts.heap': 'الكومة (Heap)',
  'daemon.charts.tokens': 'استهلاك الرموز',
  'daemon.charts.tokensIn': 'الإدخال',
  'daemon.charts.tokensOut': 'الإخراج',
  'daemon.charts.peak': 'الذروة',
  'daemon.charts.syncBarLabel': 'الخط الزمني المتزامن',
  'daemon.charts.syncLive': 'مباشر',
  'daemon.charts.syncComparing': 'مقارنة',
  'daemon.charts.syncPinned': 'مثبّت',
  'daemon.charts.syncHint': 'مرّر أو انقر على أي مخطط لمحاذاة الخطوط الزمنية',
  'daemon.charts.syncClear': 'مسح',
  'daemon.charts.concurrency.help':
    'الحمل الحي عند كل عينة: الموجهات الجارية الآن، الموجهات في قائمة الانتظار (مقبولة ولم تُرسَل بعد)، والجلسات النشطة. ارتفاع الطابور فوق النشط يشير إلى ضغط خلفي.',
  'daemon.charts.requests.help':
    'حركة HTTP بين العميل والخدمة الخلفية لكل نافذة — وليست استدعاءات النموذج. إجمالي الطلبات، وتلك التي أعادت 4xx/5xx، وتلك التي رفضها محدد المعدل.',
  'daemon.charts.apiLatency.help':
    "مدة طلب HTTP بين العميل والخدمة الخلفية (p50/p95) — مدى سرعة استجابة الخدمة الخلفية، لا النموذج. قارنه مع كمون LLM API للفصل بين 'نحن بطيئون' و'النموذج بطيء'.",
  'daemon.charts.llmLatency.help':
    'رحلة ذهاب وإياب لواجهة النموذج لكل جولة (الخدمة الخلفية←النموذج←الخدمة الخلفية)، p50/p95. كمون من جهة النموذج، منفصل عن كمون HTTP API أعلاه.',
  'daemon.charts.apiHealth.help':
    'إخفاقات LLM من جهة المزود. كل محاولة فاشلة = 1 خطأ؛ وكل تراجع تلقائي = 1 إعادة محاولة. عادةً ما تمتص إعادات المحاولة أخطاء 429/5xx العابرة (الأخطاء ≈ إعادات المحاولة)؛ صعود الأخطاء فوق الإعادات يعني فشل الاستدعاءات صراحةً.',
  'daemon.charts.promptLatency.help':
    'لكل موجه (مهمة): زمن الانتظار p95 في طابور كل جلسة قبل الإرسال، وزمن التشغيل الشامل p95. ارتفاع انتظار الطابور يشير إلى ضغط خلفي.',
  'daemon.charts.eventLoop.help':
    'تأخر حلقة أحداث الخدمة الخلفية p99 لكل نافذة — إشارة تشبّع المعالج أو الحجب. التأخر العالي يعني اختناق الخدمة الخلفية وتباطؤ كل شيء.',
  'daemon.charts.cpu.help':
    'استخدام المعالج (% من جميع الأنوية) عند كل عينة: الخدمة الخلفية والعملية الفرعية ACP (حيث يجري عمل LLM/الأدوات). 0% للفرعية يعني عدم تشغيل أي عملية فرعية.',
  'daemon.charts.memory.help':
    'الذاكرة المقيمة عند كل عينة: RSS الخدمة الخلفية، وكومة V8 للخدمة الخلفية، وRSS للعملية الفرعية ACP. النمو المستمر بمرور الوقت يشير إلى تسرب.',
  'daemon.charts.pipe.help':
    'البايتات عبر أنبوب stdio من وإلى العملية الفرعية ACP لكل نافذة. الحجم المرتفع المستمر يشير إلى تبادل إطارات كثيف بين الخدمة الخلفية والعملية الفرعية.',
  'daemon.charts.connections.help':
    'اتصالات نقل العميل الحية عند كل عينة: تدفقات REST/SSE وتدفقات ACP WebSocket واتصالات ACP.',
  'daemon.charts.tokens.help':
    'رموز الإدخال (الموجه) والإخراج (الإكمال) المنسوبة إلى أدوار النموذج لكل نافذة — إنفاق النموذج عبر الزمن.',
  'daemon.usage.today': 'اليوم',
  'daemon.usage.period7d': '7أ',
  'daemon.usage.period30d': '30ي',
  'daemon.usage.rangeWeek': 'آخر 7 أيام',
  'daemon.usage.rangeMonth': 'آخر 30 يومًا',
  'daemon.usage.rangeGroup': 'فترة الملخص',
  'daemon.usage.tokensConsumed': 'رموز مستهلكة',
  'daemon.usage.sessions': 'الجلسات',
  'daemon.usage.requests': 'الطلبات',
  'daemon.usage.tools': 'الأدوات',
  'daemon.usage.changes': 'التغييرات',
  'daemon.usage.breakdownTitle': 'تفصيل الرموز',
  'daemon.usage.inputTokens': 'رموز الإدخال',
  'daemon.usage.inputHint': 'الطلب + قراءة الذاكرة المؤقتة',
  'daemon.usage.outputTokens': 'رموز الإخراج',
  'daemon.usage.outputHint': 'الرد + الاستدلال',
  'daemon.usage.cacheRead': 'قراءة الذاكرة المؤقتة',
  'daemon.usage.cacheHint': 'حصة قراءة الذاكرة المؤقتة',
  'daemon.usage.heatmapTitle': 'خريطة حرارة الرموز',
  'daemon.usage.heatmapSub': (v) =>
    `آخر ${v?.['months'] ?? 12} شهرًا · إجمالي الرموز اليومي`,
  'daemon.usage.low': 'منخفض',
  'daemon.usage.high': 'مرتفع',
  'daemon.usage.dowMon': 'إث',
  'daemon.usage.dowWed': 'أر',
  'daemon.usage.dowFri': 'جم',
  'daemon.usage.empty': 'لم يُسجّل استهلاك للرموز بعد.',
  'daemon.usage.loading': 'جارٍ تحميل الاستخدام…',
  'daemon.usage.failed': 'فشل تحميل الاستخدام',
  'daemon.usage.cellTokens': (v) =>
    `${v?.['date'] ?? ''} · الرموز: ${v?.['tokens'] ?? '0'} · الذاكرة المؤقتة: ${v?.['cache'] == null ? '—' : `${v['cache']}%`}`,
  'daemon.usage.rangeWordToday': 'اليوم',
  'daemon.usage.rangeWordWeek': '7 أيام',
  'daemon.usage.rangeWordMonth': '30 يومًا',
  'daemon.usage.modelShareTitle': 'حصة النماذج',
  'daemon.usage.modelShareSub':
    'حصة الرموز · الأخضر الفاتح يوضح قراءة الذاكرة المؤقتة',
  'daemon.usage.modelMeta': (v) =>
    `${v?.['tokens'] ?? '0'} رمز · الذاكرة المؤقتة ${v?.['cache'] ?? 0}%`,
  'daemon.usage.skillTitle': 'استدعاءات المهارات',
  'daemon.usage.skillSub': 'اسم المهارة / العدد',
  'daemon.usage.skillName': 'اسم المهارة',
  'daemon.usage.skillCount': 'العدد',
  'daemon.usage.dailyTokensTitle': 'الرموز',
  'daemon.usage.dailyTokensSub': 'إجماليات الرموز اليومية',
  'daemon.usage.dailySessionsTitle': 'الجلسات',
  'daemon.usage.dailySessionsSub': 'عدد الجلسات النشطة يوميًا',
  'delete.cannotCurrent': 'لا يمكن حذف الجلسة الحالية أثناء تشغيلها.',
  'delete.action': 'حذف',
  'delete.deleted': 'تم حذف الجلسة.',
  'delete.deletedCount': (v) =>
    `تم حذف ${arPlural(v?.['count'], '0 جلسات', 'جلسة واحدة', 'جلستان', `${v?.['count']} جلسات`, `${v?.['count']} جلسة`, `${v?.['count']} جلسة`)}.`,
  'delete.deleting': 'جارٍ الحذف...',
  'delete.failed': (v) =>
    `فشل حذف الجلسة.${v?.['reason'] ? ` ${v['reason']}` : ''}`,
  'delete.footer': '↑↓ للتنقل · Space للتحديد · Enter للحذف · Esc للإلغاء',
  'delete.noMatch': (v) => `لا توجد جلسة تطابق "${v?.['query'] ?? ''}"`,
  'delete.none': 'لا توجد جلسات لحذفها',
  'delete.allFailed': (v) =>
    `فشل حذف ${v?.['count'] ?? 0} جلسات: ${v?.['reason'] ?? 'خطأ غير معروف'}`,
  'delete.nonRemoved': 'لم يتم حذف أي جلسات.',
  'delete.notFound': 'الجلسة غير موجودة — ربما حُذفت بالفعل.',
  'delete.partialFail': (v) =>
    `تم حذف ${v?.['removed'] ?? 0}، وفشل ${v?.['failed'] ?? 0}: ${v?.['detail'] ?? 'خطأ غير معروف'}`,
  'delete.matches': (v) => `${v?.['count'] ?? 0} مطابقات`,
  'delete.pressSearch': 'اضغط / للبحث؛ Space للتحديد؛ Enter للحذف',
  'delete.selected': (v) => `${v?.['count'] ?? 0} محدد`,
  'delete.title': 'حذف الجلسة',
  'time.justNow': 'الآن',
  'time.minutesAgo': (v) => `منذ ${v?.['count'] ?? 0} د`,
  'time.hoursAgo': (v) => `منذ ${v?.['count'] ?? 0} س`,
  'time.daysAgo': (v) => `منذ ${v?.['count'] ?? 0} ي`,
  'dialog.footer.close': 'Esc للإغلاق',
  'dialog.footer.confirmCancel': 'Enter للتأكيد · Esc للإلغاء',
  'release.cannotCurrent': 'لا يمكن تحرير الجلسة النشطة الحالية.',
  'release.action': 'تحرير',
  'release.released': 'تم تحرير الجلسة بنجاح.',
  'release.failed': (v) =>
    `فشل تحرير الجلسة.${v?.['reason'] ? ` ${v['reason']}` : ''}`,
  'release.footer': '↑↓ للتنقل · Enter للتحرير · Esc للإلغاء',
  'release.inactive': 'يمكن تحرير الجلسات الحية النشطة فقط.',
  'release.inactiveBadge': 'غير نشطة',
  'release.noMatch': (v) => `لا توجد جلسة تطابق "${v?.['query'] ?? ''}"`,
  'release.matches': (v) => `${v?.['count'] ?? 0} مطابقات`,
  'release.none': 'لا توجد جلسات حية لتحريرها',
  'release.pressSearch': 'اضغط / للبحث؛ Enter يحرر الجلسة الحية المحددة',
  'release.releasing': 'جارٍ التحرير...',
  'release.title': 'تحرير الجلسة',
  'session.limit.reached':
    'تم الوصول إلى حد الجلسات الحية. حرّر جلسة خاملة، أو انتظر انتهاء العمل النشط.',
  'session.limit.release': 'تحرير الجلسات الخاملة',
  'dialog.footer.menu': 'Esc إلى القائمة',
  'dialog.footer.mcpServers':
    '↑↓ للتنقل · Enter للتفاصيل · r للتحديث · Esc للإغلاق',
  'dialog.footer.mcpSelect': '↑↓ للتنقل · Enter للاختيار · Esc للرجوع',
  'dialog.footer.modelFast':
    '↑↓ للتنقل · / للبحث · c للمخصص · Enter لتعيين النموذج السريع · Esc للإلغاء',
  'dialog.footer.navSelectCancel': '↑↓ للتنقل · Enter للاختيار · Esc للإلغاء',
  'dialog.footer.navSelectClose': '↑↓ للتنقل · Enter للاختيار · Esc للإغلاق',
  'dialog.footer.navSelectMenu': '↑↓ للتنقل · Enter للاختيار · Esc إلى القائمة',
  'dialog.footer.navOpenClose': '↑↓ للتنقل · Enter للفتح · Esc للإغلاق',
  'dialog.footer.navOpenMenu': '↑↓ للتنقل · Enter للفتح · Esc إلى القائمة',
  'dialog.footer.back': 'Esc للرجوع',
  'dialog.footer.backClose': 'Esc للإغلاق',
  'dialog.footer.saveClose':
    '↑↓ لتبديل الحقول · ⌘/Ctrl+Enter للحفظ · Esc للإغلاق',
  'dialog.footer.saveMenu':
    '↑↓ لتبديل الحقول · ⌘/Ctrl+Enter للحفظ · Esc إلى القائمة',
  'dialog.footer.search': 'اكتب للبحث · Enter للتثبيت · Esc للمسح',
  'dialog.footer.select': 'Enter للاختيار',
  'editor.escClearHint': 'اضغط Esc مرة أخرى للمسح',
  'editor.hintCommands': 'أوامر',
  'editor.hintFiles': 'ملفات',
  'editor.hintNext': 'التالي',
  'editor.hintPrev': 'السابق',
  'editor.hintSearch': 'بحث',
  'editor.noHistory': 'لا يوجد سجل مطابق',
  'editor.placeholder': 'اكتب رسالة أو مسار ملف @',
  'history.openEarlier': 'فتح السجل الأقدم',
  'history.loadEarlier': 'تحميل الأقدم',
  'history.loadNewer': 'تحميل الأحدث',
  'history.returnLatest': 'العودة إلى الأحدث',
  'history.viewUnavailable':
    'السجل غير متاح مؤقتًا أثناء إعادة اتصال الجلسة أو إصلاح نصها.',
  'history.snapshotView': 'لقطة تاريخية · للقراءة فقط',
  'history.viewError':
    'تعذر تحميل هذا القسم. حرّك موضع القراءة وأعد المحاولة، أو عُد إلى الأحدث.',
  'editor.shellPlaceholder': 'أدخل أمر طرفية',
  'editor.send': 'إرسال الرسالة',
  'editor.imagesSkipped': (v) =>
    `تم تخطي ${v?.['count'] ?? 0} ملفات لأنها غير متاحة.`,
  'editor.imagesReadFailed': (v) => `تعذرت قراءة ${v?.['count'] ?? 0} ملفات.`,
  'editor.imagesTooLarge': (v) =>
    `تجاوزت ${v?.['count'] ?? 0} ملفات الحد الأقصى لحجم المرفق.`,
  'editor.pastedTextShowInEditor': 'إظهار مضمّنًا',
  'editor.connectionDisconnected':
    'انقطع الاتصال. يُرجى المحاولة مرة أخرى بعد إعادة الاتصال.',
  'editor.processing':
    'جارٍ المعالجة. ستُوضع الرسائل الجديدة في قائمة الانتظار.',
  'editor.searchHint': '↑/↓ اختيار · tab إدراج · enter إرسال · esc إلغاء',
  'editor.searchLabel': 'بحث عكسي تفاعلي:',
  'editor.searchPlaceholder': 'اكتب للبحث...',
  'editor.historySection.pinned': 'مثبّت',
  'editor.historySection.frequent': 'الأكثر استخداماً',
  'editor.historySection.recent': 'الأخيرة',
  'editor.historyPin': 'تثبيت',
  'editor.historyUnpin': 'إلغاء التثبيت',
  'editor.historySend': 'إرسال الآن',
  'editor.historyDelete': 'إزالة من السجل',
  'editor.historyMore': 'المزيد من الإجراءات',
  'editor.historyCancel': 'إلغاء',
  'editor.historyDeletePrompt': 'هل تريد إزالة هذا الإدخال من السجل؟',
  'editor.historyDeleteConfirm': 'إزالة',
  'editor.longSessionHintShort': 'جرّب محادثة جديدة',
  'editor.longSessionHint':
    'المحادثة طويلة. قد تحصل على نتائج أفضل في محادثة جديدة.',
  'editor.continuationTitle':
    'متابعة المهمة في محادثة جديدة مع الإشارة إلى هذه المحادثة',
  'editor.continuationPrompt': 'اقرأ المحادثة السابقة ثم تابع من حيث توقفنا.',
  'editor.continuationUnavailable':
    'تعذرت قراءة المحادثة السابقة. أعد المحاولة أو أزل الإشارة.',
  'editor.continuationAttachments':
    'يمكن نقل النص ومراجع الملفات فقط. راجع المرفقات الأخرى أولا.',
  'editor.newSessionSuggestionTitle': 'يبدو هذا موضوعًا جديدًا',
  'editor.newSessionSuggestionStart': 'إرسال في جلسة جديدة',
  'editor.btwSuggestionTitle': 'يبدو هذا سؤالًا جانبيًا',
  'editor.btwSuggestionSend': 'اسأل عبر BTW',
  'quickActions.extensions': 'الامتدادات',
  'quickActions.help': 'المساعدة',
  'quickActions.auth': 'المصادقة',
  'quickActions.settings': 'الإعدادات',
  'quickActions.shellMode': 'وضع الطرفية',
  'quickActions.exitShellMode': 'إنهاء الطرفية',
  'session.missing': 'الجلسة الحالية غير موجودة',
  'session.new': 'جلسة جديدة',
  'workspace.loadFailed': 'فشل تحميل مساحة العمل',
  'workspace.notFound': 'لم يتم العثور على مساحة العمل',
  'workspace.notFoundDescription':
    'ربما أُزيلت مساحة العمل هذه أو لم يعد الرابط صالحًا.',
  'workspace.loadFailedDescription':
    'تعذر الوصول إلى خدمة مساحة العمل. تحقق من الخدمة الخلفية وحاول مرة أخرى.',
  'scheduledTasks.subtitle':
    'شغّل المهام تلقائيًا وفق جدول، أو أطلقها يدويًا في أي وقت.',
  'scheduledTasks.loading': 'جارٍ التحميل…',
  'scheduledTasks.count': (v) =>
    arPlural(
      v?.['count'],
      '0 مهام',
      'مهمة واحدة',
      'مهمتان',
      `${v?.['count']} مهام`,
      `${v?.['count']} مهمة`,
      `${v?.['count']} مهمة`,
    ),
  'scheduledTasks.refresh': 'تحديث',
  'scheduledTasks.new': 'مهمة مجدولة جديدة',
  'scheduledTasks.createViaChat': 'إنشاء عبر الدردشة',
  'scheduledTasks.chatStarter':
    'ساعدني في إعداد مهمة مجدولة متكررة (أبقِها طويلة المدى). ما أريده: ',
  'scheduledTasks.name': 'الاسم',
  'scheduledTasks.workspace': 'مساحة العمل',
  'scheduledTasks.workspaceFixedByHost': 'ثابت بواسطة المضيف',
  'scheduledTasks.session.label': 'المحادثة',
  'scheduledTasks.session.dedicated': 'محادثة مخصصة للمهمة',
  'scheduledTasks.session.current': 'المحادثة الحالية',
  'scheduledTasks.session.dedicatedHint':
    'تُحفظ عمليات التشغيل في محادثة منفصلة مُنشأة لهذه المهمة.',
  'scheduledTasks.session.currentHint':
    'تستمر عمليات التشغيل المستقبلية في المحادثة المفتوحة الآن.',
  'scheduledTasks.session.currentUnsupported':
    'الجدولة في المحادثة الحالية غير متاحة على هذه الخدمة الخلفية.',
  'scheduledTasks.session.currentUnavailable':
    'افتح محادثة قائمة قبل اختيار المحادثة الحالية.',
  'scheduledTasks.session.currentManagedUnsupported':
    'غير متاح لمحادثات Managed. تعمل المهام المجدولة في محادثات الخدمة المحلية فقط.',
  'scheduledTasks.scope.managedNotice': (v) =>
    `تعمل المهام المجدولة على الخدمة المحلية، وليس في مساحة عمل Managed (${v?.workspace ?? ''}). اختر مساحة عمل محلية قبل إنشاء مهمة.`,
  'scheduledTasks.scope.managedSessionNotice':
    'تعمل المهام المجدولة على الخدمة المحلية، وليس في محادثة Managed النشطة. اختر مساحة عمل محلية قبل إنشاء مهمة.',
  'scheduledTasks.workspace.chooseLocal': 'اختر مساحة عمل محلية…',
  'scheduledTasks.workspace.notSelected': 'غير محدد (اختر مساحة عمل محلية)',
  'scheduledTasks.workspace.localDaemonHint':
    'تعمل على الخدمة المحلية، وليس في مساحة عمل Managed النشطة.',
  'scheduledTasks.error.workspaceRequired':
    'اختر مساحة عمل محلية قبل إنشاء مهمة مجدولة.',
  'workspaceTools.service.localDaemon': 'الخدمة المحلية',
  'workspaceTools.service.managed': 'Managed',
  'workspaceTools.scope.localDaemonOnly': 'الخدمة المحلية فقط',
  'workspaceTools.scope.service': 'الخدمة',
  'autofixPrWatches.scope.managedNotice': (v) =>
    `تفحص مراقبات طلبات السحب وتعمل على الخدمة المحلية (${v?.targets ?? ''})، وليس في مساحة عمل Managed (${v?.workspace ?? ''}).`,
  'autofixPrWatches.scope.managedSessionNotice': (v) =>
    `تفحص مراقبات طلبات السحب وتعمل على الخدمة المحلية (${v?.targets ?? ''})، وليس في محادثة Managed النشطة.`,
  'autofixPr.dialog.chooseLocalWorkspace': 'اختر مساحة عمل محلية…',
  'autofixPr.dialog.workspaceRequired':
    'اختر مساحة عمل محلية قبل بدء مراقبة طلب سحب.',
  'autofixPr.dialog.localDaemonNotice':
    'تعمل مراقبات طلبات السحب على الخدمة المحلية، وليس في مساحة عمل Managed النشطة. اختر مساحة العمل المحلية المستهدفة.',
  'scheduledTasks.session.currentBusy':
    'انتظر انتهاء الدور الحالي أو التفاعل المعلق.',
  'scheduledTasks.session.currentIneligible':
    'لا يمكن لهذا النوع من المحادثات امتلاك مهمة مجدولة.',
  'scheduledTasks.session.currentWorkspaceMismatch':
    'تنتمي المحادثة الحالية إلى مساحة عمل مختلفة.',
  'scheduledTasks.session.currentAlreadyBound':
    'المحادثة الحالية مرتبطة بالفعل بمهمة مجدولة.',
  'scheduledTasks.taskId': 'معرّف المهمة',
  'scheduledTasks.schedule': 'الجدول',
  'scheduledTasks.type': 'النوع',
  'scheduledTasks.status': 'الحالة',
  'scheduledTasks.namePlaceholder': 'اختياري — يستخدم الموجه افتراضيًا',
  'scheduledTasks.prompt': 'الموجه',
  'scheduledTasks.promptPlaceholder': 'ما الذي ينبغي أن تفعله هذه المهمة؟',
  'workflowRuns.title': 'تدفقات العمل',
  'workflowRuns.saved': 'محفوظة',
  'workflowRuns.active': 'قيد التشغيل',
  'workflowRuns.history': 'السجل',
  'workflowRuns.create': 'جديد',
  'workflowRuns.refresh': 'تحديث',
  'workflowRuns.loading': 'جارٍ تحميل عمليات تشغيل سير العمل…',
  'workflowRuns.loadFailed': 'فشل تحميل عمليات تشغيل سير العمل.',
  'workflowRuns.noSession':
    'افتح جلسة في هذا المشروع لعرض عمليات تشغيل سير العمل الخاصة به.',
  'workflowRuns.emptyActive': 'لا توجد تدفقات عمل قيد التشغيل حاليًا.',
  'workflowRuns.emptyHistory': 'لا توجد عمليات تشغيل محفوظة لسير العمل بعد.',
  'workflowRuns.emptySaved':
    'لا توجد تدفقات عمل قابلة لإعادة الاستخدام محفوظة بعد.',
  'workflowRuns.emptySavedHint':
    'اختر جديد لإنشاء واحد باستخدام Qwen Code، أو احفظ تشغيلًا مكتملًا من الطرفية، أو أضف ملف .js ضمن .qwen/workflows.',
  'workflowRuns.project': 'المشروع',
  'workflowRuns.user': 'المستخدم',
  'workflowRuns.projectDescription': 'متاح في هذا المشروع',
  'workflowRuns.userDescription': 'متاح عبر المشاريع',
  'workflowRuns.extension': 'امتداد',
  'workflowRuns.extensionDescription': 'مقدّم من امتداد مثبّت',
  'workflowRuns.detail.toggle': (v) => `إظهار التفاصيل لـ ${v?.['name'] ?? ''}`,
  'workflowRuns.detail.loading': 'جارٍ تحميل تعريف سير العمل…',
  'workflowRuns.detail.unavailable': 'لم يعد تعريف سير العمل هذا متاحًا.',
  'workflowRuns.detail.loadFailed': 'تعذرت قراءة تعريف سير العمل.',
  'workflowRuns.detail.retry': 'إعادة المحاولة',
  'workflowRuns.detail.noDescription': 'لا يعلن سير العمل هذا عن وصف.',
  'workflowRuns.detail.whenToUse': 'متى يُستخدم',
  'workflowRuns.detail.metaError': (v) =>
    `تعذر تحليل كتلة البيانات الوصفية: ${v?.['error'] ?? ''}`,
  'workflowRuns.detail.phases': (v) => `المراحل (${v?.['count'] ?? 0})`,
  'workflowRuns.detail.recentRuns': 'عمليات التشغيل الأخيرة',
  'workflowRuns.detail.noRuns': 'لا توجد عمليات تشغيل في هذه الجلسة بعد.',
  'workflowRuns.detail.viewRuns': (v) =>
    `عرض ${arPlural(v?.['count'], '0 عمليات تشغيل', 'عملية تشغيل واحدة', 'عمليتي تشغيل', `${v?.['count']} عمليات تشغيل`, `${v?.['count']} عملية تشغيل`, `${v?.['count']} عملية تشغيل`)} في السجل`,
  'workflowRuns.detail.showSource': 'إظهار المصدر',
  'workflowRuns.detail.hideSource': 'إخفاء المصدر',
  'workflowRuns.run': 'تشغيل',
  'workflowRuns.starting': 'جارٍ البدء…',
  'workflowRuns.runNamed': (v) => `تشغيل ${v?.['name'] ?? ''}`,
  'workflowRuns.startFailed':
    'لم يتأكد بدء التشغيل. حدّث قائمة العناصر المحفوظة وتحقق من الثقة بمساحة العمل ومن وجود تشغيل سابق.',
  'workflowRuns.startInvalid': 'فشل التحقق من سير العمل. راجع تعريفه ومدخلاته.',
  'workflowRuns.startBusy':
    'الجلسة أو الخدمة مشغولة. انتظر انتهاء العمل الحالي ثم حدّث القائمة.',
  'workflowRuns.startAccess':
    'رُفض الوصول. تحقق من تسجيل الدخول وأذونات مساحة العمل.',
  'workflowRuns.startSession':
    'الجلسة غير متاحة. أعد الاتصال أو افتح جلسة في هذا المشروع.',
  'workflowRuns.startTimeout':
    'انتهت مهلة الطلب. ربما بدأ سير العمل. حدّث البيانات وتحقق من «قيد التشغيل» و«السجل» قبل بدء التشغيل مجددًا.',
  'workflowRuns.startUnknown':
    'تعذر تأكيد بدء التشغيل. تحقق من الاتصال ثم حدّث البيانات وراجع «قيد التشغيل» و«السجل» قبل بدء التشغيل مجددًا.',
  'workflowRuns.startUnsupported':
    'لا تدعم هذه الجلسة وسائط سير العمل. أعد الاتصال ثم حاول مرة أخرى.',
  'scheduledTasks.reference.extension': 'الامتدادات',
  'scheduledTasks.reference.skill': 'المهارات',
  'scheduledTasks.reference.mcp': 'MCP',
  'scheduledTasks.referencePicker': 'منتقي المراجع',
  'scheduledTasks.reference.remove': 'إزالة',
  'scheduledTasks.reference.loading': 'جارٍ التحميل…',
  'scheduledTasks.reference.empty': 'لا توجد عناصر متاحة.',
  'scheduledTasks.frequency': 'التكرار',
  'scheduledTasks.freq.daily': 'يوميًا',
  'scheduledTasks.freq.weekdays': 'أيام العمل',
  'scheduledTasks.freq.weekly': 'أسبوعيًا',
  'scheduledTasks.freq.hourly': 'كل ساعة',
  'scheduledTasks.freq.minutes': 'كل N دقيقة',
  'scheduledTasks.freq.custom': 'مخصص (cron)',
  'scheduledTasks.time': 'الوقت',
  'scheduledTasks.weekday': 'يوم الأسبوع',
  'scheduledTasks.interval': 'الدقائق',
  'scheduledTasks.cron': 'تعبير Cron',
  'scheduledTasks.never': 'لم يُشغّل أبدًا',
  'scheduledTasks.lastFired': (v) => `آخر تشغيل: ${v?.['when'] ?? ''}`,
  'scheduledTasks.lastChecked': (v) => `آخر فحص: ${v?.['when'] ?? ''}`,
  'scheduledTasks.runNow': 'تشغيل الآن',
  'scheduledTasks.list.search':
    'الاسم أو الطلب أو مساحة العمل أو رقم طلب السحب',
  'scheduledTasks.list.filters': 'عوامل التصفية',
  'scheduledTasks.list.clear': 'مسح عوامل التصفية',
  'scheduledTasks.list.empty': 'لا توجد مهام مطابقة',
  'scheduledTasks.list.all': 'الكل',
  'scheduledTasks.list.enabled': 'مفعّلة',
  'scheduledTasks.list.paused': 'متوقفة مؤقتًا',
  'scheduledTasks.list.attention': 'تحتاج إلى انتباه',
  'scheduledTasks.list.mode': 'وضع الجلسة',
  'scheduledTasks.list.feature': 'الميزة',
  'scheduledTasks.list.gate': 'البوابة',
  'scheduledTasks.list.webhook': 'Webhook',
  'scheduledTasks.list.watch': 'مراقبة طلبات السحب',
  'scheduledTasks.list.created': 'الأحدث أولًا',
  'scheduledTasks.list.next': 'التشغيل التالي',
  'scheduledTasks.list.recent': 'آخر تشغيل',
  'scheduledTasks.list.first': 'ما يحتاج إلى انتباه أولًا',
  'scheduledTasks.more': 'المزيد من إجراءات المهمة',
  'scheduledTasks.triggered': 'تم التفعيل',
  'scheduledTasks.noTrigger': 'لا يوجد سجل تفعيل',
  'scheduledTasks.dispatchFailed': 'فشل الإرسال · لا توجد جلسة',
  'scheduledTasks.fallback': 'تم الرجوع إلى جلسة المهمة',
  'scheduledTasks.quiet': 'البوابة صامتة · لم تُرسل المطالبة',
  'scheduledTasks.delivered': 'تم التسليم عبر البوابة',
  'scheduledTasks.runDiag.withheld': 'تم التخطي. راجع الشروط المسبقة.',
  'scheduledTasks.runDiag.gateFailed': 'فشلت البوابة. تحقق من الأمر وتبعياته.',
  'scheduledTasks.runDiag.gateBlocked':
    'حُظرت البوابة. تحقق من الثقة بمساحة العمل وأذونات الأمر.',
  'scheduledTasks.summary': 'ملخص الإعدادات',
  'scheduledTasks.advanced': 'إعدادات متقدمة',
  'scheduledTasks.sessionModel': 'استخدام نموذج الجلسة',
  'scheduledTasks.oneShotSchedule': (v) =>
    `تعمل مرة واحدة عند التطابق التالي (${v?.['schedule']})`,
  'scheduledTasks.previousCheck': (v) => `الفحص السابق · ${v?.['result']}`,
  'scheduledTasks.confirmOneShot': (v) =>
    `هل تريد تشغيل «${v?.['name']}» الآن؟ هذه هي المرة الوحيدة للتشغيل، ولن تعمل المهمة في موعدها المحدد.`,
  'scheduledTasks.nextRunLocal': (v) =>
    `التشغيل التالي: ${v?.['when']} (بالتوقيت المحلي للمتصفح)`,
  'scheduledTasks.dailyTriggers': (v) =>
    `عدد مرات التفعيل المجدولة في اليوم (24 ساعة): ${v?.['count']}.`,
  'scheduledTasks.gateTip':
    'يمكن لأمر البوابة تخطي التشغيل عند عدم وجود تغييرات.',
  'scheduledTasks.enable': 'تفعيل',
  'scheduledTasks.disable': 'تعطيل',
  'scheduledTasks.delete': 'حذف',
  'scheduledTasks.deleteConfirmTitle': 'حذف المهمة المجدولة',
  'scheduledTasks.deleteConfirm': (v) =>
    `حذف المهمة المجدولة "${v?.['name'] ?? ''}"؟`,
  'scheduledTasks.deletedSnapshot':
    'حُذفت هذه المهمة المجدولة. تُعرض اللقطة من وقت إنشائها.',
  'scheduledTasks.sessionScopedSnapshot':
    'هذه مهمة مجدولة على نطاق الجلسة. تُعرض اللقطة من وقت إنشائها.',
  'scheduledTasks.empty': 'لا توجد مهام مجدولة بعد. أنشئ واحدة للبدء.',
  'scheduledTasks.create': 'إنشاء',
  'scheduledTasks.creating': 'جارٍ الإنشاء…',
  'scheduledTasks.cancel': 'إلغاء',
  'scheduledTasks.error.invalidSchedule': 'جدول غير صالح',
  'scheduledTasks.error.workspaceUnavailable':
    'مساحة العمل المحددة غير متاحة أو غير موثوقة',
  'scheduledTasks.error.emptyPrompt': 'الموجه مطلوب',
  'scheduledTasks.error.gateUnavailable':
    'لا تقبل هذه الخدمة الخلفية تغييرات البوابة (gate)؛ تراجع عن تغيير البوابة، أو أعد الاتصال بخدمة خلفية تدعم أوامر البوابة',
  'scheduledTasks.error.promptTooLong': (v) =>
    `يتجاوز الموجه الحد البالغ ${v?.['max'] ?? 100_000} حرف`,
  'scheduledTasks.error.goalActive':
    'لا يمكن بدء مهمة مجدولة أثناء نشاط هدف (/goal).',
  'scheduledTasks.error.toggleFailed': 'فشل تحديث المهمة',
  'scheduledTasks.error.deleteFailed': 'فشل حذف المهمة',
  'scheduledTasks.edit': 'تعديل',
  'scheduledTasks.editTitle': 'تعديل المهمة المجدولة',
  'scheduledTasks.save': 'حفظ',
  'scheduledTasks.saving': 'جارٍ الحفظ…',
  'scheduledTasks.runHistory': (v) => `سجل التشغيل (${v?.['count'] ?? 0})`,
  'scheduledTasks.viewHistory': (v) => `عرض المحادثة (${v?.['count'] ?? 0})`,
  'scheduledTasks.viewHistoryEmpty': 'عرض المحادثة',
  'scheduledTasks.viewHistoryHint': 'افتح جلسة المهمة لرؤية عمليات تشغيلها',
  'scheduledTasks.runKind.catchUp': 'متأخر',
  'scheduledTasks.runKind.manual': 'يدوي',
  'scheduledTasks.runKind.withheld': 'تم تخطيه',
  'scheduledTasks.runKind.sessionDispatchFailed':
    'تعذر إنشاء جلسة جديدة ولم يُرسل الطلب. تحقق من النموذج والمجموعة قبل إعادة المحاولة.',
  'scheduledTasks.runKind.sessionDispatchFallback':
    'تعذر إنشاء جلسة جديدة فاستُخدمت جلسة المهمة. راجعها قبل إعادة المحاولة.',
  'scheduledTasks.openRunSession': 'فتح جلسة التشغيل هذه',
  'scheduledTasks.error.runFailed': 'فشل تسجيل عملية التشغيل',
  'scheduledTasks.error.oneShotConsumedButFailed':
    'حُذفت المهمة ولكن تعذر تسليم الموجه — لم تعمل أبدًا. أعد إنشاءها للمحاولة مرة أخرى.',
  'scheduledTasks.dueNow': 'مستحقة الآن',
  'scheduledTasks.dur.d': 'ي',
  'scheduledTasks.dur.h': 'س',
  'scheduledTasks.dur.m': 'د',
  'scheduledTasks.dur.s': 'ث',
  'scheduledTasks.runIn': 'التشغيل في',
  'scheduledTasks.sessionMode.persistent': 'جلسة مهمة مستمرة',
  'scheduledTasks.sessionMode.perRun.hint':
    'يحصل كل تشغيل على سياق نظيف ومحادثته الخاصة.',
  'scheduledTasks.sessionMode.persistent.hint':
    'تستمر كل عمليات التشغيل في محادثة المهمة نفسها.',
  'scheduledTasks.model': 'النموذج',
  'scheduledTasks.model.workspaceDefault': 'افتراضي مساحة العمل',
  'scheduledTasks.model.hint':
    'يُطبّق النموذج المحدد عند إنشاء كل جلسة تشغيل جديدة.',
  'scheduledTasks.group': 'مجموعة الجلسات',
  'scheduledTasks.group.none': 'بلا مجموعة',
  'scheduledTasks.group.create': 'إنشاء مجموعة جديدة…',
  'scheduledTasks.group.name': 'اسم المجموعة الجديدة',
  'scheduledTasks.group.color': 'لون المجموعة',
  'scheduledTasks.group.hint': 'تُوضع كل محادثة تشغيل في هذه المجموعة.',
  'scheduledTasks.group.nameRequired': 'أدخل اسمًا للمجموعة الجديدة.',
  'scheduledTasks.routing.loading': 'جارٍ تحميل النماذج والمجموعات…',
  'scheduledTasks.delivery.channel': 'قناة التسليم',
  'scheduledTasks.delivery.addChannel': 'إضافة قناة للتسليم',
  'scheduledTasks.delivery.chooseChannel': 'اختر قناة',
  'scheduledTasks.delivery.removeChannel': (v) =>
    `إزالة ${v?.['channel'] ?? ''}`,
  'scheduledTasks.delivery.multiHint':
    'أرسل الرد النهائي للتشغيل المجدول الناجح إلى كل وجهة محددة.',
  'scheduledTasks.delivery.limit': (v) =>
    `الحد الأقصى لعدد القنوات هو ${v?.['count'] ?? 0}.`,
  'scheduledTasks.delivery.configuredGroupHint':
    'تُرسل الرسائل إلى المجموعة المهيّأة لهذه القناة.',
  'scheduledTasks.delivery.configuredEndpointHint':
    'تُرسل الرسائل إلى نقطة النهاية المهيّأة لهذه القناة.',
  'scheduledTasks.delivery.endpoint': 'نقطة النهاية',
  'scheduledTasks.delivery.configuredHint':
    'تُرسل الرسائل إلى الوجهة المهيّأة لهذه القناة.',
  'scheduledTasks.delivery.useConfiguredDestination': 'استخدام الوجهة المهيّأة',
  'scheduledTasks.delivery.differentConfiguredDestination':
    'تختلف هذه الوجهة المحفوظة عن الوجهة المهيّأة للقناة.',
  'scheduledTasks.delivery.off': 'التسليم متوقف',
  'scheduledTasks.delivery.hint':
    'أرسل الرد النهائي لأي تشغيل مجدول ناجح إلى هذه الوجهة. يعتمد التسليم على القناة ولا يضمن الاستلام.',
  'scheduledTasks.delivery.unavailable':
    'لا تدعم هذه الخدمة الخلفية تغييرات تسليم القناة.',
  'scheduledTasks.delivery.discardChanges': 'تجاهل تغييرات التسليم',
  'scheduledTasks.delivery.perRun':
    'لا تدعم الجلسة الجديدة لكل تشغيل تسليم القناة. اختر جلسة مستمرة أو أوقف التسليم قبل الحفظ.',
  'scheduledTasks.delivery.required': 'اختر قناة وأدخل معرّف الوجهة.',
  'scheduledTasks.delivery.whitespace':
    'يحتوي هذا المعرّف على مسافات بادئة أو لاحقة، وسيتم إرسالها كجزء من الوجهة.',
  'scheduledTasks.delivery.trimWhitespace': 'إزالة المسافات المحيطة',
  'scheduledTasks.delivery.loading': 'جارٍ تحميل القنوات…',
  'scheduledTasks.delivery.loadingContacts': 'جارٍ تحميل الوجهات المقترحة…',
  'scheduledTasks.delivery.channelsFailed':
    'تعذر تحميل القنوات. أغلق النموذج وأعد فتحه للمحاولة مرة أخرى؛ التسليم الحالي محفوظ.',
  'scheduledTasks.delivery.noChannels':
    'لم تُهيّأ أي قنوات في مساحة العمل هذه. هيّئ قناة في القنوات أولًا.',
  'scheduledTasks.delivery.targetUnavailable':
    'هذه القناة غير متاحة في مساحة العمل هذه. تبقى الوجهة المحفوظة؛ يمكنك اختيار قناة أخرى أو إيقاف التسليم.',
  'scheduledTasks.delivery.notObserved':
    'هذه الوجهة ليست ضمن الاقتراحات الحديثة. معرّفها محفوظ؛ اكتشاف جهات الاتصال غير مطلوب للتسليم.',
  'scheduledTasks.delivery.suggestion': 'الوجهة المقترحة',
  'scheduledTasks.delivery.manual': 'أدخل معرّف الوجهة أدناه',
  'scheduledTasks.delivery.contactsFailed':
    'تعذر تحميل الاقتراحات. لا يزال بإمكانك إدخال معرّف الوجهة؛ التسليم الحالي محفوظ.',
  'scheduledTasks.delivery.suggestionsHint':
    'تأتي الاقتراحات من جهات الاتصال المرصودة حديثًا. يمكنك أيضًا إدخال معرّف مستخدم أو محادثة معروف تدعمه القناة.',
  'scheduledTasks.delivery.type': 'نوع الوجهة',
  'scheduledTasks.delivery.id': 'معرّف الوجهة',
  'scheduledTasks.delivery.user': 'مستخدم',
  'scheduledTasks.delivery.chat': 'محادثة',
  'scheduledTasks.delivery.cardPrefix': 'التسليم:',
  'scheduledTasks.gate': 'أمر البوابة (اختياري)',
  'scheduledTasks.gatePlaceholder':
    'مثلًا ./check-pr.sh 15057 — أمر يطبع فقط ما تغيّر',
  'scheduledTasks.gate.hint':
    'يعمل من دليل المشروع قبل كل إطلاق مجدول، خارج النموذج. الخروج 0 مع مخرجات يوقظ الجلسة مع إرفاق تلك المخرجات كبيانات؛ الخروج 0 دون شيء على stdout يتخطى الإطلاق دون دور؛ الخروج غير الصفري يبلغ عن stderr فقط، وفقط عندما تبدأ البوابة بالفشل. يعمل دون مراقبة فقط حيث تشغّل الجلسة الأمر نفسه دون سؤال — قاعدة Monitor(…) أو Bash(…) محفوظة، أو أمر للقراءة فقط، أو جلسة auto أو yolo؛ وإلا يُحظر كل إطلاق.',
  'scheduledTasks.gate.cardPrefix': 'البوابة:',
  'watchManagement.all': 'الكل',
  'watchManagement.attention': 'تحتاج إلى انتباه',
  'watchManagement.fixing': 'جارٍ الإصلاح',
  'watchManagement.normal': 'قيد المراقبة',
  'watchManagement.ended': 'منتهية',
  'watchManagement.search': 'ابحث بالرقم أو المستودع أو عنوان الجلسة',
  'watchManagement.noResults': 'لا توجد مراقبات مطابقة',
  'prLinks.bound': 'مرتبط',
  'prLinks.verify': 'مراقبة Verify',
  'prLinks.unknown': 'غير معروف',
  'prLinks.partial': 'بعض روابط PR أو سجل Channel غير متاحة.',
  'prLinks.threads': 'مناقشات مراجعة غير محلولة',
  'prLinks.conflicts': 'حالة الدمج',
  'prLinks.history': 'أحدث Channel',
  'prLinks.mergeable.mergeable': 'قابل للدمج',
  'prLinks.mergeable.conflicting': 'يوجد تعارض',
  'prLinks.lifecycle.link': 'ربط المهمة (تعطيل عند الإغلاق أو الدمج)',
  'prLinks.lifecycle.pause': 'إيقاف المهمة مؤقتًا',
  'prLinks.lifecycle.resume': 'استئناف المهمة',
  'prLinks.lifecycle.stop': 'تعطيل وإلغاء الربط',
  'prLinks.lifecycle.stale': 'تغيّرت المهمة — حدّث وأعد المحاولة.',
  'prLinks.lifecycle.unlinked': 'غير مرتبطة',
  'prLinks.role.fix': 'إصلاح تلقائي',
  'prLinks.role.review': 'مراجعة',
  'prLinks.role.verify': 'تحقق',
  'prLinks.state.active': 'نشطة',
  'prLinks.state.paused': 'متوقفة مؤقتًا',
  'prLinks.state.closed': 'مغلق',
  'prLinks.state.merged': 'مدمج',
  'prLinks.state.disabled': 'معطّلة',
  'autofixPrWatches.rowKind': 'إصلاح تلقائي',
  'watchManagement.here': 'هذه الجلسة',
  'watchManagement.other': 'جلسة أخرى',
  'watchManagement.interval': (v) => `كل ${v?.minutes} دقيقة`,
  'watchManagement.inPlace': 'في المكان نفسه',
  'watchManagement.worktree': 'شجرة عمل منفصلة',
  'watchManagement.reply': 'الرد',
  'watchManagement.resolve': 'حل المناقشات',
  'watchManagement.on': 'مفعّل',
  'watchManagement.off': 'معطّل',
  'watchManagement.passing': 'نجحت فحوصات CI',
  'watchManagement.none': 'لا توجد فحوصات',
  'autofixPrWatches.title': 'مراقبات طلبات السحب',
  'autofixPrWatches.description':
    'الجلسات المرتبطة ومراقبات Verify وAutofix وأحدث أحداث GitHub Channel. المراقبة لا تعني قيد التشغيل.',
  'autofixPrWatches.empty':
    'لا توجد مراقبة /autofix-pr بعد. شغّل /autofix-pr <PR> في جلسة لبدء واحدة.',
  'autofixPrWatches.loadFailed': 'تعذر تحميل مراقبات طلبات السحب',
  'autofixPrWatches.unreadable': (v) =>
    `تعذرت قراءة مراقبة PR #${v?.['pr'] ?? ''}: ${v?.['error'] ?? ''}`,
  'autofixPrWatches.phase.merged': 'دُمج PR — يمكن إيقاف المراقبة',
  'autofixPrWatches.phase.closed': 'أُغلق PR — يمكن إيقاف المراقبة',
  'autofixPrWatches.phase.ended': (v) => `توقفت: ${v?.['reason'] ?? ''}`,
  'autofixPrWatches.phase.unscheduled': 'لا يوجد فحص مجدول',
  'autofixPrWatches.phase.fixing': (v) =>
    `جارٍ الإصلاح في الخلفية (${v?.['minutes'] ?? 0} د)`,
  'autofixPrWatches.phase.fixingStarting': 'جارٍ الإصلاح في الخلفية',
  'autofixPrWatches.phase.abandonedFix':
    'تُرك إصلاح في الخلفية — ستعيده الجولة التالية',
  'autofixPrWatches.phase.watching': 'قيد المراقبة',
  'autofixPrWatches.phase.idle': 'لم يُفحص مؤخرًا',
  'autofixPrWatches.health.initializing': 'الفحص الأول',
  'autofixPrWatches.health.watching': 'المراقبة تعمل',
  'autofixPrWatches.health.fixing': 'جارٍ الإصلاح',
  'autofixPrWatches.health.stalled': 'انقطعت المراقبة',
  'autofixPrWatches.health.degraded': 'مراقبة محدودة',
  'autofixPrWatches.health.needs_human': 'يتطلب قرارك',
  'autofixPrWatches.health.paused': 'متوقفة مؤقتًا',
  'autofixPrWatches.health.completed': 'مكتملة',
  'autofixPrWatches.manualRecovery':
    'لا يمكن الاستئناف هنا. تحقق من طلب السحب وجدول المراقبة في الجلسة الأصلية قبل الاستئناف.',
  'autofixPrWatches.pushes': (v) =>
    `الدفعيات ${v?.['count'] ?? 0}/${v?.['max'] ?? 0}`,
  'autofixPrWatches.lastCheck': (v) => `آخر فحص ${v?.['when'] ?? ''}`,
  'autofixPrWatches.neverChecked': 'لم يُفحص بعد',
  'autofixPrWatches.lastRound': (v) => `آخر جولة ${v?.['when'] ?? ''}`,
  'autofixPrWatches.needsHuman': (v) =>
    `يحتاج إلى قرارك (${v?.['count'] ?? 0})`,
  'autofixPrWatches.staleTask':
    'لم تعد هذه المهمة تقود المراقبة؛ ستتوقف عند إطلاقها التالي.',
  'autofixPrWatches.resume': 'استئناف المراقبة',
  'autofixPrWatches.resumeHint': (v) =>
    `يشغّل /autofix-pr resume ${v?.['pr'] ?? ''} لاستئناف المراقبة`,
  'autofixPrWatches.resumeFailed': 'تعذر استئناف المراقبة',
  'autofixPrWatches.fleetPaused': 'تم إيقاف جميع مراقبات PR مؤقتاً.',
  'autofixPrWatches.openSession': 'فتح الجلسة',
  'autofixPrWatches.stop': 'إيقاف المراقبة',
  'autofixPrWatches.stopHint': (v) =>
    `يشغّل /autofix-pr stop ${v?.['pr'] ?? ''} في الجلسة التي تملك المراقبة`,
  'autofixPrWatches.outsideDaemon':
    'مملوكة لجلسة خارج Web Shell هذا (ربما طرفية): أوقفها هناك.',
  'autofixPrWatches.stopFailed': 'تعذر إيقاف المراقبة',
  'autofixPrWatches.noOwner': (v) =>
    `لا تشغّلها أي جلسة في Web Shell هذا. في جلسة ضمن مساحة عملها، ينظفها /autofix-pr stop ${v?.['pr'] ?? ''}، أو يعيد /autofix-pr resume ${v?.['pr'] ?? ''} تشغيلها.`,
  'scheduledTasks.gate.notRunYet': 'لم تعمل البوابة بعد',
  'scheduledTasks.gate.neverDelivered': 'أبدًا',
  'scheduledTasks.gate.lastFailed': 'فشل آخر تشغيل',
  'scheduledTasks.gate.lastBlocked': 'محظور',
  'scheduledTasks.gate.status': (v) =>
    `صامت ×${v?.['quiet'] ?? 0} · آخر تسليم ${v?.['delivered'] ?? 'أبدًا'} · ${arPlural(v?.['failures'], '0 إخفاقات', 'إخفاق واحد', 'إخفاقان', `${v?.['failures']} إخفاقات`, `${v?.['failures']} إخفاقًا`, `${v?.['failures']} إخفاق`)}`,
  'scheduledTasks.runKind.gateFailed': 'فشلت البوابة',
  'scheduledTasks.runKind.gateBlocked': 'حُظرت البوابة',
  'turnOutputs.imagePreview': 'معاينة الصورة',
  'turnOutputs.reviewLatest': 'عرض تغييرات الملفات الأخيرة',
  'codeReview.authoritativeVerdict': 'الحكم المعتمد',
  'codeReview.targetEffort': (v) =>
    `الهدف: ${v?.['target'] ?? ''} · الجهد: ${v?.['effort'] ?? ''}`,
  'codeReview.openReport': 'فتح تقرير Markdown',
  'codeReview.loadingReport': 'جارٍ تحميل تقرير Markdown...',
  'codeReview.back': 'العودة إلى المراجعة',
  'codeReview.reviewCounts': 'أعداد المراجعة',
  'codeReview.total': 'الإجمالي',
  'codeReview.confidence': (v) => `ثقة ${v?.['value'] ?? ''}`,
  'codeReview.held': 'مُعلّقة',
  'codeReview.heldByMeasurement': 'مُستبعدة من المستوى الحرج بالقياس',
  'codeReview.caps': 'الحدود القصوى',
  'codeReview.none': 'لا شيء',
  'codeReview.severity': 'الخطورة',
  'codeReview.confidenceLabel': 'الثقة',
  'codeReview.all': 'الكل',
  'codeReview.noMatches': 'لا تطابق أي ملاحظات هذه المرشحات.',
  'codeReview.source': (v) => `المصدر: ${v?.['value'] ?? ''}`,
  'codeReview.failureScenario': 'سيناريو الفشل',
  'codeReview.witness': 'الدليل (Witness)',
  'codeReview.suggestedFix': 'الإصلاح المقترح',
  'codeReview.fixWitness': 'دليل الإصلاح',
  'codeReview.outcome': 'النتيجة',
  'codeReview.locations': 'المواقع',
  'codeReview.evidence': 'الأدلة',
  'codeReview.notLinked': 'غير مرتبط',
  'codeReview.loadErrorTitle': 'تعذر عرض مراجعة الشيفرة',
  'codeReview.loading': 'جارٍ تحميل مراجعة الشيفرة...',
  'codeReview.artifactTruncated':
    'عنصر مراجعة الشيفرة مقتطع ولا يمكن التحقق من صحته.',
  'codeReview.reportTruncated': 'تقرير Markdown مقتطع.',
  'codeReview.unavailable': (v) =>
    `لم تعد مراجعة الشيفرة هذه معتمدة لأن حالة عنصرها هي ${v?.['status'] ?? 'غير معروفة'}. أعد توليد المراجعة لعرضها.`,
  'codeReview.workspaceRequired':
    'يجب أن تكون عناصر مراجعة الشيفرة ملفات قابلة للقراءة في مساحة العمل.',
  'sideTask.title': 'مهمة جانبية',
  'sideTask.description': 'عرض المهام الجانبية أو إنشاؤها',
  'sideTask.listLoadFailed': 'تعذّر تحميل المهام الجانبية النشطة',
  'sideTask.new': 'جديد',
  'sideTask.create': 'مهمة جانبية جديدة',
  'sideTask.archiveCompleted': 'أرشفة المكتملة',
  'sideTask.archiveUnavailable': 'يمكن أرشفة المهام الجانبية المكتملة فقط.',
  'webPreview.title': 'معاينة الويب',
  'webPreview.openHint': 'معاينة تطبيقات الويب',
  'webPreview.address': 'رابط التطوير',
  'webPreview.open': 'فتح',
  'webPreview.refresh': 'تحديث المعاينة',
  'webPreview.desktop': 'عرض سطح المكتب',
  'webPreview.mobile': 'عرض الجوال (390 px)',
  'webPreview.external': 'فتح خارجيًا',
  'webPreview.frame': 'إطار معاينة الويب',
  'webPreview.savedFrame': 'نسخة صفحة ويب محفوظة',
  'webPreview.savedUnavailable':
    'هذه النسخة المحفوظة مفقودة أو تغيّرت. لا يمكن فتحها.',
  'webPreview.savedLoadFailed':
    'تعذر تحميل هذه النسخة المحفوظة. حاول مرة أخرى.',
  'webPreview.page': 'معاينة التطبيق',
  'webPreview.empty': 'ابدأ خادم التطوير الخاص بك، ثم أدخل رابطه أعلاه.',
  'webPreview.reachable':
    'استخدم عنوانًا يستطيع هذا المتصفح الوصول إليه. لخادم بعيد، استخدم رابطه المتاح أو إعادة توجيه منفذ قائمة.',
  'webPreview.fallback':
    'صفحة فارغة؟ تحقق من الخادم أو افتحه خارجيًا. يستخدم العنوان والتحديث رابط الإدخال.',
  'webPreview.live':
    'صفحة حية. يؤدي فتح رابط من رسالة سابقة إلى عرض محتواه الحالي، وليس نسخة محفوظة.',
  'webPreview.invalidUrl':
    'استخدم عنوان تطوير HTTP/HTTPS منفصلًا باسم مضيف أو عنوان IPv4، دون بيانات تسجيل دخول. لا يمكن معاينة عناوين Web Shell والخدمة الخلفية.',
  'webPreview.reuse': 'إعادة استخدام المعاينة الفارغة',
  'webPreview.new': 'معاينة ويب جديدة',
  'webPreview.services.heading': 'فتح معاينة من هذه الجلسة',
  'webPreview.services.monitor': 'مخرجات المهمة',
  'webPreview.services.published': 'منشور',
  'webPreview.services.local':
    'يشير localhost و127.0.0.1 إلى جهاز هذا المتصفح، وليس إلى مساحة عمل بعيدة.',
  'webPreview.inspect': 'فحص',
  'webPreview.inspectHint':
    'انقر فوق أي عنصر في المعاينة لإرسال محدد CSS وHTML الخاص به إلى المحادثة',
  'webPreview.inspectLoopbackOnly':
    'يتوفر الفحص لخوادم التطوير المحلية فقط (localhost / 127.0.0.1)',
  'webPreview.inspectActive':
    'وضع الفحص نشط — انقر على عنصر لإرساله إلى المحادثة (Shift+نقر للاختيار المتعدد، Esc للإلغاء).',
  'webPreview.diagnostics': 'وحدة التحكم',
  'webPreview.diagnosticsHint':
    'التقاط أخطاء وحدة التحكم واستثناءات وقت التشغيل من هذه المعاينة',
  'webPreview.diagnosticsEmpty': 'لم يتم التقاط أي تحذيرات أو أخطاء تشغيل بعد.',
  'webPreview.sendDiagnostics': 'إرسال إلى المحادثة',
  'webPreview.clearDiagnostics': 'مسح التشخيصات الملتقطة',
  'webPreview.bridgeFailed': 'تعذر بدء جسر فحص المعاينة المحلية.',
  'webPreview.stopCapture': 'إيقاف الالتقاط',
  'webPreview.stopCaptureHint':
    'إلغاء جلسة جسر الفحص والعودة إلى المعاينة المباشرة',
  'terminal.title': 'الطرفية',
  'terminal.tabs.new': 'طرفية جديدة',
  'terminal.tabs.rename': 'إعادة تسمية الطرفية',
  'terminal.tabs.close': 'إنهاء وإغلاق',
  'terminal.tabs.confirm':
    'هل تريد إنهاء هذه الطرفيات وإغلاقها؟ قد تتوقف الأوامر الجارية. لإبقائها قيد التشغيل، اطوِ اللوحة بدلاً من ذلك.',
  'terminal.tabs.duplicateTitle': 'توجد طرفية بهذا الاسم بالفعل.',
  'terminal.surface.connecting': 'جارٍ الاتصال…',
  'terminal.surface.reconnecting': 'جارٍ إعادة الاتصال…',
  'terminal.surface.restoring': 'جارٍ الاستعادة…',
  'terminal.surface.connected': 'متصل',
  'terminal.surface.failed': 'فشلت الطرفية',
  'terminal.surface.restart': 'إعادة التشغيل',
  'terminal.surface.cwd': 'مجلد البدء',
  'terminal.surface.copyPath': 'نسخ مجلد البدء',
  'terminal.surface.search': 'البحث في الطرفية',
  'terminal.surface.previous': 'التطابق السابق',
  'terminal.surface.next': 'التطابق التالي',
  'terminal.surface.case': 'مطابقة حالة الأحرف',
  'terminal.surface.regex': 'تعبير نمطي',
  'terminal.surface.invalid': 'تعبير غير صالح',
  'terminal.surface.clear': 'مسح الشاشة',
  'terminal.surface.copy': 'نسخ التحديد',
  'terminal.surface.paste': 'لصق',
  'terminal.surface.preview':
    'قد يؤدي لصق عدة أسطر إلى تنفيذ أوامر. هل تريد اللصق؟',
  'terminal.surface.clipboard': 'الحافظة غير متاحة',
  'terminal.surface.copied': 'تم النسخ',
  'terminal.open': 'فتح طرفية',
  'terminal.notice.exited': (v) =>
    `انتهت العملية برمز الخروج ${v?.['exitCode'] ?? '?'}`,
  'terminal.notice.error': (v) => `خطأ: ${v?.['message'] ?? ''}`,
  'terminal.notice.unknownError': 'خطأ غير معروف',
  'terminal.notice.reconnecting': 'انقطع الاتصال — جارٍ إعادة الاتصال…',
  'terminal.notice.lost': 'لم تعد هذه الطرفية متاحة.',
  'terminal.notice.protocolMismatch':
    'تغيّر بروتوكول الطرفية؛ أعد تشغيل الخدمة الخلفية وأعد تحميل هذه الصفحة.',
  'localFiles.title': 'الملفات المحلية',
  'localFiles.trigger': 'الملفات المحلية',
  'localFiles.hint':
    'يتيح لهذه الجلسة قراءة دليل واحد على جهازك والكتابة إليه. تبقى الملفات على كمبيوترك؛ ولا يُرسل إلى الوكيل إلا ما يطلبه.',
  'localFiles.connect': 'ربط دليل…',
  'localFiles.reconnect': 'إعادة الربط',
  'localFiles.disconnect': 'فصل',
  'localFiles.openInNewTab': 'فتح في علامة تبويب جديدة',
  'localFiles.directory': 'الدليل',
  'localFiles.browser.title': 'تصفح الملفات المحلية',
  'localFiles.browser.description': 'تصفح الملفات في الدليل المحلي المرتبط.',
  'localFiles.browser.search': 'البحث عن الملفات',
  'localFiles.browser.close': 'إغلاق متصفح الملفات',
  'localFiles.browser.copyPath': 'نسخ المسار',
  'localFiles.browser.pathCopied': 'تم نسخ المسار',
  'localFiles.browser.pathCopyFailed': 'تعذر نسخ المسار',
  'localFiles.browser.reference': 'إدراج مرجع',
  'localFiles.staleReference':
    'لم يعد مرجع الملف المحلي صالحًا. أزل المرجع واختر الملف مرة أخرى.',
  'localFiles.browser.selectFile': 'اختر ملفًا لمعاينة محتواه.',
  'localFiles.browser.loading': 'جارٍ التحميل…',
  'localFiles.browser.empty': 'لم يتم العثور على ملفات.',
  'localFiles.browser.noMatches': 'لا توجد ملفات مطابقة.',
  'localFiles.browser.retry': 'إعادة المحاولة',
  'localFiles.browser.emptyDirectory': 'الدليل فارغ',
  'localFiles.browser.truncated':
    'بعض العناصر مخفية لأن محتويات هذا الدليل مقتطعة.',
  'localFiles.browser.previewLoading': 'جارٍ تحميل الملف…',
  'localFiles.browser.previewTruncated':
    'تم اقتطاع المعاينة؛ يحتوي الملف على مزيد من المحتوى.',
  'localFiles.browser.emptyFile': '(ملف فارغ)',
  'localFiles.browser.lines': (v) =>
    arPlural(
      v?.['count'],
      '0 أسطر',
      'سطر واحد',
      'سطران',
      `${v?.['count']} أسطر`,
      `${v?.['count']} سطرًا`,
      `${v?.['count']} سطر`,
    ),
  'localFiles.browser.expand': 'توسيع',
  'localFiles.browser.collapse': 'طي',
  'localFiles.examples': 'إدراج مطالبة',
  'localFiles.analyze': 'اشرح بنية الدليل المحلي المرتبط بهذه الجلسة.',
  'localFiles.search': 'ابحث في الدليل المحلي المرتبط بهذه الجلسة عن: ',
  'localFiles.readme':
    'اكتب مسودة ملف README للدليل المحلي المرتبط بهذه الجلسة.',
  'localFiles.tools': (v) =>
    arPlural(
      v?.['count'],
      '0 أدوات',
      'أداة واحدة',
      'أداتان',
      `${v?.['count']} أدوات`,
      `${v?.['count']} أداة`,
      `${v?.['count']} أداة`,
    ),
  'localFiles.status.idle': 'غير متصل',
  'localFiles.status.connecting': 'جارٍ الاتصال…',
  'localFiles.status.registering': 'جارٍ التسجيل…',
  'localFiles.status.connected': 'متصل',
  'localFiles.status.reconnecting': 'جارٍ إعادة الاتصال…',
  'localFiles.status.heldElsewhere': 'متصل في علامة تبويب أخرى',
  'localFiles.status.needsSession': 'في انتظار جلسة',
  'localFiles.status.needsGesture': 'أعد الربط للمتابعة',
  'localFiles.status.failed': 'فشل',
  'localFiles.status.unavailable': 'غير متاح هنا',
  'localFiles.status.resolving': 'جارٍ التحديد…',
  'localFiles.needsSessionHint':
    'ابدأ جلسة أولًا. يرتبط الجسر بجلسة واحدة بالضبط، فلا تتمكن أي جلسة أخرى من الوصول إلى ملفاتك.',
  'localFiles.blocker.insecureContext': (v) =>
    v?.['localPort'] !== undefined
      ? `هذه الصفحة ليست سياقًا آمنًا، لذا لن يمنح المتصفح حق الوصول إلى الملفات المحلية. قدّم Web Shell عبر https، أو شغّل أمر نفق SSH المنسوخ وافتح http://localhost:${v['localPort']}.`
      : 'هذه الصفحة ليست سياقًا آمنًا، لذا لن يمنح المتصفح حق الوصول إلى الملفات المحلية. قدّم Web Shell عبر https، أو مرّر منفذ الخدمة الخلفية عبر SSH وافتح http://localhost:<port>.',
  'localFiles.blocker.crossOriginFrame':
    'الوصول إلى الملفات المحلية محجوب داخل إطار عبر مصدر مختلف. افتح Web Shell في علامة تبويب متصفح مستقلة لربط دليل.',
  'localFiles.blocker.unsupportedBrowser':
    'لا يدعم هذا المتصفح واجهة File System Access API. استخدم Chrome أو Edge لربط دليل محلي.',
  'localFiles.blocker.mobileUnsupported':
    'لا يستطيع هذا المتصفح المحمول ربط دليل محلي. افتح Web Shell على حاسوب مكتبي باستخدام Chrome أو Edge.',
  'localFiles.blocker.mobileInsecureContext':
    'هذه الصفحة ليست سياقًا آمنًا، لذا لن يمنح المتصفح حق الوصول إلى الملفات المحلية. افتح Web Shell عبر https في Chrome 132+ على Android، أو استخدم Chrome أو Edge على حاسوب مكتبي (متصفحات iOS لا تدعم الوصول إلى الأدلة).',
  'localFiles.blocker.workspaceIneligible':
    'لا تستطيع مساحة عمل هذه المحادثة استضافة دليل محلي (مساحة عمل غير موثوقة أو حية). استخدم جلسة في مساحة عمل عادية موثوقة بدلًا من ذلك.',
  'localFiles.blocker.workspaceResolving':
    'لم يُعرف بعد أي مساحة عمل تنتمي إليها هذه المحادثة.',
  'localFiles.blocker.unsupportedDaemon':
    'لا تعلن هذه الخدمة الخلفية عن جسر نظام ملفات العميل (client_mcp_over_ws). شغّل الخدمة الخلفية مع QWEN_SERVE_CLIENT_MCP_OVER_WS=1 لتفعيل الملفات المحلية.',
  'localFiles.changeDirectory': 'تغيير الدليل…',
  'localFiles.session': 'الجلسة',
  'localFiles.newSession': 'جلسة جديدة',
  'localFiles.retry': 'إعادة المحاولة',
  'localFiles.copyStartupCommand': 'نسخ أمر البدء',
  'localFiles.copyTunnelCommand': 'نسخ أمر نفق SSH',
  'localFiles.copied': 'تم نسخ الأمر',
  'localFiles.copyFailed': 'تعذر نسخ الأمر',
  'localFiles.changeDirectoryFailed':
    'تعذر تغيير الدليل. الدليل الحالي ما زال متصلًا.',
  'localFiles.changeDirectoryDeferred':
    'تم حفظ تغيير الدليل. ويسري بعد انتهاء تحديد مساحة العمل؛ وحتى ذلك الحين يبقى الدليل الحالي متصلًا.',
  'localFiles.gestureToast': (v) =>
    v?.['name']
      ? `يحتاج الدليل المحلي "${v['name']}" إلى إعادة الربط. افتح الملفات المحلية لمنح الوصول مرة أخرى.`
      : 'تحتاج الملفات المحلية إلى إعادة الربط. افتح الملفات المحلية لمنح الوصول مرة أخرى.',
  'rightPanel.add': 'إضافة لوحة',
  'attachment.showPreview': 'معاينة',
  'attachment.showSource': 'المصدر',
  'attachment.previewUnsupported': 'المعاينة غير متاحة لهذا النوع من الملفات.',
  'attachment.readFailed': 'فشلت قراءة المرفق.',
  'attachment.loadingFile': 'جارٍ تحميل الملف...',
  'attachment.loadingPreview': 'جارٍ تحميل المعاينة...',
  'sideTask.creating': 'جارٍ إنشاء مهمة جانبية…',
  'sideTask.createFailed': 'فشل إنشاء المهمة الجانبية',
  'sideTask.commandsLoadingTimedOut':
    'لا تزال معلومات الأوامر غير متاحة. تم الاحتفاظ بموجه مهمتك الجانبية وسيُتحقق منه عند تحميلها.',
  'sideTask.promptFailed': 'فشل إرسال سؤال المهمة الجانبية',
  'sideTask.renameFailed': 'فشلت تسمية المهمة الجانبية',
  'turnOutputs.previousTurn': 'الدور السابق',
  'turnOutputs.fileCount': (v) =>
    arPlural(
      v?.['count'],
      '0 ملفات',
      'ملف واحد',
      'ملفان',
      `${v?.['count']} ملفات`,
      `${v?.['count']} ملفًا`,
      `${v?.['count']} ملف`,
    ),
  'turnOutputs.openFileTree': 'فتح شجرة الملفات',
  'turnOutputs.closeFileTree': 'إغلاق شجرة الملفات',
  'sidebar.label': 'الشريط الجانبي لمساحة العمل',
  'sidebar.home': 'الرئيسية',
  'sidebar.channelSettings': 'الإعدادات',
  'sidebar.liveSettings': 'الإعدادات',
  'sidebar.liveSettingsUnavailable':
    'إعدادات المباشر غير متاحة على هذا الخادم.',
  'sidebar.more': 'المزيد',
  'sidebar.navigation': 'التنقل الرئيسي',
  'sidebar.toggleMenu': 'تبديل القائمة',
  'sidebar.newTask': 'جلسة جديدة',
  'sidebar.newWorktreeTask': 'جلسة شجرة عمل جديدة',
  'sidebar.moveWorkspaceUp': 'تحريك لأعلى',
  'sidebar.moveWorkspaceDown': 'تحريك لأسفل',
  'sidebar.plugins': 'الإضافات',
  'sidebar.channels': 'القنوات',
  'sidebar.channelEvents': 'أحداث القنوات',
  'sidebar.sessionSource': 'مصدر الجلسة',
  'sidebar.archiveSessionSource': 'مصدر الجلسة المؤرشفة',
  'sidebar.sessionSource.tasks': 'المهام',
  'sidebar.sessionSource.channels': 'القنوات',
  'sidebar.channelType.other': 'قنوات أخرى',
  'sidebar.live': 'مباشر',
  'sidebar.liveVoicePending': 'دردشة صوتية',
  'sidebar.project': 'مساحات العمل',
  'sidebar.pinnedSessions': 'المثبتة',
  'sidebar.sessionSort': 'فرز الجلسات',
  'sidebar.sessionDisplay': 'خيارات العرض',
  'sidebar.rowLayout': 'تخطيط الجلسات',
  'sidebar.compactRows': 'مضغوط',
  'sidebar.detailedRows': 'مفصّل',
  'sidebar.sortBy': 'الفرز حسب',
  'sidebar.sortActivity': 'النشاط الأخير',
  'sidebar.sortCreated': 'تاريخ الإنشاء',
  'sidebar.sortQuestion': 'آخر سؤال',
  'sidebar.workspaceFilter': 'مساحة العمل',
  'sidebar.filterAll': 'الكل',
  'sidebar.restoreDefaults': 'استعادة الافتراضيات',
  'sidebar.recentSessions': 'الأخيرة',
  ...(import.meta.env.MODE === 'transcript'
    ? {}
    : {
        'sidebar.viewBy': 'العرض حسب',
        'sidebar.groupWorkspace': 'مساحة العمل',
        'sidebar.recentlyVisited': 'تمت زيارتها مؤخرًا',
        'sidebar.recentActivity': 'النشاط الأخير',
      }),
  'sidebar.standalonePinUnavailable':
    'تثبيت الجلسات التي بلا مساحة عمل غير مدعوم بعد.',
  'sidebar.workspaceSelectLabel': 'مساحة العمل',
  'sidebar.noWorkspace': 'بلا مساحة عمل',
  'sidebar.liveSessions': 'الجلسات الحية',
  'sidebar.noWorkspaceSessions': 'جلسات بلا مساحة عمل',
  'sidebar.copySessionId': 'نسخ معرّف الجلسة',
  'sidebar.copySessionIdFailed': 'فشل نسخ معرّف الجلسة',
  'sidebar.sessionIdCopied': 'تم نسخ معرّف الجلسة',
  'sidebar.copySessionLink': 'نسخ رابط الجلسة',
  'sidebar.sessionLinkCopied': 'تم نسخ رابط الجلسة',
  'sidebar.sessionLinkCopyFailed': 'فشل نسخ رابط الجلسة',
  'sidebar.actionBusy': 'العملية قيد التنفيذ',
  'sidebar.pullRequests': 'طلبات السحب',
  'sidebar.sessionDetails': 'تفاصيل الجلسة',
  'sidebar.workspaceUntrusted': 'غير موثوقة',
  'sidebar.manageWorkspaces': 'إدارة مساحات العمل…',
  'sidebar.collapseAllWorkspaces': 'طي جميع مساحات العمل',
  'sidebar.expandAllWorkspaces': 'توسيع جميع مساحات العمل',
  'sidebar.workspaceOrderError':
    'تعذر تحميل ترتيب مساحات العمل أو حفظه. أعد التحميل وحاول مرة أخرى.',
  'sidebar.workspaceReadOnly': 'للقراءة فقط',
  'sidebar.workspaceDiff': 'التغييرات',
  'sidebar.workspaceTrustToOpen': 'ثِق في مساحة العمل هذه لفتح الجلسة.',
  'sidebar.addWorkspace': 'إضافة مساحة عمل',
  'sidebar.newWorkspace': 'مساحة عمل جديدة',
  'sidebar.startFromScratch': 'البدء من الصفر',
  'sidebar.useExistingFolder': 'استخدام مجلد قائم…',
  'sidebar.scratchOutcomeUnknownTitle': 'التحقق من إنشاء مساحة العمل',
  'sidebar.scratchOutcomeUnknown':
    'تمت مقاطعة استجابة الخدمة الخلفية. تحقق من قائمة مساحات العمل المُحدّثة قبل إنشاء مساحة عمل أخرى.',
  'sidebar.scratchOutcomeRefresh': 'تحديث قائمة مساحات العمل',
  'sidebar.scratchOutcomeAcknowledge': 'تحققت من قائمة مساحات العمل',
  'sidebar.addWorkspaceTitle': 'إضافة مساحة عمل',
  'sidebar.addWorkspacePath': 'مسار الدليل',
  'sidebar.addWorkspaceBrowse': 'تصفح…',
  'sidebar.addWorkspaceBrowsing': 'جارٍ اختيار الدليل…',
  'sidebar.addWorkspaceBrowseError':
    'تعذر فتح منتقي المجلدات. أدخل مسارًا مطلقًا بدلًا من ذلك.',
  'sidebar.addWorkspaceDisplayName': 'اسم العرض (اختياري)',
  'sidebar.addWorkspaceDisplayNameHint':
    'يُعرض في Web Shell؛ ويبقى مسار الدليل هو هوية مساحة العمل.',
  'sidebar.addWorkspaceRegister': 'إضافة مساحة عمل',
  'sidebar.addWorkspaceCancel': 'إلغاء',
  'sidebar.addWorkspaceError': 'فشلت إضافة مساحة العمل',
  'sidebar.addWorkspaceBusyError': 'عملية أخرى على مساحة العمل قيد التنفيذ',
  'sidebar.addWorkspacePersistenceError':
    'لم تؤكد الخدمة الخلفية التسجيل الدائم لمساحة العمل',
  'sidebar.addWorkspaceRefreshError':
    'تمت إضافة مساحة العمل، ولكن تعذر تحديث قائمة مساحات العمل',
  'sidebar.addWorkspaceAbsError': 'أدخل مسارًا مطلقًا أو رابط مساحة عمل SSH.',
  'sidebar.addWorkspaceHint':
    'أدخل مسارًا محليًا مطلقًا أو ssh://user@host/absolute/project. يتطلب SSH مصادقة بالمفاتيح ومفتاح مضيف موثوقًا وPython 3 على الكمبيوتر البعيد. كما تتطلب أوامر الطرفية Bash؛ ولا يلزم وجود Qwen هناك.',
  'sidebar.addWorkspaceSuggestions': 'اقتراحات الأدلة',
  'sidebar.addWorkspacePersist': 'الإبقاء بعد إعادة تشغيل الخدمة الخلفية',
  'sidebar.addWorkspacePersistHint':
    'احتفظ بتسجيل مساحة العمل هذا في تكوين الخدمة الخلفية.',
  'sidebar.addWorkspaceAdding': 'جارٍ الإضافة…',
  'sidebar.addWorkspaceSource': 'المصدر',
  'sidebar.addWorkspaceSourceDirectory': 'دليل قائم',
  'sidebar.addWorkspaceSourceGit': 'مستودع Git',
  'sidebar.gitCloneUrl': 'رابط المستودع',
  'sidebar.gitCloneUrlPlaceholder': 'https://github.com/org/repo.git',
  'sidebar.gitCloneUrlHint':
    'تعمل الروابط العامة وعناوين وكيل SSH والروابط التي تحمل رمزها الخاص. تمرّر الخدمة الخلفية الرمز إلى Git ولا تكتبه أبدًا في المستودع المستنسخ؛ ولا تُستخدم بيانات اعتماد Git المهيّأة على المضيف.',
  'sidebar.gitCloneTarget': 'استنساخ إلى',
  'sidebar.gitCloneTargetPlaceholder': '/absolute/path/for/new/repo',
  'sidebar.gitCloneTargetHint':
    'مسار مطلق غير موجود بعد. يجب أن يكون دليله الأب موجودًا بالفعل.',
  'sidebar.gitCloneTargetSuggestHint':
    'اكتب مسارًا أبًا للاختيار من مجلداته الفرعية.',
  'sidebar.gitCloneSubmit': 'استنساخ وإضافة',
  'sidebar.gitCloneProgress': (vars) =>
    `جارٍ الاستنساخ… ${vars?.['percent'] ?? 0}%`,
  'sidebar.gitCloneProgressLabel': 'تقدم الاستنساخ',
  'sidebar.gitCloneCancel': 'إلغاء الاستنساخ',
  'sidebar.gitCloneCancelled': 'تم إلغاء الاستنساخ.',
  'sidebar.gitCloneFailed': 'فشل الاستنساخ',
  'sidebar.gitCloneInvalidInput': 'أدخل رابط Git ومسار هدف مطلقًا.',
  'sidebar.gitCloneInvalidTarget': 'أدخل مسار هدف مطلقًا.',
  'sidebar.gitCloneUnknown':
    'تعذر تأكيد نتيجة الاستنساخ. تحقق من قائمة مساحات العمل قبل الاستنساخ مرة أخرى.',
  'sidebar.gitCloneJobGone':
    'لم تعد مهمة الاستنساخ هذه متاحة، لذا لا يمكن تأكيد نتيجتها. تحقق من قائمة مساحات العمل أو مما إذا كان الهدف موجودًا قبل الاستنساخ مرة أخرى.',
  'sidebar.gitCloneRecheck': 'التحقق مرة أخرى',
  'sidebar.gitCloneBack': 'رجوع',
  'sidebar.gitCloneRegisterRetry': (vars) =>
    `تم الاستنساخ إلى ${vars?.['path'] ?? ''}. أرسِل لتسجيله.`,
  'workspaceHost.source': 'مصدر المجلد',
  'workspaceHost.thisComputer': 'هذا الكمبيوتر',
  'workspaceHost.folderOn': (vars) => `مجلد على ${vars?.['address'] ?? ''}`,
  'workspaceHost.folderOnThisComputer': 'مجلد على هذا الكمبيوتر',
  'workspaceHost.browseHint': 'اختر مجلدًا أدناه، أو اكتب مسارًا مطلقًا.',
  'workspaceHost.parent': 'المجلد الأب',
  'workspaceHost.addFolder': 'إضافة هذا المجلد',
  'workspaceHost.noFolders': 'لا توجد مجلدات فرعية في هذا الدليل.',
  'workspaceHost.folderListError':
    'تعذرت قراءة المجلدات من هذا الكمبيوتر. تحقق من المسار أو الاتصال.',
  'workspaceHost.navigationUnavailable':
    'تخزين المتصفح غير متاح، لذا لا يمكن متابعة مسار المجلدات البعيدة بأمان.',
  'workspaceHost.unsupported': 'لا يدعم هذا الكمبيوتر إضافة مساحات العمل.',
  'workspaceHost.loadingFolders': 'جارٍ تحميل المجلدات من هذا الكمبيوتر…',
  'workspaceHost.connectionError':
    'تعذر تحميل قدرات مساحات العمل من هذا الكمبيوتر.',
  'workspaceDirectories.title': 'أدلة مساحة العمل',
  'workspaceDirectories.description':
    'يمكن للأدوات قراءة هذه الأدلة وتعديلها بالإضافة إلى جذر مساحة العمل. وترث الجلسات الجديدة هذه القائمة.',
  'workspaceDirectories.warning':
    'إضافة دليل توسّع نطاق الوصول إلى الملفات إلى ما بعد جذر مساحة العمل. أضف فقط الأدلة التي تثق بها.',
  'workspaceDirectories.primary': 'الأساسي',
  'workspaceDirectories.empty': 'لا توجد أدلة إضافية.',
  'workspaceDirectories.add': 'إضافة دليل',
  'workspaceDirectories.addTitle': 'إضافة دليل إلى مساحة العمل',
  'workspaceDirectories.addSubmit': 'إضافة دليل',
  'workspaceDirectories.pathHint':
    'أدخل مسارًا مطلقًا على الجهاز الذي يشغّل مساحة العمل هذه.',
  'workspaceDirectories.remove': 'إزالة الدليل',
  'workspaceDirectories.loading': 'جارٍ تحميل الأدلة…',
  'workspaceDirectories.loadFailed': 'تعذر تحميل أدلة مساحة العمل.',
  'workspaceDirectories.removeFailed': 'تعذرت إزالة الدليل',
  'sidebar.removeWorkspace': 'إزالة مساحة العمل',
  'sidebar.workspaceActions': 'إجراءات مساحة العمل',
  'sidebar.workerWorkspaceActions': 'إجراءات مساحة العمل البعيدة',
  'sidebar.renameWorkspace': 'إعادة التسمية…',
  'sidebar.renameWorkspaceTitle': 'إعادة تسمية مساحة العمل',
  'sidebar.workspaceNamePrompt': 'اسم العرض',
  'sidebar.workspaceNameHint': 'اتركه فارغًا لإظهار اسم المجلد.',
  'sidebar.workspaceNameInvalid': 'لا يمكن أن تحتوي الأسماء على أحرف تحكم.',
  'sidebar.renameWorkspaceFailed': 'فشلت إعادة تسمية مساحة العمل',
  'sidebar.copyWorkspacePath': 'نسخ المسار',
  'sidebar.copyWorkspacePathFailed': 'فشل نسخ مسار مساحة العمل',
  'sidebar.openWorkspaceFolder': 'فتح المجلد',
  'sidebar.openWorkspaceFolderFailed': 'فشل فتح مجلد مساحة العمل',
  'sidebar.openWorkspaceFolderOpened': 'تم فتح مجلد مساحة العمل',
  'sidebar.openWorkspaceTerminal': 'فتح الطرفية',
  'sidebar.openWorkspaceTerminalFailed': 'فشل فتح طرفية',
  'sidebar.openWorkspaceTerminalOpened': 'تم فتح طرفية عند مساحة العمل',
  'sidebar.manageWorkspace': 'إدارة',
  'sidebar.reloadWorkspace': 'إعادة تحميل بيئة التشغيل',
  'sidebar.reloadWorkspaceFailed': 'فشلت إعادة تحميل بيئة تشغيل مساحة العمل',
  'sidebar.workspaceCount': (v) =>
    arPlural(
      v?.['count'],
      '0 مساحات عمل',
      'مساحة عمل واحدة',
      'مساحتا عمل',
      `${v?.['count']} مساحات عمل`,
      `${v?.['count']} مساحة عمل`,
      `${v?.['count']} مساحة عمل`,
    ),
  'sidebar.sessionsRunning': (v) =>
    arPlural(
      v?.['count'],
      '0 جلسات قيد التشغيل',
      'جلسة واحدة قيد التشغيل',
      'جلستان قيد التشغيل',
      `${v?.['count']} جلسات قيد التشغيل`,
      `${v?.['count']} جلسة قيد التشغيل`,
      `${v?.['count']} جلسة قيد التشغيل`,
    ),
  'sidebar.sessionsAttention': (v) =>
    arPlural(
      v?.['count'],
      '0 جلسات بانتظارك',
      'جلسة واحدة بانتظارك',
      'جلستان بانتظارك',
      `${v?.['count']} جلسات بانتظارك`,
      `${v?.['count']} جلسة بانتظارك`,
      `${v?.['count']} جلسة بانتظارك`,
    ),
  'sidebar.sessionsTotal': (v) => {
    const count = v?.['count'] ?? 0;
    const suffix = v?.['truncated'] ? '+' : '';
    if (v?.['truncated']) return `${count}+ جلسات`;
    return arPlural(
      count,
      '0 جلسات',
      'جلسة واحدة',
      'جلستان',
      `${count}${suffix} جلسات`,
      `${count}${suffix} جلسة`,
      `${count}${suffix} جلسة`,
    );
  },
  'sidebar.overview.sessions': 'الجلسات',
  'sidebar.overview.mcp': 'MCP',
  'sidebar.overview.skills': 'المهارات',
  'sidebar.overview.extensions': 'الامتدادات',
  'sidebar.overview.channels': 'القنوات',
  'sidebar.overview.context': 'السياق',
  'sidebar.overview.hooks': 'الخطافات',
  'sidebar.overview.settings': 'الإعدادات',
  'sidebar.overview.mcpDetail': (v) =>
    `${v?.['connected'] ?? 0} من أصل ${v?.['configured'] ?? 0} متصل` +
    (Number(v?.['failed']) > 0 ? `، ${v?.['failed']} فشل` : '') +
    (Number(v?.['disabled']) > 0 ? `، ${v?.['disabled']} معطّل` : ''),
  'sidebar.overview.skillsDetail': (v) =>
    `${v?.['enabled'] ?? 0} من أصل ${v?.['total'] ?? 0} مفعّل`,
  'sidebar.overview.extensionsDetail': (v) =>
    `${v?.['active'] ?? 0} من أصل ${v?.['total'] ?? 0} نشط`,
  'sidebar.overview.channelsDetail': (v) =>
    `${v?.['connected'] ?? 0} من أصل ${v?.['configured'] ?? 0} متصل` +
    (Number(v?.['failed']) > 0 ? `، ${v?.['failed']} فشل` : ''),
  'sidebar.overview.contextDetail': (v) =>
    `${arPlural(v?.['files'], '0 ملفات سياق', 'ملف سياق واحد', 'ملفا سياق', `${v?.['files']} ملفات سياق`, `${v?.['files']} ملف سياق`, `${v?.['files']} ملف سياق`)}، ${arPlural(v?.['rules'], '0 قواعد', 'قاعدة واحدة', 'قاعدتان', `${v?.['rules']} قواعد`, `${v?.['rules']} قاعدة`, `${v?.['rules']} قاعدة`)}`,
  'sidebar.overview.hooksDetail': (v) =>
    arPlural(
      v?.['count'],
      '0 خطافات',
      'خطاف واحد',
      'خطافان',
      `${v?.['count']} خطافات`,
      `${v?.['count']} خطافًا`,
      `${v?.['count']} خطاف`,
    ),
  'sidebar.overview.hooksDisabled': (v) =>
    `${arPlural(v?.['count'], '0 خطافات', 'خطاف واحد', 'خطافان', `${v?.['count']} خطافات`, `${v?.['count']} خطافًا`, `${v?.['count']} خطاف`)} (معطّل)`,
  'sidebar.overview.hooksUntrusted': (v) =>
    `${arPlural(v?.['count'], '0 خطافات', 'خطاف واحد', 'خطافان', `${v?.['count']} خطافات`, `${v?.['count']} خطافًا`, `${v?.['count']} خطاف`)}، ${v?.['untrusted'] ?? 0} غير محمّل (المجلد غير موثوق). فعّل security.folderTrust.enabled وثق في المجلد، أو شغّل qwen تفاعليًا للمراجعة.`,
  'sidebar.forceRemoveWorkspace': 'إزالة قسرية',
  'sidebar.removeWorkspaceTitle': 'إزالة مساحة العمل',
  'sidebar.removeWorkspaceConfirm': (v) =>
    `إزالة بيئة التشغيل والتسجيل الدائم لـ "${v?.['name'] ?? ''}"؟ لن تُحذف الملفات أو الإعدادات أو سجل الجلسات.`,
  'sidebar.removeWorkspaceBusy': (v) =>
    `ما زالت لدى "${v?.['name'] ?? ''}" موارد تشغيل نشطة. ستنهي الإزالة القسرية هذه الموارد.`,
  'sidebar.removeWorkspaceCurrentSession':
    'بدّل إلى مساحة عمل أخرى أو أغلق الجلسة الحالية قبل الإزالة القسرية.',
  'sidebar.removeWorkspaceInProgress':
    'يقوم عميل آخر بإزالة مساحة العمل هذه بالفعل. حدّث بعد انتهاء تلك العملية.',
  'sidebar.removeWorkspacePrimaryDisabled':
    'لا يمكن إزالة مساحة العمل الأساسية',
  'sidebar.removeWorkspaceStaticDisabled':
    'لا يمكن إزالة مساحة العمل هذه أثناء التشغيل',
  'sidebar.removeWorkspaceStartupNotice':
    'تم تمرير مساحة العمل هذه عبر --workspace عند بدء التشغيل. ستؤدي إزالتها إلى إلغاء تحميلها فورًا واستبعادها من qwen daemon restart؛ إذا كان سكربت التشغيل الخارجي يمرر --workspace فحدّثه قبل إعادة التشغيل.',
  'sidebar.removeWorkspaceDiscoveryRecordWarning':
    'تمت إزالة مساحة العمل، لكن تعذّر على الخادم تحديث سجل الاكتشاف. قد تعيدها الأمر qwen daemon restart حتى يصبح السجل قابلاً للكتابة.',
  'sidebar.removeWorkspaceError': 'فشلت إزالة مساحة العمل',
  'sidebar.removeWorkspaceSessions': (v) => `الجلسات: ${v?.['count'] ?? 0}`,
  'sidebar.removeWorkspacePrompts': (v) =>
    `الموجهات النشطة: ${v?.['count'] ?? 0}`,
  'sidebar.removeWorkspaceStarts': (v) =>
    `بدء الجلسات المعلق: ${v?.['count'] ?? 0}`,
  'sidebar.removeWorkspaceConnections': (v) =>
    `اتصالات ACP: ${v?.['count'] ?? 0}`,
  'sidebar.removeWorkspaceMemoryTasks': (v) =>
    `مهام الذاكرة: ${v?.['count'] ?? 0}`,
  'sidebar.removeWorkspaceWorkers': (v) => `عمال القنوات: ${v?.['count'] ?? 0}`,
  'sidebar.removeWorkspaceVoiceSessions': (v) =>
    `الجلسات الصوتية: ${v?.['count'] ?? 0}`,
  'sidebar.noSessions': 'لا توجد جلسات.',
  'sidebar.untitledSession': 'جلسة بلا عنوان',
  'sidebar.projectFallback': 'مساحة العمل',
  'sidebar.sessionsOverview': 'نظرة عامة على الجلسات',
  'sidebar.splitView': 'عرض مقسم',
  'sidebar.addToSplitView': 'إضافة إلى العرض المقسم',
  'sidebar.splitAtCapacity': (v) =>
    `يعرض العرض المقسم بالفعل ${v?.['max'] ?? 6} جلسات — أغلق جزءًا لإضافة جلسة أخرى`,
  'sidebar.splitAlreadyOpen': 'هذه الجلسة مفتوحة بالفعل في العرض المقسم',
  'sidebar.splitCurrentDisabled':
    'لا يمكن إضافة الجلسة الحالية بينما العرض المقسم مغلق',
  'sidebar.settings': 'الإعدادات',
  'update.button': 'تحديث',
  'update.restarting': 'جارٍ إعادة التشغيل…',
  'update.readyTitle': (v) =>
    `التحديث إلى v${v?.['version'] ?? ''} وإعادة التشغيل`,
  'update.manualTitle': (v) => `التحديث إلى v${v?.['version'] ?? ''} (يدوي)`,
  'update.adoptTitle': (v) =>
    `التحديث إلى v${v?.['version'] ?? ''} (يلزم السماح)`,
  'update.retryTitle': (v) =>
    v?.['version']
      ? `إعادة محاولة التحديث إلى v${v['version']}`
      : 'إعادة محاولة التحديث',
  'update.adoptButton': 'السماح وتحضير التحديث',
  'update.adoptHint':
    'بعد التحديث، سيستخدم Local Managed بيئة التشغيل من ذاكرة Qwen المؤقتة المقسّمة حسب الإصدار. لن تتغير بيئة التشغيل الأصلية.',
  'update.manualHint':
    'لا يمكن تحديث هذا التثبيت من Web Shell. إرشادات التحديث:',
  'update.failed': 'تعذر إتمام التحديث. تحقق من اتصال الخدمة وأعد المحاولة.',
  'sidebar.daemonStatus': 'حالة الخدمة الخلفية',
  'sidebar.daemonStatusSummary': (v) =>
    `حالة الخدمة الخلفية — ${v?.['status'] ?? ''} (${arPlural(
      v?.['count'],
      '0 مشكلات',
      'مشكلة واحدة',
      'مشكلتان',
      `${v?.['count'] ?? 0} مشكلات`,
      `${v?.['count'] ?? 0} مشكلة`,
      `${v?.['count'] ?? 0} مشكلة`,
    )})`,
  'sidebar.daemonStatusLevelOnly': (v) =>
    `حالة الخدمة الخلفية — ${v?.['status'] ?? ''}`,
  'sidebar.scheduledTasks': 'المهام المجدولة',
  'sidebar.workflows': 'تدفقات العمل',
  'sidebar.goals': 'الأهداف',
  'sidebar.prWatches': 'مراقبات طلبات السحب',
  'sidebar.themeLight': 'التبديل إلى المظهر الفاتح',
  'sidebar.themeDark': 'التبديل إلى المظهر الداكن',
  'sidebar.collapse': 'طي',
  'sidebar.expand': 'توسيع',
  'sidebar.showAllSessions': 'إظهار الكل',
  'sidebar.showMoreSessions': (v) => `إظهار ${v?.['count'] ?? 0} إضافية`,
  'sidebar.subSessions': (v) =>
    arPlural(
      v?.['count'],
      '0 جلسات فرعية',
      'جلسة فرعية واحدة',
      'جلستان فرعيتان',
      `${v?.['count']} جلسات فرعية`,
      `${v?.['count']} جلسة فرعية`,
      `${v?.['count']} جلسة فرعية`,
    ),
  'sidebar.parentSession': 'الجلسة الأصلية',
  'sidebar.parentSessionNamed': (v) => `الأصلية: ${v?.['name'] ?? ''}`,
  'sidebar.subSessionStatusError': 'خطأ',
  'sidebar.collapseProject': 'طي مساحة العمل',
  'sidebar.expandProject': 'توسيع مساحة العمل',
  'sidebar.search': 'البحث في الجلسات',
  'sidebar.searchPlaceholder': 'البحث في الجلسات',
  'sidebar.searchResults': 'الجلسات',
  'sidebar.searchLoading': 'جارٍ البحث في الجلسات…',
  'sidebar.searchEmpty': 'لم يتم العثور على جلسات',
  'sidebar.searchEmptyHint': 'جرّب عنوانًا مختلفًا أو عبارة من محادثة.',
  'sidebar.searchRecentEmpty': 'ستظهر جلساتك الأخيرة هنا.',
  'sidebar.searchPartialFailure': 'تعذر البحث في بعض الجلسات.',
  'sidebar.searchStageMetadata': 'مطابقة العناوين والفروع وطلبات السحب',
  'sidebar.searchStageContent': 'البحث في محتوى الجلسات',
  'sidebar.searchWorkspaceProgress': (v) =>
    `${v?.['completed'] ?? 0}/${v?.['total'] ?? 0} ${arPlural(v?.['total'], 'مساحات عمل', 'مساحة عمل', 'مساحتا عمل', 'مساحات عمل', 'مساحة عمل', 'مساحات عمل')}`,
  'sidebar.searchFileProgress': (v) =>
    `${v?.['scanned'] ?? 0}/${v?.['total'] ?? 0} ${arPlural(v?.['total'], 'ملفات', 'ملف', 'ملفين', 'ملفات', 'ملف', 'ملفات')}`,
  'sidebar.searchStop': 'إيقاف',
  'sidebar.searchStopped': 'تم إيقاف البحث.',
  'sidebar.searchTimedOut':
    'انتهت مهلة بعض مساحات العمل، لذا نتائجها غير مكتملة.',
  'sidebar.searchTruncated': 'يتم البحث في أحدث 200 جلسة فقط لكل مساحة عمل.',
  'sidebar.searchScopeAll': 'كل مساحات العمل',
  'sidebar.searchScopeCurrent': 'مساحة العمل الحالية',
  'sidebar.searchNavigate': 'تنقل',
  'sidebar.searchOpen': 'فتح',
  'sidebar.rename': 'إعادة تسمية',
  'sidebar.branch': 'تفريع المحادثة',
  'sidebar.export': 'تصدير سجل المحادثة',
  'sidebar.exportFailed': 'فشل تصدير الجلسة',
  'sidebar.delete': 'حذف',
  'sidebar.archive': 'أرشفة',
  'sidebar.unarchive': 'استعادة',
  'sidebar.moreActions': 'المزيد من الإجراءات',
  'sidebar.archiveCurrentDisabled': 'لا يمكن أرشفة الجلسة الحالية',
  'sidebar.archiveRunningDisabled':
    'لا يمكن أرشفة جلسة قيد التشغيل؛ ستُوقف الأرشفة عملها',
  'sidebar.archivedTitle': 'المؤرشفة',
  'sidebar.standaloneLoadFailed': 'فشل تحميل المحادثات الأخيرة',
  'sidebar.standaloneActionFailed': 'فشل إجراء المحادثة',
  'sidebar.standaloneDeleteConfirm': 'حذف هذه المحادثة وملفاتها الخاصة؟',
  'sidebar.standaloneCleanupPending':
    'تم حذف المحادثة. سينتهي تنظيف الملفات الخاصة تلقائيًا.',
  'sidebar.archivedEmpty': 'لا توجد جلسات مؤرشفة.',
  'sidebar.archiveFailed': 'فشلت أرشفة الجلسة',
  'sidebar.unarchiveFailed': 'فشلت استعادة الجلسة',
  'sidebar.loadFailed': 'فشل تحميل الجلسات. انقر لإعادة المحاولة.',
  'sidebar.renameFailed': 'فشلت إعادة تسمية الجلسة',
  'sidebar.renameAiSuggest': 'إنشاء عنوان بالذكاء الاصطناعي',
  'sidebar.renameAiSuggesting': 'جارٍ إنشاء العنوان…',
  'sidebar.renameAiSuggestEmpty': 'لا توجد محادثة كافية لإنشاء عنوان',
  'sidebar.renameAiSuggestTooLarge': 'المحادثة كبيرة جداً لإنشاء عنوان',
  'sidebar.renameAiSuggestNoModel':
    'لا يوجد نموذج سريع متاح. اضبطه في إعدادات النموذج ثم أعد المحاولة.',
  'sidebar.renameAiSuggestRateLimited':
    'تعرّض النموذج السريع لتحديد المعدل أو نفدت حصته. أعد المحاولة لاحقاً أو اختر نموذجاً سريعاً آخر في إعدادات النموذج.',
  'sidebar.renameAiSuggestAuthError':
    'رفض النموذج السريع المصادقة. تحقق من مفتاح API أو اختر نموذجاً سريعاً آخر في إعدادات النموذج.',
  'sidebar.renameAiSuggestNetworkError':
    'تعذّر الوصول إلى نقطة نهاية النموذج السريع. تحقق من الشبكة أو العنوان وأعد المحاولة.',
  'sidebar.renameAiSuggestTimeout':
    'انتهت مهلة النموذج السريع. أعد المحاولة أو اختر نموذجاً سريعاً آخر في إعدادات النموذج.',
  'sidebar.renameAiSuggestInvalidResponse':
    'أعاد النموذج السريع استجابة غير قابلة للاستخدام. أعد المحاولة أو اختر نموذجاً سريعاً آخر في إعدادات النموذج.',
  'sidebar.renameAiSuggestFailed': 'فشل إنشاء العنوان',
  'sidebar.deleteFailed': 'فشل حذف الجلسة',
  'sidebar.newSessionFailed': 'فشل إنشاء جلسة جديدة',
  'sidebar.switchFailed': 'فشل تبديل الجلسة',
  'sidebar.currentDeleteDisabled': 'الجلسة الحالية قيد التشغيل ولا يمكن حذفها',
  'sidebar.currentStandaloneDeleteDisabled':
    'افتح دردشة أخرى أولًا لحذف الجلسة الحالية التي بلا مساحة عمل',
  'sidebar.deleteConfirmDescription': (v) =>
    `حذف "${v?.['name'] ?? ''}"؟ لا يمكن التراجع عن هذا الإجراء.`,
  'sidebar.deleteConfirmWorktreeHint':
    'تُحذف مساحات العمل المُدارة النظيفة تلقائيًا، بينما تبقى مساحات العمل التي بها تغييرات غير مُثبتة على القرص.',
  'sidebar.deleteConfirmIncludeChildren': (v) => {
    const count = v?.['count'];
    const pluralCount =
      v?.atLeast && count !== undefined && Number(count) <= 2 ? 3 : count;
    return `حذف ${arPlural(pluralCount, '0 جلسات فرعية', 'جلسة فرعية واحدة', 'جلستين فرعيتين', `${v?.['count']}${v?.atLeast ? '+' : ''} جلسات فرعية`, `${v?.['count']}${v?.atLeast ? '+' : ''} جلسة فرعية`, `${v?.['count']}${v?.atLeast ? '+' : ''} جلسة فرعية`)} أيضًا`;
  },
  'sidebar.bulkDeleteConfirmIncludeChildren': (v) => {
    const count = v?.['count'];
    const pluralCount =
      v?.atLeast && count !== undefined && Number(count) <= 2 ? 3 : count;
    return `حذف ${arPlural(pluralCount, '0 جلسات فرعية غير محددة', 'جلسة فرعية واحدة غير محددة', 'جلستين فرعيتين غير محددتين', `${v?.['count']}${v?.atLeast ? '+' : ''} جلسات فرعية غير محددة`, `${v?.['count']}${v?.atLeast ? '+' : ''} جلسة فرعية غير محددة`, `${v?.['count']}${v?.atLeast ? '+' : ''} جلسة فرعية غير محددة`)} أيضًا`;
  },
  'sidebar.deleteConfirmIncludeChildrenUnknown':
    'حذف الجلسات الفرعية أيضًا (اكتشاف غير مكتمل)',
  'sidebar.deleteConfirmActiveChildrenWarning': (v) => {
    const count = v?.['count'];
    const pluralCount =
      v?.atLeast && count !== undefined && Number(count) <= 2 ? 3 : count;
    return `لا تزال ${arPlural(pluralCount, '0 جلسات فرعية', 'جلسة فرعية واحدة', 'جلستان فرعيتان', `${v?.['count']}${v?.atLeast ? '+' : ''} جلسات فرعية`, `${v?.['count']}${v?.atLeast ? '+' : ''} جلسة فرعية`, `${v?.['count']}${v?.atLeast ? '+' : ''} جلسة فرعية`)} نشطة. حذف هذه الجلسة يتركها مستمرة، لكن لن يمكن إعادة نتائجها.`;
  },
  'sidebar.deleteConfirmProtectedChildrenSkipped': (v) => {
    const count = v?.['count'];
    const pluralCount =
      v?.atLeast && count !== undefined && Number(count) <= 2 ? 3 : count;
    return `سيتم تخطي ${arPlural(pluralCount, '0 جلسات فرعية نشطة أو محمية', 'جلسة فرعية واحدة نشطة أو محمية', 'جلستين فرعيتين نشطتين أو محميتين', `${v?.['count']}${v?.atLeast ? '+' : ''} جلسات فرعية نشطة أو محمية`, `${v?.['count']}${v?.atLeast ? '+' : ''} جلسة فرعية نشطة أو محمية`, `${v?.['count']}${v?.atLeast ? '+' : ''} جلسة فرعية نشطة أو محمية`)}.`;
  },
  'sidebar.deleteConfirmIncludesCurrentChildHint':
    'يشمل الجلسة الفرعية المفتوحة حاليًا، وسيتم إغلاقها بعد الحذف.',
  'sidebar.deleteChildrenSkippedNotice': (v) =>
    `تم حذف الجلسة الأصلية وتخطي ${arPlural(v?.['count'], '0 جلسات فرعية نشطة أو محمية', 'جلسة فرعية واحدة نشطة أو محمية', 'جلستين فرعيتين نشطتين أو محميتين', `${v?.['count']} جلسات فرعية نشطة أو محمية`, `${v?.['count']} جلسة فرعية نشطة أو محمية`, `${v?.['count']} جلسة فرعية نشطة أو محمية`)}.`,
  'sidebar.clients': (v) =>
    arPlural(
      v?.['count'],
      '0 عملاء',
      'عميل واحد',
      'عميلان',
      `${v?.['count']} عملاء`,
      `${v?.['count']} عميلًا`,
      `${v?.['count']} عميل`,
    ),
  'sidebar.running': 'قيد التشغيل',
  'retryStatus.compact': (v) => {
    const reason = v?.['reason'];
    const rawAttempt = Number(v?.attempt ?? 0);
    const rawMax = Number(v?.maxRetries ?? 0);
    const attempt = Number.isFinite(rawAttempt)
      ? Math.max(0, Math.trunc(rawAttempt))
      : 0;
    const maxRetries = Number.isFinite(rawMax)
      ? Math.max(0, Math.trunc(rawMax))
      : 0;
    const counter =
      maxRetries > 0
        ? `${attempt}/${maxRetries}`
        : attempt > 0
          ? `#${attempt}`
          : '';
    const detail = [counter, reason].filter(Boolean).join(' · ');
    return detail ? `إعادة المحاولة (${detail})` : 'إعادة المحاولة';
  },
  'sidebar.activeWork': 'عمل نشط',
  'sidebar.activityUnknown': 'نشاط الخلفية غير معروف',
  'sidebar.waitingForApproval': 'في انتظار الموافقة',
  'sidebar.waitingForApprovalShort': 'موافقة',
  'sidebar.sessionPr': (v) => `طلب السحب #${v?.['number'] ?? ''}`,
  'sidebar.sessionPrMultiple': (v) =>
    `طلب السحب #${v?.['number'] ?? ''} (${v?.['count'] ?? 0} إجمالًا)`,
  'autofixPr.action.start': 'مراقبة وإصلاح',
  'autofixPr.action.startHint': (v) =>
    `راقب طلب السحب #${v?.['number'] ?? ''} في جلسة جديدة لإصلاح إخفاقات CI ومعالجة ملاحظات المراجعة وحل تعارضات الدمج تلقائيًا`,
  'autofixPr.action.startInSessionHint': (v) =>
    `راقب طلب السحب #${v?.['number'] ?? ''} في هذه الجلسة لإصلاح إخفاقات CI ومعالجة ملاحظات المراجعة وحل تعارضات الدمج تلقائيًا`,
  'autofixPr.menu.start': (v) =>
    `راقب طلب السحب #${v?.['number'] ?? ''} وأصلحه في هذه الجلسة`,
  'sessionWatch.short.watching': 'رصد',
  'sessionWatch.short.fixing': 'إصلاح',
  'sessionWatch.short.retrying': 'إعادة',
  'sessionWatch.short.overdue': 'تأخر',
  'sessionWatch.short.pending': 'انتظار',
  'sessionWatch.short.unknown': 'مجهول',
  'sessionWatch.watching': 'قيد المراقبة',
  'sessionWatch.fixing': 'جارٍ الإصلاح',
  'sessionWatch.retrying': 'بانتظار إعادة المحاولة',
  'sessionWatch.needsHuman': (v) => `تدخل بشري: ${v?.['count'] ?? 0}`,
  'sessionWatch.overdue': 'تأخر الفحص',
  'sessionWatch.pending': 'بانتظار أول فحص',
  'sessionWatch.unknown': 'حالة المراقبة مجهولة',
  'sessionWatch.unavailable': 'فشل تحديث المراقبة؛ قد تكون البيانات قديمة',
  'sidebar.sessionPrStateDraft': 'مسودة',
  'sidebar.sessionPrStateMerged': 'مدمج',
  'sidebar.sessionPrStateClosed': 'مغلق',
  'sidebar.sessionPrConflict': 'تعارض دمج',
  'sidebar.sessionPrCiFailed': 'الفحوصات فاشلة',
  'sidebar.sessionPrCiFailedCount': (v) =>
    `الفحوصات فاشلة (${v?.['count'] ?? 0})`,
  'sidebar.sessionPrCiFailedMore': (v) => `+${v?.['count'] ?? 0} المزيد`,
  'sidebar.sessionPrCiPending': 'الفحوصات معلقة',
  'sidebar.sessionPrRefresh': 'تحديث',
  'sidebar.sessionPrRefreshing': 'جارٍ التحديث…',
  'sidebar.sessionPrRefreshFor': (v) => `تحديث PR رقم ${v?.['number'] ?? ''}`,
  'sidebar.sessionPrRefreshingFor': (v) =>
    `جارٍ تحديث PR رقم ${v?.['number'] ?? ''}`,
  'sidebar.sessionPrRefreshFailed': 'فشل التحديث. يتم عرض اللقطة السابقة.',
  'sidebar.sessionPrUpdateBranch': 'تحديث الفرع',
  'sidebar.sessionPrUpdatingBranch': 'جارٍ التحديث…',
  'sidebar.sessionPrUpdateBranchFor': (v) =>
    `تحديث فرع PR رقم ${v?.['number'] ?? ''}`,
  'sidebar.sessionPrUpdateBranchConflictHint':
    'قم بحل تعارضات الدمج محليًا أولاً',
  'sidebar.sessionPrUpdateBranchSucceeded': 'تم تحديث الفرع.',
  'sidebar.sessionPrUpdateBranchFailed': 'فشل تحديث الفرع.',
  'sidebar.sessionPrUpdateBranchConfirmTitle': (v) =>
    `تحديث فرع PR رقم ${v?.['number'] ?? ''}؟`,
  'sidebar.sessionPrUpdateBranchConfirmDesc':
    'سيؤدي دمج الفرع الأساسي على GitHub إلى تشغيل CI جديد وقد يُلغي الموافقات الحالية حسب قواعد المستودع.',
  'sidebar.sessionPrUpdateBranchConfirmAction': 'تحديث الفرع',
  'sidebar.sessionPrDismissReview': 'رفض طلب التعديل…',
  'sidebar.sessionPrDismissReviewTitle': (v) =>
    `رفض طلبات التعديل على PR رقم ${v?.['number'] ?? ''}`,
  'sidebar.sessionPrDismissReviewDesc':
    'اختر المراجعات المانعة لرفضها وأدخل سببًا يُسجّل على GitHub.',
  'sidebar.sessionPrDismissReviewLoading': 'جارٍ تحميل المراجعات المانعة…',
  'sidebar.sessionPrDismissReviewLoadFailed': 'تعذر تحميل المراجعات المانعة.',
  'sidebar.sessionPrDismissReviewRetry': 'إعادة المحاولة',
  'sidebar.sessionPrDismissReviewEmpty':
    'لا توجد مراجعات نشطة تطلب تعديلات على هذا PR.',
  'sidebar.sessionPrDismissReviewTerminal': 'لم يعد هذا PR مفتوحًا.',
  'sidebar.sessionPrDismissReviewTruncated': 'عرض أحدث 50 مراجعة ذات قرار.',
  'sidebar.sessionPrDismissReviewStaleCommit': (v) =>
    `إيداع قديم ${v?.['sha'] ?? ''}`,
  'sidebar.sessionPrDismissReviewCurrentCommit': (v) =>
    `الإيداع الحالي ${v?.['sha'] ?? ''}`,
  'sidebar.sessionPrDismissReviewActor': (v) =>
    `التنفيذ بصفتك @${v?.['login'] ?? ''} على GitHub`,
  'sidebar.sessionPrDismissReviewReasonLabel': 'سبب الرفض',
  'sidebar.sessionPrDismissReviewReasonPlaceholder':
    'اشرح سبب رفض طلب التعديل…',
  'sidebar.sessionPrDismissReviewPresetAddressed': 'تمت المعالجة في أحدث إيداع',
  'sidebar.sessionPrDismissReviewPresetOutdated': 'المراجعة أصبحت قديمة',
  'sidebar.sessionPrDismissReviewPresetNonBlocking': 'لم تعد تمنع الدمج',
  'sidebar.sessionPrDismissReviewSubmit': (v) =>
    `رفض ${v?.['count'] ?? 0} مراجعة`,
  'sidebar.sessionPrDismissReviewSubmitting': 'جارٍ الرفض…',
  'sidebar.sessionPrDismissReviewSucceeded': (v) =>
    `تم رفض ${v?.['count'] ?? 0} مراجعة.`,
  'sidebar.sessionPrDismissReviewPartialFailed': (v) =>
    `تم رفض ${v?.['dismissed'] ?? 0} وفشل ${v?.['failed'] ?? 0}.`,
  'sidebar.sessionPrDismissReviewFailed': 'فشل رفض المراجعة.',
  'sidebar.sessionPrActionCancel': 'إلغاء',
  'sidebar.sessionPrMerge': 'دمج…',
  'sidebar.sessionPrMergeMenu': 'دمج / دمج تلقائي…',
  'sidebar.sessionPrMergeFor': (v) => `دمج PR #${v?.['number'] ?? ''}`,
  'sidebar.sessionPrMergeTitle': (v) => `دمج PR #${v?.['number'] ?? ''}`,
  'sidebar.sessionPrMergeDesc':
    'اختر طريقة دمج مسموح بها في المستودع لدمج طلب السحب أو إدارة الدمج التلقائي في GitHub.',
  'sidebar.sessionPrMergeLoading': 'جارٍ تحميل حالة دمج طلب السحب…',
  'sidebar.sessionPrMergeLoadFailed': 'تعذر تحميل حالة الدمج.',
  'sidebar.sessionPrMergeRetry': 'إعادة المحاولة',
  'sidebar.sessionPrMergeTerminal': 'تم دمج طلب السحب هذا أو إغلاقه بالفعل.',
  'sidebar.sessionPrMergeMethodLabel': 'طريقة الدمج',
  'sidebar.sessionPrMergeMethodSquash': 'ضغط ودمج (Squash)',
  'sidebar.sessionPrMergeMethodMerge': 'إنشاء التزام دمج (Merge)',
  'sidebar.sessionPrMergeMethodRebase': 'إعادة أساس ودمج (Rebase)',
  'sidebar.sessionPrMergeNoMethodsAllowed':
    'لا توجد طرق دمج مفعّلة في إعدادات هذا المستودع.',
  'sidebar.sessionPrMergeDraftHint':
    'لا يمكن دمج مسودات طلبات السحب أو تفعيل الدمج التلقائي لها قبل تجهيزها للمراجعة.',
  'sidebar.sessionPrMergeConflictHint':
    'يحتوي طلب السحب هذا على تعارضات دمج يجب حلها قبل الدمج.',
  'sidebar.sessionPrMergeBlockedHint':
    'لم تكتمل قواعد الدمج أو الفحوصات بعد. قد يرفض GitHub الدمج المباشر؛ يمكنك تفعيل الدمج التلقائي بدلاً من ذلك.',
  'sidebar.sessionPrMergeUnstableHint':
    'تم استيفاء قواعد الدمج المطلوبة، لكن بعض الفحوصات غير المطلوبة لا تزال قيد التشغيل أو فشلت. لا يتوفر الدمج التلقائي في هذه الحالة — يمكنك الدمج الآن أو الانتظار حتى تكتمل هذه الفحوصات.',
  'sidebar.sessionPrMergeUnstableQueueHint':
    'تم استيفاء قواعد الدمج المطلوبة، لكن بعض الفحوصات غير المطلوبة لا تزال قيد التشغيل أو فشلت. فعّل الدمج التلقائي لإضافة طلب السحب هذا إلى قائمة انتظار الدمج للفرع الأساسي.',
  'sidebar.sessionPrMergeHeadLabel': (v) => `الالتزام ${v?.['sha'] ?? ''}`,
  'sidebar.sessionPrMergeCommitTitleLabel': 'عنوان الالتزام (اختياري)',
  'sidebar.sessionPrMergeCommitTitlePlaceholder':
    'اتركه فارغاً لاستخدام الافتراضي في GitHub',
  'sidebar.sessionPrMergeCommitMessageLabel': 'وصف الالتزام (اختياري)',
  'sidebar.sessionPrMergeCommitMessagePlaceholder':
    'رسالة التزام إضافية اختيارية…',
  'sidebar.sessionPrMergeCommitMessageTruncatedHint':
    'تم اقتطاع المعاينة عند 4,000 حرف؛ اتركها دون تعديل لاستخدام الرسالة الافتراضية الكاملة من GitHub.',
  'sidebar.sessionPrMergeNow': 'دمج الآن',
  'sidebar.sessionPrMerging': 'جارٍ الدمج…',
  'sidebar.sessionPrMergeSucceeded': 'تم دمج طلب السحب.',
  'sidebar.sessionPrMergeFailed': 'فشل دمج طلب السحب.',
  'sidebar.sessionPrAutoMergeEnabledBadge': (v) =>
    v?.['method']
      ? `الدمج التلقائي مفعّل (${v?.['method']})`
      : 'الدمج التلقائي مفعّل',
  'sidebar.sessionPrAutoMergeEnable': 'تفعيل الدمج التلقائي',
  'sidebar.sessionPrAutoMergeEnabling': 'جارٍ تفعيل الدمج التلقائي…',
  'sidebar.sessionPrAutoMergeEnabledSucceeded': 'تم تفعيل الدمج التلقائي.',
  'sidebar.sessionPrAutoMergeEnableFailed': 'فشل تفعيل الدمج التلقائي.',
  'sidebar.sessionPrAutoMergeDisable': 'إيقاف الدمج التلقائي',
  'sidebar.sessionPrAutoMergeDisabling': 'جارٍ الإيقاف…',
  'sidebar.sessionPrAutoMergeDisabledSucceeded': 'تم إيقاف الدمج التلقائي.',
  'sidebar.sessionPrAutoMergeDisableFailed': 'فشل إيقاف الدمج التلقائي.',
  'sidebar.sessionPrAutoMergeUnavailableHint':
    'الدمج التلقائي غير مفعّل في إعدادات هذا المستودع.',
  'sidebar.sessionPrCiPendingCount': (v) =>
    `الفحوصات معلقة (${v?.['count'] ?? 0})`,
  'sidebar.sessionPrUnresolvedThreads': (v) =>
    `سلاسل مراجعة غير محلولة: ${v?.['count'] ?? 0}`,
  'sidebar.sessionPrUnresolvedThreadsOverflow': (v) =>
    `سلاسل مراجعة غير محلولة: ${v?.['count'] ?? 0}+`,
  'sidebar.sessionPrReadyToMerge': 'جاهز للدمج',
  'sidebar.sessionPrBehindBase': 'الفرع متأخر عن الفرع الأساسي',
  'sidebar.sessionPrMergeBlocked': 'محظور بقواعد الدمج',
  'sidebar.sessionPrApproved': 'موافق عليه',
  'sidebar.sessionPrApprovedCount': (v) => `موافق عليه (${v?.['count'] ?? 0})`,
  'sidebar.sessionPrMore': (v) => `+${v?.['count'] ?? 0} آخرين`,
  'sidebar.sessionPrChangesRequested': 'مطلوب تعديلات',
  'sidebar.sessionPrChangesRequestedCount': (v) =>
    `مطلوب تعديلات (${v?.['count'] ?? 0})`,
  'sidebar.sessionPrReviewRequired': 'مطلوب مراجعة',
  'sidebar.sessionPrNewComment': 'تعليق جديد',
  'sidebar.sessionPrNewCommentAt': (v) => `تعليق جديد · ${v?.['time'] ?? ''}`,
  'sidebar.sessionPrNewCommentBy': (v) =>
    `تعليق جديد من @${v?.['author'] ?? ''}`,
  'sidebar.sessionPrNewCommentByAt': (v) =>
    `تعليق جديد من @${v?.['author'] ?? ''} · ${v?.['time'] ?? ''}`,
  'sidebar.sessionPrLatestComment': 'أحدث تعليق',
  'sidebar.sessionPrLatestCommentAt': (v) =>
    `أحدث تعليق · ${v?.['time'] ?? ''}`,
  'sidebar.sessionPrLatestCommentBy': (v) =>
    `أحدث تعليق من @${v?.['author'] ?? ''}`,
  'sidebar.sessionPrLatestCommentByAt': (v) =>
    `أحدث تعليق من @${v?.['author'] ?? ''} · ${v?.['time'] ?? ''}`,
  'sidebar.sessionPrVerificationRunning': 'التحقق المعزول قيد التشغيل',
  'sidebar.sessionPrVerificationPassed': 'نجح التحقق المعزول',
  'sidebar.sessionPrVerificationPassedWithFindings':
    'نجح التحقق المعزول مع ملاحظات',
  'sidebar.sessionPrVerificationFailed': 'فشل التحقق المعزول',
  'sidebar.sessionPrVerificationInconclusive': 'التحقق المعزول غير حاسم',
  'sidebar.sessionPrVerificationIncomplete': 'التحقق المعزول غير مكتمل',
  'sidebar.sessionPrVerificationStaleHead': (v) =>
    `الالتزام السابق ${v?.['sha'] ?? ''}`,
  'sidebar.sessionPrVerificationReasonMergeReady': 'جاهز للدمج',
  'sidebar.sessionPrVerificationReasonFindings': 'توجد ملاحظات',
  'sidebar.sessionPrVerificationReasonBlocked': 'محظور',
  'sidebar.sessionPrVerificationReasonFlaky': 'اختبارات غير مستقرة',
  'sidebar.sessionPrVerificationReasonBuildFailed': 'فشل البناء',
  'sidebar.sessionPrVerificationReasonCancelled': 'تم الإلغاء',
  'sidebar.sessionPrVerificationReasonTimeout': 'انتهت المهلة',
  'sidebar.sessionPrVerificationReasonInfraError': 'خطأ في البنية التحتية',
  'sidebar.sessionPrVerificationReasonSkipped': 'تم التخطي',
  'sidebar.sessionPrVerificationReasonUnavailable': 'النتائج غير متاحة',
  'sidebar.sessionPrVerificationReasonInconclusive': 'لا يوجد حكم منظم',
  'sidebar.sessionPrVerificationAssertions': (v) =>
    `${v?.['passed'] ?? 0} ناجح · ${v?.['failed'] ?? 0} فاشل · الإجمالي ${v?.['total'] ?? 0}`,
  'sidebar.sessionPrCommentsUnavailable': 'التعليقات غير متاحة',
  'sidebar.sessionPrCommentsSyncedAt': (v) =>
    `مزامنة التعليقات ${v?.['time'] ?? ''}`,
  'sidebar.sessionPrRemoteUpdate': 'تم تحديث الإيداعات البعيدة',
  'sidebar.sessionPrRemoteUpdateSha': (v) =>
    `الإيداع البعيد ${v?.['sha'] ?? ''}`,
  'sidebar.sessionPrUpdatedAt': (v) => `متزامن ${v?.['time'] ?? ''}`,
  'sidebar.sessionPrOtherHeading': 'طلبات سحب أخرى',
  'sidebar.sessionPrCompletedCount': (v) =>
    `طلبات السحب المدمجة أو المغلقة (${v?.['count'] ?? 0})`,
  'sidebar.sessionIssue': (v) => `المشكلة #${v?.['number'] ?? ''}`,
  'sidebar.sessionIssueStateCompleted': 'مكتملة',
  'sidebar.sessionIssueStateNotPlanned': 'غير مخطط لها',
  'sidebar.userInputNeeded': 'يلزم إدخال من المستخدم',
  'sidebar.userInputNeededShort': 'إدخال',
  'sidebar.continuationNeeded': 'يلزم متابعة التنفيذ',
  'sidebar.continuationNeededShort': 'متابعة',
  'sidebar.completedUnread': 'مكتملة',
  'sidebar.pin': 'تثبيت',
  'sidebar.selectSessions': 'تحديد الجلسات',
  'sidebar.exitSelection': 'إنهاء التحديد',
  'sidebar.selectedSessions': (v) =>
    `تم تحديد ${arPlural(v?.['count'], '0 جلسات', 'جلسة واحدة', 'جلستان', `${v?.['count']} جلسات`, `${v?.['count']} جلسة`, `${v?.['count']} جلسة`)}`,
  'sidebar.selectAll': 'تحديد الكل',
  'sidebar.deselectAll': 'إلغاء تحديد الكل',
  'sidebar.selectAllInWorkspace': (v) =>
    `تحديد كل الجلسات المرئية في ${v?.['name'] ?? ''}`,
  'sidebar.deselectAllInWorkspace': (v) =>
    `إلغاء تحديد كل الجلسات المرئية في ${v?.['name'] ?? ''}`,
  'sidebar.bulkDeleteConfirmTitle': (v) =>
    `حذف ${arPlural(v?.['count'], '0 جلسات', 'جلسة واحدة', 'جلستين', `${v?.['count']} جلسات`, `${v?.['count']} جلسة`, `${v?.['count']} جلسة`)}؟`,
  'sidebar.bulkDeleteConfirmDescription': (v) =>
    `سيتم حذف ${arPlural(v?.['count'], '0 جلسات', 'الجلسة المحددة', 'الجلستين المحددتين', `${v?.['count']} جلسات محددة`, `${v?.['count']} جلسة محددة`, `${v?.['count']} جلسة محددة`)} وسجل المحادثة نهائياً. لا يمكن التراجع عن هذا الإجراء.`,
  'sidebar.bulkDeleteIncludesCurrent':
    'يشمل المحادثة الحالية، وسيتم إغلاقها بعد الحذف.',
  'sidebar.deleteUnavailable': 'لا يمكن الحذف',
  'sidebar.deleteSkipped': 'سيتم التخطي',
  'sidebar.deleteNotDirect': 'غير محددة للحذف المباشر',
  'sidebar.deleteCascadeNote':
    'قد تُحذف الجلسات الفرعية في هذه المجموعة مع الجلسة الأصلية إذا كانت خاملة عند التأكيد.',
  'sidebar.bulkDeleteSkippedNote': (v) =>
    `سيتم تخطي ${arPlural(v?.['count'], '0 جلسات', 'جلسة واحدة قيد التشغيل أو لا يمكن حذفها', 'جلستين قيد التشغيل أو لا يمكن حذفهما', `${v?.['count']} جلسات قيد التشغيل أو لا يمكن حذفها`, `${v?.['count']} جلسة قيد التشغيل أو لا يمكن حذفها`, `${v?.['count']} جلسة قيد التشغيل أو لا يمكن حذفها`)}.`,
  'sidebar.unpin': 'إلغاء التثبيت',
  'sidebar.sessionGroup': 'المجموعة',
  'sidebar.moveToWorkspace': 'نقل إلى مساحة عمل…',
  'sidebar.moveToWorkspaceHint':
    'تستمر المحادثة في مساحة العمل المختارة وتعمل أدواتها هناك، وتغادر مجموعات مساحة العمل الحالية.',
  'sidebar.moveToWorkspaceWorktreeHint':
    'تنقل جلسات worktree الفرع والتغييرات المحلية عند مشاركة نفس مستودع Git؛ وبين المستودعات المختلفة تنتقل المحادثة فقط ويُحتفظ بـ worktree المصدر إذا احتوى على تغييرات.',
  'sidebar.moveToWorkspaceSearchPlaceholder': 'تصفية مساحات العمل…',
  'sidebar.moveToWorkspaceNoMatches': 'لا توجد مساحات عمل مطابقة',
  'sidebar.moveToWorkspaceBulkTitle': (v) =>
    `نقل ${arPlural(v?.['count'], '0 جلسات', 'جلسة واحدة', 'جلستين', `${v?.['count']} جلسات`, `${v?.['count']} جلسة`, `${v?.['count']} جلسة`)} إلى مساحة عمل…`,
  'sidebar.moveToWorkspaceBulkSkippedNote': (v) =>
    `سيتم تخطي ${arPlural(v?.['count'], '0 جلسات', 'جلسة واحدة محددة', 'جلستين محددتين', `${v?.['count']} جلسات محددة`, `${v?.['count']} جلسة محددة`, `${v?.['count']} جلسة محددة`)} لأنها قيد التشغيل أو لا يمكن نقلها.`,
  'sidebar.moveToWorkspaceBulkPartialFailed': (v) =>
    `تم نقل ${v?.['moved'] ?? 0}؛ تعذّر نقل ${v?.['failed'] ?? 0}.`,
  'sidebar.moveToWorkspacePreservedWorktree': (v) =>
    `تم الاحتفاظ بـ worktree المصدر في ${v?.['path'] ?? ''}.`,
  'sidebar.moveToWorkspaceMigratedPreservedWorktree': (v) =>
    `تم نقل الفرع والتغييرات المحلية إلى worktree الجديد؛ تم الاحتفاظ بـ worktree المصدر في ${v?.['path'] ?? ''}.`,
  'sidebar.bulkMove': 'نقل',
  'sidebar.moveToWorkspaceFailed': 'تعذّر نقل الجلسة',
  'sidebar.moveRunningDisabled': 'انتظر حتى تنتهي الجلسة قبل نقلها',
  'sessionsOverview.bulkMoveHint': (v) =>
    `نقل ${arPlural(v?.['count'], '0 جلسات محددة', 'جلسة واحدة محددة', 'جلستين محددتين', `${v?.['count']} جلسات محددة`, `${v?.['count']} جلسة محددة`, `${v?.['count']} جلسة محددة`)} إلى مساحة عمل أخرى`,
  'sidebar.groupFilter': 'مجموعة الجلسات',
  'sidebar.groupAll': 'الكل',
  'sidebar.groupPinned': 'المثبتة',
  'sidebar.groupUngrouped': 'غير مصنفة',
  'sidebar.groupRecent': 'الأخيرة',
  'sidebar.groupCreate': 'إنشاء مجموعة',
  'sidebar.groupRename': 'إعادة تسمية المجموعة',
  'sidebar.groupDelete': 'حذف المجموعة',
  'sidebar.groupColor': 'لون المجموعة',
  'sidebar.groupNamePrompt': 'اسم المجموعة',
  'sidebar.groupDeleteConfirm': (v) => `حذف المجموعة "${v?.['name'] ?? ''}"؟`,
  'sidebar.groupsLoadFailed': 'فشل تحميل مجموعات الجلسات',
  'sidebar.groupCreateFailed': 'فشل إنشاء المجموعة',
  'sidebar.groupAssignFailedAfterCreate':
    'تم إنشاء المجموعة، ولكن فشل نقل الجلسة إليها',
  'sidebar.groupUpdateFailed': 'فشل تحديث المجموعة',
  'sidebar.groupDeleteFailed': 'فشل حذف المجموعة',
  'sidebar.organizationFailed': 'فشل تحديث تنظيم الجلسة',
  'sidebar.groupColor.red': 'أحمر',
  'sidebar.groupColor.orange': 'برتقالي',
  'sidebar.groupColor.yellow': 'أصفر',
  'sidebar.groupColor.green': 'أخضر',
  'sidebar.groupColor.blue': 'أزرق',
  'sidebar.groupColor.purple': 'أرجواني',
  'sidebar.groupColor.custom': 'مخصص…',
  'sidebar.groupColor.picker': 'اختر لون مجموعة مخصصًا',
  'sidebar.groupColor.hex': 'لون Hex',
  'sidebar.groupColor.invalid': 'أدخل لون Hex من ستة أرقام مثل #416ef5.',
  'quickKeys.retry': 'فشلت إعادة المحاولة',
  'error.unsupportedTheme':
    'مظهر غير مدعوم. استخدم /theme light أو /theme dark.',
  'queue.delete': 'حذف',
  'queue.edit': 'تعديل',
  'queue.insert': 'إدراج',
  'queue.cleared': 'تم مسح قائمة الانتظار.',
  'queue.deleteTip': 'إزالة من قائمة الانتظار',
  'queue.editTip': 'إزالة من قائمة الانتظار وإعادة التعديل',
  'queue.shellEdit': 'تعديل أمر الصدفة',
  'queue.shellEditTip': 'إزالة من قائمة الانتظار ووضع الأمر في حقل الإدخال',
  'queue.shellDelete': 'إزالة أمر الصدفة',
  'queue.shellDeleteTip': 'إزالة أمر الصدفة هذا من قائمة الانتظار',
  'shellHistory.quickLabel': 'أوامر الصدفة الأخيرة',
  'shellHistory.quickHint': 'انقر لوضعه في حقل الإدخال لتعديله',
  'queue.submitting': 'جارٍ الإرسال...',
  'queue.midTurnQueued': 'في قائمة الانتظار...',
  'queue.serverQueued': 'في قائمة الانتظار على الخادم...',
  'queue.editing': 'جارٍ التعديل...',
  'queue.inserting': 'جارٍ الإدراج...',
  'queue.removing': 'جارٍ التحديث...',
  'queue.submittingDisabled': 'جارٍ إرسال الرسالة المنتظرة...',
  'queue.summaryEditDisabled':
    'لا يستطيع ملخص قائمة الانتظار المسترد هذا استعادة مرفقاته الأصلية.',
  'queue.admissionUnknown':
    'التسليم غير مؤكد. تحقق من الجلسة قبل المحاولة مرة أخرى.',
  'queue.restoreUnknown': 'استعادة النسخة المحلية',
  'queue.discardUnknown': 'تجاهل النسخة المحلية',
  'queue.continueEditing': 'متابعة التعديل',
  'queue.continueEditingConfirm':
    'قد يكون الموجه قيد التشغيل بالفعل. واصل التعديل فقط إذا قبلت خطر إرساله مرتين.',
  'queue.commandBlocked':
    'لا يمكن وضع أوامر الشرطة المائلة في قائمة الانتظار أثناء تشغيل دور.',
  'queue.commandGoalBlocked':
    'أوامر الشرطة المائلة غير متاحة بينما يمتلك هدف (/goal) الجلسة أو أثناء تحميل حالته.',
  'queue.shellQueued':
    'تمت إضافة أمر الطرفية إلى قائمة الانتظار — سيعمل بعد انتهاء الدور الحالي.',
  'queue.shellDropped': (v) =>
    arPlural(
      v?.['count'],
      'لن يعمل 0 أمر طرفية في قائمة الانتظار.',
      'لن يعمل أمر طرفية واحد في قائمة الانتظار.',
      'لن يعمل أمرا طرفية في قائمة الانتظار.',
      `لن تعمل ${v?.['count']} أوامر طرفية في قائمة الانتظار.`,
      `لن يعمل ${v?.['count']} أمر طرفية في قائمة الانتظار.`,
      `لن يعمل ${v?.['count']} أمر طرفية في قائمة الانتظار.`,
    ),
  'queue.queueFailed': 'فشل وضع الرسالة في قائمة الانتظار',
  'queue.attachmentCleanupFailed': 'فشل تجاهل المرفقات المرفوعة',
  'queue.deleteFailed': 'فشلت إزالة الرسالة من قائمة الانتظار',
  'queue.editFailed': 'فشل تعديل الرسالة المنتظرة',
  'queue.insertFailed': 'فشل إدراج الرسالة المنتظرة',
  'queue.insertTip': 'إدراج في الدور الحالي',
  'queue.insertCommandDisabled': 'لا يمكن إدراج الأوامر في منتصف الدور',
  'queue.sendNow': 'إرسال الآن',
  'queue.sendingNow': 'جارٍ الإرسال...',
  'queue.sendNowPending':
    'تم طلب الإرسال الآن — بانتظار أن تصبح الخطوة الحالية جاهزة للاستلام.',
  'queue.sendNowTip':
    'أرسِل الرسائل المنتظرة الآن مع إيقاف رد النموذج الحالي ما لم يبدأ استدعاء أداة؛ تنتهي الأدوات الجارية أولًا',
  'queue.sendNowFailed': 'فشل إرسال الرسائل المنتظرة الآن',
  'queue.dragToReorder': 'اسحب لتغيير الترتيب',
  'queue.reorderFailed': 'تعذّر تغيير ترتيب الرسائل في قائمة الانتظار',
  'queue.footer': 'اضغط ↑ لتعديل أحدث رسالة منتظرة · Esc لمسح قائمة الانتظار',
  'queue.imageCount': (v) => `(+${v?.['count'] ?? 0} صور)`,
  'queue.fileCount': (v) => `(+${v?.['count'] ?? 0} ملفات)`,
  'queue.more': (v) => `... (+${v?.['count'] ?? 0} إضافية)`,
  'help.builtIn': 'الأوامر المدمجة',
  'help.commandCount': (v) => `${v?.['count'] ?? 0} أمر`,
  'help.commandMeta.builtIn': 'مدمج',
  'help.commandMeta.custom': 'مخصص',
  'help.commandMeta.subcommands': (v) => `${v?.['count'] ?? 0} أوامر فرعية`,
  'help.commandsIntro': 'استعرض الأوامر المدمجة:',
  'help.customGroup': 'مخصص، المهارات، الإضافات، MCP',
  'help.customIntro': 'استعرض الأوامر المخصصة والمهارات والإضافات وMCP:',
  'help.empty': 'لا توجد أوامر متاحة حاليًا.',
  'help.emptyCustom': 'لا توجد أوامر مخصصة متاحة حاليًا.',
  'help.footer':
    'Tab/Shift+Tab لتبديل التبويبات · ↑/↓ أو PgUp/PgDn للتمرير · Esc للإغلاق',
  'help.intro':
    'يفهم Qwen Code قاعدة شيفرتك، ويُجري التعديلات بإذنك، وينفّذ الأوامر مباشرة من طرفيتك.',
  'help.section.shortcuts': 'الاختصارات',
  'help.search': 'البحث في الأوامر',
  'help.shortcut.addContext': 'إضافة ملفات أو مجلدات كسياق',
  'help.shortcut.altWords': 'الانتقال عبر الكلمات',
  'help.shortcut.clear': 'مسح الشاشة',
  'help.shortcut.commandMenu': 'فتح قائمة الأوامر',
  'help.shortcut.completion': 'قبول الإكمال أو تبديل تبويبات المساعدة',
  'help.shortcut.history': 'التنقل في سجل الموجهات أو تمرير القوائم',
  'help.shortcut.searchHistory': 'البحث في سجل الموجهات',
  'help.shortcut.newline': 'إدراج سطر جديد',
  'help.shortcut.pasteImages': 'لصق الصور',
  'help.shortcut.shell': 'تشغيل أوامر الطرفية',
  'help.shortcut.togglePanel': 'تبديل هذه اللوحة',
  'help.shortcut.retry': 'إعادة محاولة الطلب الأخير',
  'retry.none': 'لا يوجد طلب فاشل لإعادة محاولته.',
  'background.running': 'تعمل مهام في الخلفية',
  'background.processing': (v) => `جارٍ معالجة نتائج ${v?.['label'] ?? ''}`,
  'background.peerFrom': (v) => `من جلسة أخرى (${v?.['who'] ?? ''})`,
  'background.peerController': (v) => `وحدة تحكم (${v?.['who'] ?? ''})`,
  'background.peerProcess': (v) => `عملية (${v?.['who'] ?? ''})`,
  'branch.failed': 'فشل تفريع الجلسة.',
  'branch.openFailed': 'تم إنشاء الفرع. افتحه من قائمة الجلسات.',
  'branch.stale': 'لم يعد هذا الرد على مسار السجل النشط. تم تحديث النص.',
  'branch.staleRefreshFailed':
    'لم يعد هذا الرد على مسار السجل النشط، وتعذر تحديث النص. يُرجى المحاولة مرة أخرى.',
  'branch.staleUnsupported':
    'لم يعد هذا الرد على مسار السجل النشط. لا تدعم الجلسة الحالية التفريع من هذه النقطة.',
  'branch.dialog.title': 'تفريع الجلسة',
  'branch.dialog.current.title': 'مساحة العمل الحالية',
  'branch.dialog.current.description':
    'انسخ المحادثة وتابع استخدام نسخة العمل الحالية.',
  'branch.dialog.worktree.title': 'شجرة عمل جديدة',
  'branch.dialog.worktree.description':
    'أنشئ نسخة عمل معزولة من Git HEAD الحالي. لا تُستعاد الملفات إلى حالة هذا الرد.',
  'branch.dialog.cancel': 'إلغاء',
  'branch.dialog.confirm': 'تفريع',
  'branch.dialog.creating': 'جارٍ الإنشاء…',
  'branch.worktreeActivationFailed':
    'تم إنشاء الجلسة المفرّعة، ولكن تعذر فتح شجرة عملها تلقائيًا. أعد فتحها من قائمة الجلسات.',
  'fork.empty': 'يُرجى تقديم توجيه. الاستخدام: /fork <directive>',
  'fork.failed': (v) => `فشل تشغيل التفرع: ${v?.['reason'] ?? ''}`,
  'fork.notStarted': 'لم يتم تشغيل الوكيل الخلفي.',
  'fork.started': (v) =>
    `تم تشغيل الوكيل الخلفي: "${v?.['name'] ?? ''}". تابعه في مهام الخلفية.`,
  'command.hidden': 'هذا الأمر غير متاح.',
  'help.shortcut.approvals': 'التنقل بين أوضاع الموافقة',
  'help.shortcut.cancel': 'إغلاق مربعات الحوار أو إلغاء العملية',
  'bug.failed': 'فشل تحميل معلومات النظام لتقرير الخطأ.',
  'bug.popupBlocked':
    'تم حظر النافذة المنبثقة — يُرجى السماح بالنوافذ المنبثقة والمحاولة مرة أخرى.',
  'bug.submitted': 'تم فتح تقرير الخطأ في علامة تبويب جديدة.',
  'clear.blocked': 'لا يمكن المسح أثناء البث — ألغِ أولًا (Esc).',
  'error.unknown': 'خطأ غير معروف',
  'shell.result.elapsed': 'المنقضي',
  'turnCalls.title': 'استدعاءات الأدوات',
  'turnCalls.count': (v) => `${v?.['count'] ?? 0} استدعاءات أدوات`,
  'turnCalls.tool': 'استدعاء أداة',
  'turnCalls.elapsed': (v) => `المنقضي: ${v?.['duration'] ?? ''}`,
  'turnCalls.startedAt': (v) => `وقت البدء: ${v?.['time'] ?? ''}`,
  'turnCalls.endedAt': (v) => `وقت الانتهاء: ${v?.['time'] ?? ''}`,
  'turnCalls.empty': 'لا توجد سجلات استدعاء أدوات لهذا الدور',
  'turnCalls.other': 'أخرى',
  'turnCalls.completed': 'مكتمل',
  'turnCalls.unknown': 'حالة غير معروفة',
  'turnCalls.loading': 'جارٍ تحميل سجلات استدعاءات هذا الدور…',
  'turnCalls.loadError': 'تعذر تحميل جميع سجلات الاستدعاءات لهذا الدور.',
  'turnCalls.indexError': 'تعذر تحديث قائمة الموجهات.',
  'turnCalls.unresolved':
    'تعذر تحديد موقع هذا الموجه في سجل الجلسة. حاول التحديث.',
  'turnCalls.running': 'قيد التشغيل',
  'turnCalls.pending': 'معلق',
  'turnCalls.cancelled': 'ملغى',
  'turnCalls.filter': 'تصفية حسب نوع الأداة',
  'turnCalls.prompt': 'الموجه',
  'turnCalls.refresh': 'تحديث',
  'turnCalls.all': 'جميع الأدوات',
  'help.subcommands': 'الأوامر الفرعية',
  'help.tab.commands': 'الأوامر المدمجة',
  'help.tab.custom': 'الأوامر المخصصة',
  'help.tab.general': 'الاختصارات',
  'help.title': 'المساعدة',
  'slash.category.custom': 'أوامر مخصصة',
  'slash.category.skill': 'أوامر المهارات',
  'slash.category.system': 'أوامر النظام',
  'language.changed': (v) =>
    `تم تغيير لغة الواجهة إلى ${v?.['language'] ?? ''}`,
  'language.current': (v) => `لغة الواجهة الحالية: ${v?.['language'] ?? ''}`,
  'language.invalid': `لغة غير صالحة. المتاح: ${WEB_SHELL_LANGUAGES.join(', ')}`,
  'language.options': 'الخيارات المتاحة:',
  'language.set': 'تعيين لغة الواجهة',
  'language.refreshFailed': 'تم حفظ لغة الواجهة، ولكن تعذر تطبيقها بالكامل.',
  'language.usage': `الاستخدام: /language ui [${WEB_SHELL_LANGUAGES.join('|')}] [--project|--global] | output <language>`,
  'localCommand.noSession':
    'لا توجد جلسة نشطة بعد. أرسل رسالتك الأولى قبل استخدام هذا الأمر.',
  'localCommand.diffNoWorkspace': 'لا تتوفر مساحة عمل بعد لعرض التغييرات لها.',
  'localCommand.logNoWorkspace': 'لا تتوفر مساحة عمل بعد لعرض السجل لها.',
  'localCommand.prsNoWorkspace': 'لا تتوفر مساحة عمل بعد لعرض طلبات السحب لها.',
  'localCommand.prsUnsupported':
    'لا تدعم هذه الخدمة الخلفية عرض قائمة طلبات السحب.',
  'prCommand.usage':
    'الاستخدام: /pr [number|url|~number|unbind <number|url>|depends <delivery-url> (<upstream-url> [--if-empty]|clear)]',
  'prCommand.noneBound': 'لا توجد طلبات سحب مرتبطة بهذه الجلسة.',
  'prCommand.boundList': (v) => `طلبات السحب المرتبطة: ${v?.list ?? ''}`,
  'prCommand.invalidRef':
    'مرجع طلب السحب غير صالح. الاستخدام: /pr [number|url|~number|unbind <number|url>|depends <delivery-url> (<upstream-url> [--if-empty]|clear)]',
  'prCommand.resolveFailed': (v) =>
    `تعذر تحليل طلب السحب #${v?.number ?? ''} عبر gh. مرّر رابط طلب السحب الكامل بدلًا من ذلك.`,
  'prCommand.ghUnavailable':
    'أداة سطر أوامر GitHub (gh) غير متاحة أو انتهت مهلتها. مرّر رابط طلب السحب الكامل للربط دونها.',
  'prCommand.bound': (v) =>
    `تم ربط طلب السحب #${v?.number ?? ''} بهذه الجلسة: ${v?.url ?? ''}`,
  'prCommand.alreadyBound': (v) =>
    `طلب السحب #${v?.number ?? ''} مرتبط بالفعل بهذه الجلسة: ${v?.url ?? ''}`,
  'prCommand.bindFailed': (v) => `فشل ربط طلب السحب #${v?.number ?? ''}.`,
  'prCommand.bindFailedWithMessage': (v) =>
    `فشل ربط طلب السحب #${v?.number ?? ''}: ${v?.message ?? ''}`,
  'prCommand.unbound': (v) =>
    `تم إلغاء ربط طلب السحب #${v?.number ?? ''} بهذه الجلسة: ${v?.url ?? ''}`,
  'prCommand.notBound': (v) =>
    `طلب السحب #${v?.number ?? ''} غير مرتبط بهذه الجلسة.`,
  'prCommand.urlMismatch': (v) =>
    `طلب السحب #${v?.number ?? ''} مرتبط برابط مختلف في هذه الجلسة: ${v?.url ?? ''}`,
  'prCommand.unbindFailed': (v) =>
    `فشل إلغاء ربط طلب السحب #${v?.number ?? ''}.`,
  'prCommand.unbindFailedWithMessage': (v) =>
    `فشل إلغاء ربط طلب السحب #${v?.number ?? ''}: ${v?.message ?? ''}`,
  'prCommand.unbindUnsupported':
    'لا تدعم هذه الخدمة الخلفية إلغاء ربط طلبات السحب.',
  'prCommand.readFailed': 'تعذر قراءة ارتباطات طلبات السحب لهذه الجلسة.',
  'prCommand.attachmentsUnsupported': 'أزل المرفقات قبل استخدام /pr.',
  'local.agents': 'إدارة الوكلاء الفرعيين',
  'local.bug': 'إرسال تقرير خطأ',
  'local.compress': 'ضغط السياق في ملخص',
  'local.compressFast': 'ضغط سريع للسياق دون ذكاء اصطناعي',
  'local.config': 'جلب أي إعداد أو تعيينه عبر مسار المفتاح المنقط',
  'local.diff': 'عرض إحصاءات تغييرات شجرة العمل مقارنةً بـ HEAD',
  'local.log': 'عرض سجل الإيداعات لمساحة العمل',
  'local.prs': 'عرض طلبات سحب GitHub المفتوحة لمساحة العمل',
  'local.directory': 'إدارة أدلة مساحة العمل',
  'local.docs': 'فتح وثائق Qwen Code الكاملة',
  'local.doctor': 'تشغيل تشخيصات التثبيت والبيئة',
  'local.dream': 'توحيد ملفات موضوعات الذاكرة التلقائية المُدارة',
  'local.effort': 'تعيين جهد الاستدلال للنماذج القادرة',
  'local.export': 'تصدير سجل الجلسة الحالية إلى ملف',
  'local.forget': 'إزالة المدخلات المطابقة من الذاكرة التلقائية المُدارة',
  'local.pr': 'ربط طلب سحب GitHub بهذه الجلسة',
  'local.hooks': 'إدارة خطافات Qwen Code',
  'local.importConfig': 'استيراد خوادم MCP من إعدادات Claude',
  'local.init': 'تحليل المشروع وإنشاء ملف QWEN.md',
  'local.insight': 'توليد رؤى برمجية من سجل الدردشة',
  'local.lsp': 'عرض حالة خادم LSP',
  'local.remember': 'حفظ ذكرى دائمة في نظام الذاكرة',
  'local.summary': 'توليد ملف ملخص للمشروع',
  'local.workflows':
    'سرد عمليات تشغيل سير العمل أو إيقاف/استئناف تشغيل حي بشكل تعاوني',
  'skilldesc.autofixPr':
    'مراقبة طلب سحب وإصلاح CI وملاحظات المراجعة والتعارضات الخاصة به',
  'skilldesc.batch': 'تشغيل عمليات دفعية عبر العديد من الملفات بالتوازي',
  'skilldesc.dataviz': 'إرشادات تصميم للرسوم البيانية وتصورات البيانات',
  'skilldesc.extensionCreator': 'إنشاء امتدادات Qwen Code واختبارها وتخصيصها',
  'skilldesc.goalDraft': 'تحويل نية غير محددة إلى هدف /goal قابل للتحقق',
  'skilldesc.loop': 'تشغيل موجه وفق جدول أو استيقاظ ذاتي الوتيرة',
  'skilldesc.qcHelper': 'الإجابة عن أسئلة حول استخدام Qwen Code',
  'skilldesc.review':
    'مراجعة الشيفرة المعدّلة بحثًا عن الأخطاء والأمان والجودة',
  'skilldesc.simplify': 'تنظيف التغييرات الأخيرة لإعادة الاستخدام والبساطة',
  'skilldesc.stuck': 'تشخيص جلسات Qwen Code المتجمدة أو البطيئة',
  'skilldesc.agentReproduceAlign':
    'مواءمة ميزة منقولة من Codex/Claude Code مع الأصل',
  'skilldesc.agentReproduceFeature':
    'إعادة إنتاج ميزة قائمة في Codex/Claude Code',
  'skilldesc.autofix':
    'مراجعة التغييرات المحلية وإصلاحها أو تشغيل تدفقات Autofix للمستودع',
  'skilldesc.bugfix': 'إصلاح خطأ من مشكلة GitHub بأسلوب الاستنساخ أولًا',
  'skilldesc.codegraph':
    'تحليل قاعدة الشيفرة عبر الرسم البياني والفهرس المتجهي',
  'skilldesc.createIssue': 'صياغة مشكلة GitHub وإرسالها من فكرة',
  'skilldesc.docsAuditAndRefresh': 'تدقيق docs/ وتحديثها مقابل قاعدة الشيفرة',
  'skilldesc.docsUpdateFromDiff': 'تحديث الوثائق الرسمية من فرق Git المحلي',
  'skilldesc.e2eTesting':
    'تشغيل اختبارات شاملة (E2E) لواجهة سطر أوامر Qwen Code',
  'skilldesc.featDev': 'سير عمل متكامل لميزة غير بسيطة',
  'skilldesc.memoryLeakDebug': 'تشخيص تسربات ذاكرة CLI عبر لقطات الكومة',
  'skilldesc.preparePr': 'إعداد عنوان ونص طلب سحب GitHub من الفرع',
  'skilldesc.qwenCodeClaw': 'استخدام Qwen Code كوكيل لفهم الشيفرة',
  'skilldesc.structuredDebugging': 'منهجية قائمة على الفرضيات للأخطاء الصعبة',
  'skilldesc.terminalCapture': 'أتمتة اختبار لقطات واجهة الطرفية',
  'skilldesc.tmuxRealUserTesting':
    'اختبار المستخدم الحقيقي عبر tmux مع حفظ السجلات',
  'skilldesc.triage': 'فرز ومراجعة مشكلات وطلبات سحب Qwen Code',
  'local.approvalMode': 'تغيير وضع الموافقة',
  'local.auth': 'ربط مزود نماذج لغوية (LLM)',
  'auth.title': 'ربط مزود',
  'auth.connectModel': 'ربط نموذج',
  'auth.required': 'اربط نموذجًا قبل إرسال الرسالة.',
  'auth.saved': 'تم حفظ إعدادات النموذج.',
  'auth.step.group': 'النوع',
  'auth.step.authorization': 'التفويض',
  'auth.step.provider': 'المزود',
  'auth.step.protocol': 'البروتوكول',
  'auth.step.api': 'API',
  'auth.step.baseUrl': 'الرابط الأساسي',
  'auth.step.apiKey': 'مفتاح API',
  'auth.step.models': 'معرّفات النماذج',
  'auth.step.advanced': 'إعدادات متقدمة',
  'auth.format': 'تنسيق واجهة API',
  'auth.optionalAdvanced': 'إعدادات متقدمة (اختيارية)',
  'auth.reviewConfig': 'مراجعة الإعدادات',
  'auth.protocol.openai': 'متوافق مع OpenAI',
  'auth.protocol.openaiDesc': 'تنسيق OpenAI API القياسي (الأكثر شيوعًا)',
  'auth.protocol.anthropic': 'متوافق مع Anthropic',
  'auth.protocol.anthropicDesc': 'تنسيق Anthropic Messages API',
  'auth.protocol.gemini': 'متوافق مع Gemini',
  'auth.protocol.geminiDesc': 'تنسيق Google Gemini API',
  'auth.api.chatCompletions': 'Chat Completions',
  'auth.api.responses': 'Responses',
  'auth.apiKeyRequired': 'لا يمكن أن يكون مفتاح API فارغًا.',
  'auth.baseUrlInvalid':
    'أدخل رابط HTTP أو HTTPS صالحًا بدون اسم مستخدم أو كلمة مرور.',
  'auth.baseUrlPrompt': 'أدخل نقطة نهاية API لهذا البروتوكول.',
  'auth.baseUrlRequired': 'لا يمكن أن يكون الرابط الأساسي فارغًا.',
  'auth.documentation': 'الوثائق',
  'auth.modelsRequired': 'لا يمكن أن تكون معرّفات النماذج فارغة.',
  'auth.review': 'مراجعة',
  'auth.reviewText': 'راجع إعدادات الاتصال والنموذج قبل الحفظ.',
  'auth.save': 'حفظ',
  'auth.saving': 'جارٍ الحفظ...',
  'auth.termsTitle': 'شروط الخدمة وإشعار الخصوصية',
  'auth.continue': 'متابعة',
  'auth.modelsPrompt': (v) =>
    `أدخل معرّفات النماذج مفصولة بفواصل. أمثلة: ${v?.['modelIds'] ?? ''}`,
  'auth.advanced.prompt': 'اختياري: هيّئ إعدادات التوليد المتقدمة.',
  'auth.advanced.thinking': 'تفعيل التفكير',
  'auth.advanced.thinkingDesc':
    'تفعيل الاستدلال الموسّع. اتركه متوقفًا لاستخدام افتراضي النموذج.',
  'auth.advanced.modality': 'تفعيل الوسائط',
  'auth.advanced.modalityDesc':
    'يفعّل قدرات الإدخال متعدد الوسائط (صور، فيديو، إلخ).',
  'auth.advanced.modalityImage': 'صور',
  'auth.advanced.modalityVideo': 'فيديو',
  'auth.advanced.modalityAudio': 'صوت',
  'auth.advanced.modalityPdf': 'PDF',
  'auth.advanced.contextWindow': 'نافذة السياق',
  'auth.advanced.contextDesc':
    'سعة نافذة السياق بالرموز. اتركه فارغًا لاستنتاج الحد من معرّف النموذج.',
  'auth.advanced.contextPlaceholder': 'نافذة السياق (اختياري)',
  'auth.advanced.maxTokens': 'الحد الأقصى لرموز الإخراج',
  'auth.advanced.maxTokensDesc':
    'الحد الأقصى للرموز في كل رد. اتركه فارغًا لاستنتاج الحد من معرّف النموذج.',
  'auth.advanced.tokenLimitInvalid': (v) =>
    `يجب أن يكون ${v?.['field'] ?? 'حد الرموز'} عددًا صحيحًا بين 1 و10,000,000.`,
  'auth.advanced.modalitiesRequired':
    'حدد نوع إدخال واحدًا على الأقل أو أوقف تفعيل الوسائط.',
  'auth.advanced.defaults': 'استخدام افتراضيات النموذج',
  'auth.apiKeySet': 'مُعيّن (مخفي)',
  'local.btw':
    'اطرح سؤالًا جانبيًا سريعًا دون التأثير على المحادثة الرئيسية. الاستخدام: /btw <your question>',
  'btw.empty': 'يُرجى كتابة سؤال. الاستخدام: /btw <your question>',
  'btw.side.empty': 'يُرجى كتابة سؤال. الاستخدام: /btw side <your question>',
  'btw.emptyAnswer': 'لم يتم استلام أي رد.',
  'btw.failed': 'فشلت الإجابة عن سؤال btw',
  'local.clear':
    'بدء جلسة جديدة بسياق فارغ؛ تبقى الجلسة السابقة على القرص (يمكن استئنافها عبر /resume)',
  'local.context':
    'عرض تفصيل استخدام نافذة السياق. استخدم "/context detail" للتفصيل لكل عنصر.',
  'local.copy': 'نسخ آخر مخرجات أو مقتطف',
  'local.delete': 'حذف جلسة نهائيًا',
  'local.release': 'تحرير جلسة حية',
  'local.rewind': 'إرجاع المحادثة الحالية',
  'local.branch': 'تفريع المحادثة الحالية إلى جلسة جديدة',
  'local.fork': 'بدء وكيل خلفي من هذه المحادثة',
  'local.help': 'عرض المساعدة والأوامر',
  'local.language': 'تغيير لغة الواجهة',
  'local.mcp': 'إدارة خوادم MCP',
  'local.memory': 'إدارة الذاكرة',
  'local.model': 'تبديل النموذج أو تعيين النموذج السريع',
  'local.new': 'بدء محادثة جديدة',
  'local.plan': 'الدخول إلى وضع التخطيط',
  'local.goal': 'تعيين هدف ومواصلة العمل حتى يتحقق',
  'local.recap': 'توليد ملخص للجلسة',
  'recap.label': 'ملخص الجلسة',
  'recap.title': 'ملخص الجولة السابقة',
  'recap.lastTurn': 'بداية الجولة الأخيرة',
  'recap.dismiss': 'إغلاق ملخص الجلسة',
  'recap.regenerate': 'إعادة توليد ملخص الجلسة',
  'recap.loading': 'جارٍ توليد الملخص...',
  'recap.empty': 'لا يوجد سياق محادثة كافٍ لتوليد ملخص بعد.',
  'recap.failed': 'فشل توليد الملخص',
  'recap.unavailable': 'لا يتوفر ملخص.',
  'recap.goal': 'الهدف (الطلب)',
  'recap.done': 'تم إنجازه',
  'recap.blocked': 'العوائق',
  'recap.next': 'الخطوة التالية',
  'recap.request': 'عرض الطلب',
  'recap.answer': 'عرض الرد',
  'recap.draft': 'إضافة الخطوة التالية إلى المسودة',
  'recap.sourceMissing': 'المصدر لم يعد متاحًا. أعد تشغيل ‎/recap.',
  'recap.draftBlocked':
    'لم تتغير المسودة. تحقق من المصدر واستخدم حقل رسالة فارغًا.',
  'rewind.action': 'إرجاع',
  'rewind.confirm': 'تأكيد الإرجاع',
  'rewind.empty': 'لا تتوفر لقطات إرجاع لهذه الجلسة.',
  'rewind.failed': (v) => `فشل إرجاع الجلسة: ${v?.['reason'] ?? ''}`,
  'rewind.identityUnavailable': 'لا تملك هذه اللقطة هوية موجه للإرجاع إليها.',
  'rewind.loading': 'جارٍ تحميل لقطات الإرجاع...',
  'rewind.promptFallback': (v) => `الموجه ${v?.['id'] ?? ''}`,
  'rewind.rewinding': 'جارٍ الإرجاع...',
  'rewind.subtitle': 'يتم إرجاع المحادثة فقط. لن تتغير الملفات.',
  'rewind.title': 'إرجاع المحادثة',
  'rewind.turn': (v) => `الموجه ${v?.['turn'] ?? 0}`,
  'local.rename': 'إعادة تسمية الجلسة الحالية',
  'rename.empty':
    'يُرجى إدخال اسم للجلسة، مثل /rename project debugging، أو استخدام /rename --auto.',
  'rename.success': (v) => `تمت إعادة تسمية الجلسة إلى ${v?.['name'] ?? ''}`,
  'local.reset': 'إعادة تعيين المحادثة الحالية',
  'local.resume': 'استئناف جلسة سابقة',
  'local.skills': 'عرض المهارات المتاحة',
  'local.stats': 'عرض إحصاءات الجلسة',
  'local.tasks': 'عرض مهام الخلفية',
  'local.status': 'عرض معلومات الإصدار',
  'local.theme': 'تغيير المظهر',
  'local.settings': 'عرض الإعدادات وتعديلها',
  'local.schedule': 'إدارة المهام المجدولة',
  'local.extensions':
    'إدارة الامتدادات. الاستخدام: /extensions manage|install <source>',
  'extensions.label': 'امتداد',
  'extensions.action.failed': (v) =>
    `فشل إجراء الامتداد${
      v?.['name']
        ? ` لـ "${v['name']}"`
        : v?.['source']
          ? ` من "${v['source']}"`
          : ''
    }: ${v?.['error'] ?? 'خطأ غير معروف'}`,
  'extensions.commands.refreshFailed': 'فشل تحديث أوامر الامتدادات.',
  'extensions.install.failed': (v) =>
    `فشل تثبيت الامتداد${
      v?.['source'] ? ` من "${v['source']}"` : ''
    }: ${v?.['error'] ?? 'خطأ غير معروف'}`,
  'extensions.manage.agents': 'الوكلاء:',
  'extensions.manage.actions': 'إجراءات الامتداد',
  'extensions.manage.add': 'إضافة',
  'extensions.manage.checkingUpdates': 'جارٍ التحقق من التحديثات...',
  'extensions.manage.checkUpdates': 'التحقق من التحديثات',
  'extensions.manage.commands': 'الأوامر:',
  'extensions.manage.contextFiles': 'ملفات السياق:',
  'extensions.manage.count': (v) => `${v?.['count'] ?? 0} امتدادات مثبّتة`,
  'extensions.manage.setting.disabled': 'معطّل',
  'extensions.manage.setting.default': 'افتراضي',
  'extensions.manage.setting.enabled': 'مفعّل',
  'extensions.manage.setting.unknown': 'غير متاح',
  'extensions.manage.setting.unavailableDescription':
    'لم تُعد الخدمة إعدادات الامتداد المحددة النطاق. أعد تشغيل qwen serve وحاول مرة أخرى.',
  'extensions.manage.userSetting': 'الإعداد العام',
  'extensions.manage.userSettingDescription':
    'ينطبق على مساحات عملك ما لم يتجاوزه إعداد مساحة عمل.',
  'extensions.manage.workspaceSetting': 'إعداد مساحة العمل',
  'extensions.manage.workspaceSettingDescription':
    'ينطبق على مساحة العمل الحالية فقط.',
  'extensions.manage.disable': 'تعطيل الامتداد',
  'extensions.manage.disabled': (v) =>
    `تم تعطيل الامتداد "${v?.['name'] ?? 'extension'}".`,
  'extensions.manage.disabling': (v) =>
    `جارٍ تعطيل الامتداد "${v?.['name'] ?? 'extension'}"…`,
  'extensions.manage.inherited': (v) =>
    `يستخدم الامتداد "${v?.['name'] ?? 'extension'}" الآن الإعداد العام.`,
  'extensions.manage.inheriting': (v) =>
    `جارٍ إعادة تعيين الامتداد "${v?.['name'] ?? 'extension'}" إلى الإعداد العام…`,
  'extensions.manage.empty': 'لا توجد امتدادات مثبّتة.',
  'extensions.manage.emptyAgents': 'لا يضم هذا الامتداد وكلاء.',
  'extensions.manage.emptyCommands': 'لا يضم هذا الامتداد أوامر.',
  'extensions.manage.emptyContextFiles': 'لا يضم هذا الامتداد ملفات سياق.',
  'extensions.manage.emptyDescription':
    'ثبّت امتدادًا لإضافة أوامر أو مهارات أو وكلاء أو خوادم MCP.',
  'extensions.manage.emptyMcpServers': 'لا يضم هذا الامتداد خوادم MCP.',
  'extensions.manage.emptySkills': 'لا يضم هذا الامتداد مهارات.',
  'extensions.manage.enable': 'تفعيل الامتداد',
  'extensions.manage.enabled': (v) =>
    `تم تفعيل الامتداد "${v?.['name'] ?? 'extension'}".`,
  'extensions.manage.enabling': (v) =>
    `جارٍ تفعيل الامتداد "${v?.['name'] ?? 'extension'}"…`,
  'extensions.manage.install': 'تثبيت',
  'extensions.manage.installDescription':
    'أدخل مصدر GitHub أو Git أو npm، أو ارفع أرشيف امتداد.',
  'extensions.manage.sourceTab': 'المصدر',
  'extensions.manage.archiveTab': 'الأرشيف',
  'extensions.manage.archiveSelect': 'اختر أرشيف .zip أو .tar.gz.',
  'extensions.manage.archiveSelected': (v) =>
    `الأرشيف المحدد: ${v?.['name'] ?? 'أرشيف الامتداد'}`,
  'extensions.manage.archiveTooLarge':
    'يجب أن يكون حجم أرشيفات الامتدادات 10 MB أو أقل.',
  'extensions.manage.archiveEmpty': 'أرشيف الامتداد المحدد فارغ.',
  'extensions.manage.archiveInvalid':
    'اختر أرشيف امتداد .zip أو .tar.gz باسم ملف صالح يصل إلى 255 بايت.',
  'extensions.manage.installSelectPluginDescription': (v) =>
    `اختر إضافة من "${v?.['marketplace'] ?? 'هذا المتجر'}".`,
  'extensions.manage.installTitle': 'إضافة امتداد',
  'extensions.manage.installType': 'نوع التثبيت:',
  'extensions.manage.mcpServers': 'خوادم MCP:',
  'extensions.manage.marketplaceRoot': 'جذر المتجر',
  'extensions.manage.name': 'الاسم:',
  'extensions.manage.notUpdatable': 'غير قابل للتحديث',
  'extensions.manage.operationFailed': 'فشلت عملية الامتداد.',
  'extensions.manage.noDescription': 'لا يوجد وصف',
  'extensions.manage.noMatches': 'لا توجد امتدادات مطابقة.',
  'extensions.manage.origin': 'المصدر:',
  'extensions.manage.overview': 'نظرة عامة',
  'extensions.manage.path': 'المسار:',
  'extensions.manage.queued': (v) =>
    `تم وضع إجراء الامتداد في قائمة الانتظار لـ "${v?.['name'] ?? 'extension'}".`,
  'extensions.manage.refreshFailed': (v) =>
    `نجح إجراء الامتداد، ولكن فشل تحديث الجلسة${
      v?.['error'] ? `: ${v['error']}` : '.'
    }`,
  'extensions.manage.restartRequired': 'تم التحديث؛ يلزم إعادة التشغيل',
  'extensions.manage.search': 'البحث في الامتدادات…',
  'extensions.manage.selectExtension': 'اختر امتدادًا',
  'extensions.manage.settings': 'الإعدادات:',
  'extensions.manage.skills': 'المهارات:',
  'extensions.manage.source': 'المصدر:',
  'extensions.manage.sourcePlaceholder': 'https://github.com/owner/repository',
  'extensions.manage.status': 'الحالة:',
  'extensions.manage.status.disabled': 'معطّل',
  'extensions.manage.status.enabled': 'مفعّل',
  'extensions.manage.title': 'إدارة الامتدادات',
  'extensions.manage.unknownUpdate': 'غير معروف',
  'extensions.manage.uninstalled': (v) =>
    `تم إلغاء تثبيت الامتداد "${v?.['name'] ?? 'extension'}".`,
  'extensions.manage.uninstalling': (v) =>
    `جارٍ إلغاء تثبيت الامتداد "${v?.['name'] ?? 'extension'}"…`,
  'extensions.manage.uninstallAction': 'إلغاء تثبيت الامتداد',
  'extensions.manage.uninstallConfirm': (v) =>
    `إلغاء تثبيت الامتداد "${v?.['name'] ?? 'extension'}"؟`,
  'extensions.manage.upToDate': 'مُحدّث',
  'extensions.manage.update': 'تحديث الامتداد',
  'extensions.manage.updateAvailable': 'يتوفر تحديث',
  'extensions.manage.updateError': 'فشل التحقق من التحديثات',
  'extensions.manage.updateComplete': 'تم التحديث',
  'extensions.manage.updatedWithWarnings': 'تم التحديث مع تحذيرات',
  'extensions.manage.updateStatus': 'حالة التحديث:',
  'extensions.manage.updating': 'جارٍ التحديث…',
  'extensions.manage.updatingExtension': (v) =>
    `جارٍ تحديث الامتداد "${v?.['name'] ?? 'extension'}"…`,
  'extensions.manage.updated': (v) =>
    `تم تحديث الامتداد "${v?.['name'] ?? 'extension'}".`,
  'extensions.manage.updatedWithVersion': (v) =>
    `تم تحديث الامتداد "${v?.['name'] ?? 'extension'}" إلى v${v?.['version'] ?? ''}.`,
  'extensions.manage.version': 'الإصدار:',
  'extensions.manage.viewDetails': 'عرض التفاصيل',
  'extensions.install.installed': (v) =>
    `تم تثبيت الامتداد "${v?.['name'] ?? 'extension'}".`,
  'extensions.install.installedWithVersion': (v) =>
    `تم تثبيت الامتداد "${v?.['name'] ?? 'extension'}" v${v?.['version'] ?? ''}.`,
  'extensions.install.missingOptionValue': (v) =>
    `قيمة مفقودة للخيار ${v?.['option'] ?? 'option'}`,
  'extensions.install.requestFailed': 'فشل تثبيت الامتداد',
  'extensions.install.started': (v) =>
    `جارٍ تثبيت الامتداد من "${v?.['source'] ?? ''}"...`,
  'extensions.install.unknownOption': (v) =>
    `خيار غير معروف ${v?.['option'] ?? ''}`,
  'extensions.install.usage': 'الاستخدام: /extensions manage|install <source>',
  'extensions.install.waitForSession': 'انتظر اتصال الجلسة قبل تثبيت امتداد.',
  'local.tools': 'سرد الأدوات المتاحة. الاستخدام: /tools [desc]',
  'loadWarning.commands':
    'فشل تحميل قائمة الأوامر؛ قد تكون أوامر الشرطة المائلة غير مكتملة.',
  'loadWarning.context':
    'فشل تحميل سياق الجلسة؛ قد يكون الوضع الحالي غير دقيق.',
  'loadWarning.models':
    'فشل تحميل قائمة النماذج؛ قد لا تتوفر بعض تفاصيل النماذج.',
  'mcp.action.authHint': 'غير مكشوف من الخدمة الخلفية بعد',
  'mcp.action.authMessage': 'لا يكشف خادم الخدمة الخلفية مصادقة MCP بعد.',
  'mcp.action.enableMessage':
    'لا يكشف خادم الخدمة الخلفية تفعيل/تعطيل MCP بعد.',
  'mcp.actions': 'إجراءات الخادم',
  'mcp.oauth.timeout': 'انتهت مهلة المصادقة. حدّث للتحقق من الحالة.',
  'mcp.oauth.authenticationFailed': 'فشلت المصادقة.',
  'mcp.oauth.statusFailed': 'فشل التحقق من حالة المصادقة.',
  'mcp.oauth.serverRemoved': 'تمت إزالة خادم MCP أثناء المصادقة.',
  'mcp.clientBudget': (v) =>
    `${v?.['count'] ?? 0}/${v?.['budget'] ?? 0} عملاء · ${v?.['mode'] ?? 'off'}`,
  'mcp.descriptionTitle': 'الوصف',
  'mcp.basicInfo': 'معلومات أساسية',
  'mcp.action.edit': 'تعديل',
  'mcp.reconnect.authenticationRequired': 'المصادقة مطلوبة قبل إعادة الاتصال.',
  'mcp.action.restart': 'إعادة تشغيل',
  'mcp.action.toolsHint': 'Enter للفحص',
  'mcp.emptyDescription': 'أضف خادم MCP لإدارته هنا.',
  'mcp.expand': 'توسيع خادم MCP',
  'mcp.collapse': 'طي خادم MCP',
  'mcp.inputSchema': 'مخطط الإدخال',
  'mcp.loadingStatus': 'جارٍ تحميل حالة MCP...',
  'mcp.loadingTools': 'جارٍ تحميل الأدوات...',
  'mcp.name': 'الاسم',
  'mcp.noDescription': 'لا يوجد وصف',
  'mcp.noMatches': 'لا توجد خوادم MCP مطابقة.',
  'mcp.add.button': 'إضافة',
  'mcp.add.adding': 'جارٍ إضافة خادم MCP…',
  'mcp.add.title': 'إضافة خادم MCP',
  'mcp.add.description': 'احفظ خادم MCP في مساحة العمل هذه باسم وتكوين.',
  'mcp.add.name': 'الاسم',
  'mcp.add.serverDescription': 'الوصف',
  'mcp.add.serverDescriptionPlaceholder': 'صِف خادم MCP هذا',
  'mcp.add.scope': 'الموقع',
  'mcp.add.scope.global': 'عام',
  'mcp.add.nameRequired': 'أدخل اسم خادم MCP.',
  'mcp.add.config': 'التكوين (JSON)',
  'mcp.add.configInvalid': 'يجب أن يكون التكوين كائن JSON.',
  'mcp.add.done': (v) => `تمت إضافة ${v?.['name'] ?? 'خادم MCP'}.`,
  'mcp.edit.title': 'تعديل خادم MCP',
  'mcp.edit.description': 'حدّث الوصف أو التكوين. لا يمكن تغيير الاسم والموقع.',
  'mcp.edit.save': 'حفظ التغييرات',
  'mcp.edit.saving': 'جارٍ حفظ التغييرات…',
  'mcp.edit.done': (v) => `تم تحديث ${v?.['name'] ?? 'خادم MCP'}.`,
  'mcp.edit.notFound': 'لم يعد خادم MCP موجودًا في الإعدادات.',
  'mcp.runtime.notUpdated': 'تم حفظ التكوين، ولكن لم يتم تحديث الجلسة الحالية.',
  'mcp.runtime.removeNotUpdated':
    'تم حذف التكوين، ولكن لم يتم تحديث الجلسة الحالية.',
  'mcp.discovery.empty': 'لم يتم تكوين أي خوادم MCP.',
  'mcp.add.settingsUnavailable': 'إعدادات مساحة العمل غير متاحة.',
  'mcp.action.remove': 'حذف',
  'mcp.remove.title': 'حذف خادم MCP',
  'mcp.remove.description': (v) =>
    `إزالة خادم MCP "${v?.['name'] ?? ''}" من مساحة العمل هذه؟`,
  'mcp.remove.description.global': (v) =>
    `إزالة خادم MCP "${v?.['name'] ?? ''}" من الإعدادات العامة؟`,
  'mcp.remove.done': (v) => `تم حذف ${v?.['name'] ?? 'خادم MCP'}.`,
  'mcp.remove.notWorkspace': 'خادم MCP هذا غير معرّف في إعدادات مساحة العمل.',
  'mcp.source.all': 'الكل',
  'mcp.noSchema': 'لا يوجد مخطط إدخال.',
  'mcp.oauth.open': 'فتح صفحة المصادقة',
  'mcp.serverTool': 'أداة الخادم',
  'mcp.configuredServers': 'خوادم MCP المُكوّنة:',
  'mcp.fromExtension': (v) => `(من ${v?.['name'] ?? ''})`,
  'mcp.viewDetails': 'عرض التفاصيل',
  'mcp.resources': 'الموارد',
  'mcp.resourcesUnavailable': 'تفاصيل الموارد غير متاحة.',
  'mcp.noResources': 'لا توجد موارد.',
  'mcp.resourceCount': (v) =>
    arPlural(
      v?.['count'],
      '0 موارد',
      'مورد واحد',
      'موردان',
      `${v?.['count']} موارد`,
      `${v?.['count']} موردًا`,
      `${v?.['count']} مورد`,
    ),
  'mcp.promptCount': (v) =>
    arPlural(
      v?.['count'],
      '0 موجهات',
      'موجه واحد',
      'موجهان',
      `${v?.['count']} موجهات`,
      `${v?.['count']} موجهًا`,
      `${v?.['count']} موجه`,
    ),
  'mcp.resource.uriLabel': 'URI:',
  'mcp.resource.nameLabel': 'الاسم:',
  'mcp.resource.mimeTypeLabel': 'نوع MIME:',
  'mcp.resource.sizeLabel': 'الحجم:',
  'mcp.resource.bytes': (v) => `${v?.['count'] ?? 0} بايت`,
  'mcp.settings': 'الإعدادات',
  'mcp.extension': (v) => `الامتداد: ${v?.['name'] ?? ''}`,
  'mcp.restartSkipped': (v) =>
    `تم تخطي ${v?.['name'] ?? ''}: ${v?.['reason'] ?? ''}`,
  'mcp.restarted': (v) =>
    `تمت إعادة تشغيل ${v?.['name'] ?? ''} في ${v?.['duration'] ?? 0} مللي ثانية`,
  'mcp.restartEntries': (v) =>
    `تمت إعادة تشغيل ${v?.['restarted'] ?? 0}/${v?.['total'] ?? 0} مدخلات ${v?.['name'] ?? ''}${v?.['failedReasons'] ? ` (فشل: ${v['failedReasons']})` : ''}`,
  'mcp.status.blocked': 'محظور',
  'mcp.status.connecting': 'جارٍ الاتصال',
  'mcp.status.disconnected': 'غير متصل',
  'mcp.status.ready': 'جاهز',
  'mcp.tipDesc': 'لعرض أوصاف الخوادم والأدوات',
  'mcp.tipNodesc': 'لإخفاء الأوصاف',
  'mcp.tipSchema': 'لعرض مخططات معاملات الأدوات',
  'mcp.tips': '💡 نصائح:',
  'mcp.toolsLabel': 'الأدوات:',
  'mcp.title': 'خوادم MCP',
  'mcp.transport': 'بروتوكول النقل',
  'mcp.use': 'استخدام',
  'goal.statusActive': '/goal نشط',
  'goal.status.active': 'قيد التقدم',
  'goal.status.paused': 'متوقف مؤقتًا',
  'goal.status.blocked': 'متوقف بسبب عائق',
  'goal.status.usage_limited': 'محدود بالاستخدام',
  'goal.status.complete': 'مكتمل',
  'goal.activity.idle': 'في الانتظار',
  'goal.activity.running': 'يعمل',
  'goal.activity.verifying': 'جارٍ التحقق',
  'goal.edit': 'تعديل الهدف',
  'goal.pause': 'إيقاف الهدف مؤقتًا',
  'goal.resume': 'استئناف الهدف',
  'goal.turnsOfBudget': (v) =>
    `${v?.['count'] ?? 0} / ${arPlural(v?.['budget'], '0 أدوار', 'دور واحد', 'دورين', `${v?.['budget']} أدوار`, `${v?.['budget']} دورًا`, `${v?.['budget']} دور`)}`,
  'goal.activeOfBudget': (v) => `${v?.['used'] ?? ''} / ${v?.['budget'] ?? ''}`,
  'goal.tokens': (v) => `${v?.['used'] ?? 0} رمز`,
  'goal.tokensOfBudget': (v) =>
    `${v?.['used'] ?? 0} / ${v?.['budget'] ?? 0} رمز`,
  'goals.title': 'الأهداف',
  'goals.subtitle':
    'يبقي الهدف جلسته قيد العمل حتى يتحقق الشرط. تظهر هنا فقط الجلسات المحمّلة حاليًا — ويتقدم الهدف فقط أثناء تشغيل جلسته.',
  'goals.loading': 'جارٍ تحميل الأهداف…',
  'goals.count': (v) =>
    arPlural(
      v?.['count'],
      '0 أهداف نشطة',
      'هدف نشط واحد',
      'هدفان نشطان',
      `${v?.['count']} أهداف نشطة`,
      `${v?.['count']} هدفًا نشطًا`,
      `${v?.['count']} هدف نشط`,
    ),
  'goals.empty': 'لا توجد أهداف نشطة. عيّن هدفًا باستخدام /goal <condition>.',
  'goals.refresh': 'تحديث',
  'goals.new': 'هدف جديد',
  'goals.workspace': 'مساحة العمل',
  'goals.newHint':
    'يبدأ الهدف في جلسة جديدة ويعمل حتى يتحقق شرطه. لوضع حد أقصى للأدوار أو الوقت، شغّل /config model.goalMaxTurns=20 أو /config model.goalMaxActiveMinutes=30 في الدردشة؛ ويسري بعد إعادة تشغيل الخدمة الخلفية على الأهداف المنشأة لاحقًا.',
  'goals.condition': 'الشرط',
  'goals.conditionPlaceholder':
    'مثلًا: ينجح `npm test` برمز خروج 0 ولا يبلّغ `npm run lint` عن أي تحذيرات (الصق المخرجات)؛ لا تعدّل ملفات الاختبار؛ وكإرشاد للنموذج، توقف كمتعثّر بعد 20 دورًا',
  'goals.cancel': 'إلغاء',
  'goals.create': 'تعيين الهدف',
  'goals.creating': 'جارٍ البدء…',
  'goals.saving': 'جارٍ الحفظ…',
  'goals.save': 'حفظ',
  'goals.edit': 'تعديل الهدف',
  'goals.objective': 'الهدف',
  'goals.clear': 'مسح الهدف',
  'goals.clearConfirm': (v) => `مسح الهدف "${v?.['condition'] ?? ''}"؟`,
  'goals.running': 'يعمل',
  'goals.idle': 'في الانتظار',
  'goals.dropped': (v) =>
    `تعذر الوصول إلى ${arPlural(v?.['count'], '0 جلسات', 'جلسة واحدة', 'جلستين', `${v?.['count']} جلسات`, `${v?.['count']} جلسة`, `${v?.['count']} جلسة`)} — أي أهداف تشغّلها مفقودة من هذه القائمة.`,
  'goals.workspacesSkipped': (v) =>
    `${arPlural(v?.['count'], '0 مساحات عمل', 'مساحة عمل واحدة', 'مساحتا عمل', `${v?.['count']} مساحات عمل`, `${v?.['count']} مساحة عمل`, `${v?.['count']} مساحة عمل`)} غير معروضة (غير موثوقة أو بعيدة).`,
  'goals.notYetEvaluated': 'لم يُقيّم بعد',
  'goals.openSessionHint': 'فتح جلسة هذا الهدف',
  'goals.error.emptyCondition': 'أدخل شرطًا للهدف.',
  'goals.error.clearKeyword': (v) =>
    `"${v?.['word'] ?? ''}" يمسح الهدف بدلًا من تعيينه. صِف الشرط المراد العمل نحوه.`,
  'goals.error.createFailed': 'فشل بدء الهدف',
  'goals.error.workspaceUnavailable':
    'مساحة العمل المحددة غير متاحة أو غير موثوقة.',
  'goals.error.saveFailed': 'فشل حفظ الهدف',
  'goals.error.goalUnavailable': 'لم يعد الهدف متاحًا.',
  'goals.error.requiresObjective': (v) =>
    `/goal ${v?.['keyword'] ?? 'set'} يتطلب هدفًا.`,
  'goals.error.invalidCommand': 'أمر /goal غير صالح',
  'goals.error.goalsUnavailable': 'عرض الأهداف غير متاح على هذه الواجهة.',
  'goals.error.attachmentsUnsupported': 'أزل المرفقات قبل استخدام /goal.',
  'goals.error.editFailed': 'فشل تعديل الهدف',
  'goals.error.pauseFailed': 'فشل إيقاف الهدف مؤقتًا',
  'goals.error.resumeFailed': 'فشل استئناف الهدف',
  'goals.error.clearFailed': 'فشل مسح الهدف',
  'goals.error.controlBusy':
    'لا يزال عنصر تحكم آخر للهدف قيد التشغيل. حاول مرة أخرى بعد انتهائه.',
  'memory.add': 'إضافة',
  'memory.add.desc': 'كتابة ذكرى دائمة',
  'memory.autoDream': (v) =>
    `الحلم التلقائي: ${v?.['status'] ?? 'غير معروف'} · ${v?.['lastDream'] ?? 'أبدًا'} · /dream للتشغيل`,
  'memory.autoDreamUnsupported':
    'إعدادات الحلم التلقائي غير متاحة من web-shell بعد.',
  'memory.autoFolder': 'فتح مجلد الذاكرة التلقائية',
  'memory.autoMemory': (v) =>
    `الذاكرة التلقائية: ${v?.['status'] ?? 'غير معروف'}`,
  'memory.autoMemoryUnsupported':
    'إعدادات الذاكرة التلقائية غير متاحة من web-shell بعد.',
  'memory.autoSkill': (v) =>
    `المهارة التلقائية: ${v?.['status'] ?? 'غير معروف'}`,
  'memory.autoSkillUnsupported':
    'إعدادات المهارة التلقائية غير متاحة من web-shell بعد.',
  'memory.chooseScope': 'اختر مكان حفظ الذكرى',
  'memory.closed': 'تم إغلاق لوحة الذاكرة.',
  'memory.contentEmpty': 'محتوى الذكرى فارغ.',
  'memory.file': 'ملف الذاكرة',
  'memory.fileOpen': 'تم فتح ملف الذاكرة.',
  'memory.fileTruncated': 'نص ملف الذاكرة الكامل غير متاح. تم تعطيل التعديل.',
  'memory.files': 'ملفات الذاكرة',
  'memory.footer': 'Enter للتأكيد · Esc للإلغاء',
  'memory.footer.back': 'Esc للرجوع',
  'memory.global': 'المستخدم',
  'memory.global.desc': 'محفوظة في ملف الذاكرة العام للمستخدم',
  'memory.globalReadUnsupported':
    'الذاكرة العامة تقع خارج مساحة العمل المرتبطة، لذا لا تستطيع واجهة قراءة الملفات الحالية في الخدمة الخلفية فتح محتواها.',
  'memory.loading': 'جارٍ تحميل الذاكرة...',
  'memory.loadingFile': 'جارٍ تحميل ملف الذاكرة...',
  'memory.lastDream': 'منذ 5 ساعات',
  'memory.menu': 'الذاكرة',
  'memory.never': 'أبدًا',
  'memory.noFiles': 'لم يتم العثور على ملفات ذاكرة.',
  'memory.on': 'مفعّل',
  'memory.openFolderUnsupported':
    'فتح مجلد الذاكرة التلقائية غير متاح من web-shell بعد.',
  'memory.placeholder': (v) => `اكتب محتوى ${v?.['scope'] ?? 'الذاكرة'}...`,
  'memory.project': 'مساحة العمل',
  'memory.project.desc': 'محفوظة في ملف ذاكرة مساحة العمل هذه',
  'memory.refresh': 'تحديث',
  'memory.refresh.desc': 'إعادة تحميل معلومات ملفات الذاكرة',
  'memory.refreshed': 'تم تحديث الذاكرة.',
  'memory.save': 'حفظ الذكرى',
  'memory.savedIn': (v) => `تم الحفظ في ${v?.['path'] ?? ''}`,
  'memory.saved': (v) =>
    `تم حفظ ${v?.['scope'] ?? 'الذاكرة'}: ${v?.['bytes'] ?? 0} بايت -> ${v?.['path'] ?? ''}`,
  'memory.saving': 'جارٍ الحفظ...',
  'memory.show': 'عرض',
  'memory.show.desc': 'عرض ملفات الذاكرة المُكوّنة',
  'memory.status': 'ملفات ذاكرة مساحة العمل والمستخدم',
  'memory.unknown': 'غير معروف',
  'memory.write': 'كتابة محتوى الذاكرة',
  'mode.auto.notice':
    'تم تفعيل Auto. تتم الموافقة تلقائيًا على الاستدعاءات الآمنة، بينما تُحظر الخطرة أو تُرسل للتأكيد. للخروج من Auto، اختر وضعًا آخر من قائمة أوضاع الموافقة إن وُجد.',
  'autoApproval.title': 'موافقة Auto',
  'autoApproval.result.reviewing': 'قيد المراجعة',
  'autoApproval.result.approved': 'تمت الموافقة',
  'autoApproval.result.blocked': 'محظور',
  'autoApproval.result.fallback': 'تحويل للمراجعة اليدوية',
  'autoApproval.result.cancelled': 'ملغى',
  'autoApproval.sourceLabel': 'المصدر',
  'autoApproval.source.policy': 'السياسة',
  'autoApproval.source.allow-rule': 'قاعدة السماح',
  'autoApproval.source.classifier': 'التقييم التلقائي',
  'autoApproval.source.fallback': 'تحويل يدوي',
  'autoApproval.source.fast-path:shell': 'المسار السريع لأوامر الصدفة',
  'autoApproval.source.fast-path:non-shell': 'المسار السريع لمساحة العمل',
  'autoApproval.source.blocked:destructive-command': 'حماية الأوامر التدميرية',
  'autoApproval.reasonLabel': 'السبب',
  'autoApproval.reason.classifier_blocked': 'محظور بالتقييم',
  'autoApproval.reason.destructive_command': 'أمر تدميري',
  'autoApproval.reason.safety_check': 'فحص الأمان',
  'autoApproval.reason.ask_rule': 'قاعدة التأكيد',
  'autoApproval.reason.plan_mode_floor': 'متطلب وضع التخطيط',
  'autoApproval.reason.org_ask_ceiling': 'سياسة المؤسسة',
  'autoApproval.reason.classifier_unavailable': 'التقييم غير متاح',
  'autoApproval.reason.external_write': 'كتابة خارج مساحة العمل',
  'autoApproval.reason.external_read': 'قراءة خارج مساحة العمل',
  'autoApproval.reason.external_directory': 'دليل خارج مساحة العمل',
  'autoApproval.reason.classifier_blocked_retry':
    'إعادة محاولة إجراء محظور سابقًا',
  'autoApproval.reason.consecutive_block': 'حد الحظر المتتالي',
  'autoApproval.reason.consecutive_unavailable': 'حد عدم التوفر المتتالي',
  'autoApproval.reason.total_denial': 'حد الرفض في الجلسة',
  'autoApproval.stage.fast': 'سريع',
  'autoApproval.stage.thinking': 'التفكير',
  'autoApproval.stage.main': 'النموذج الرئيسي',
  'autoApproval.stageStatus.running': 'قيد التنفيذ',
  'autoApproval.stageStatus.completed': 'مكتمل',
  'autoApproval.stageStatus.unavailable': 'غير متاح',
  'autoApproval.stageStatus.cancelled': 'ملغى',
  'autoApproval.duration': 'المدة',
  'autoApproval.stageDuration': 'مدة المرحلة',
  'autoApproval.model': 'النموذج',
  'autoApproval.inputTokens': 'رموز الإدخال',
  'autoApproval.outputTokens': 'رموز الإخراج',
  'autoApproval.totalTokens': 'إجمالي الرموز',
  'mode.footer': '(استخدم Enter للاختيار، وEsc للإلغاء)',
  'mode.name.plan': 'plan',
  'mode.name.default': 'default',
  'mode.name.auto-edit': 'auto-edit',
  'mode.name.yolo': 'yolo',
  'plan.toggle.on': 'التخطيط قبل التنفيذ',
  'plan.toggle.off': (v) =>
    `جارٍ التخطيط؛ التنفيذ بوضع ${v?.['mode'] ?? ''} بعد الموافقة. انقر للخروج من التخطيط.`,
  'toolName.exit_plan_mode': 'تأكيد تنفيذ الخطة',
  'plan.result.started': (v) =>
    `بدأ التنفيذ في [الجلسة الفرعية ${v?.id}](${v?.href}). لا تزال هذه الجلسة في وضع التخطيط.`,
  'plan.result.unconfirmed': (v) =>
    `تعذّر تأكيد بدء الجلسة الفرعية (${v?.reason}). لا تزال هذه الجلسة في وضع التخطيط. تحقّق من وجود جلسة فرعية قيد التشغيل قبل طلب الموافقة مجددًا.`,
  'approval.option.executePlan': (v) =>
    `الموافقة والتنفيذ · ${v?.['mode'] ?? ''}`,
  'approval.option.executeHere': (v) =>
    `التنفيذ في هذه الجلسة · ${v?.['mode'] ?? ''}`,
  'approval.option.executeHereShort': 'التنفيذ في هذه الجلسة',
  'approval.planSubSessionFailed':
    'تعذّر تأكيد بدء الجلسة الفرعية. تحقّق من نتيجة الأداة قبل إعادة المحاولة.',
  'approval.option.executeInSubSession': (v) =>
    `التنفيذ في جلسة فرعية جديدة (الخطة فقط) · ${v?.['mode'] ?? ''}`,
  'approval.option.executeInSubSessionShort': 'التنفيذ في جلسة فرعية جديدة',
  'approval.plan.hereDescription':
    'الاحتفاظ بسياق التخطيط وإنهاء وضع التخطيط هنا',
  'approval.plan.subSessionDescription':
    'نقل الخطة فقط وإبقاء هذه الجلسة في وضع التخطيط',
  'approval.plan.chooseDestination': 'اختيار وجهة التنفيذ',
  'approval.plan.chooseMode': 'وضع الموافقة على التنفيذ',
  'approval.plan.chooseModel': 'النموذج ومستوى التفكير',
  'approval.plan.switchedToSubSession':
    'تم التبديل تلقائيًا إلى جلسة فرعية جديدة للحفاظ على نموذج الجلسة الحالية.',
  'approval.plan.resetModel': 'إعادة ضبط',
  'approval.plan.noReasoning': 'غير مدعوم',
  'mode.label.plan': 'التخطيط',
  'mode.label.default': 'طلب الموافقة',
  'mode.label.auto-edit': 'تعديل تلقائي',
  'mode.label.auto': 'Auto',
  'mode.label.yolo': 'صلاحية كاملة',
  'mode.listLabel.plan': 'التخطيط (plan)',
  'mode.listLabel.default': 'طلب الموافقة (default)',
  'mode.listLabel.auto-edit': 'تعديل تلقائي (auto-edit)',
  'mode.listLabel.auto': 'Auto (موافقة تلقائية)',
  'mode.listLabel.yolo': 'صلاحية كاملة (yolo)',
  'mode.desc.plan': 'التحليل فقط، دون تعديل الملفات أو تنفيذ الأوامر',
  'mode.desc.default':
    'السؤال قبل تشغيل الأوامر أو تعديل الملفات أو الوصول إلى موارد خارجية',
  'mode.desc.auto-edit':
    'الموافقة التلقائية على تعديلات الملفات والسؤال قبل تنفيذ الأوامر أو الإجراءات الحساسة الأخرى',
  'mode.desc.auto':
    'يوافق تلقائيًا على استدعاءات الأدوات الآمنة ويحظر الخطرة أو يطلب تأكيدها',
  'mode.desc.yolo':
    'الموافقة التلقائية على جميع استدعاءات الأدوات في السياقات الموثوقة',
  'mode.select': 'وضع الموافقة',
  'mode.changePending':
    'تغيير الوضع أو تأكيد الخطة معلق. حاول مرة أخرى عند انتهائه.',
  'mode.autoApproved': (v) =>
    v?.['tool']
      ? `تمت الموافقة تلقائيًا: ${v['tool']}`
      : 'تمت الموافقة تلقائيًا على استدعاء الأداة المعلق بتبديل الوضع.',
  'mode.auto-edit': 'قبول التعديلات تلقائيًا',
  'mode.auto-edit.desc': 'الموافقة التلقائية على عمليات قراءة/كتابة الملفات',
  'mode.default': 'الوضع الافتراضي',
  'mode.default.desc': 'السؤال قبل كل استدعاء أداة',
  'mode.plan': 'وضع التخطيط',
  'mode.plan.desc': 'التحليل والتخطيط دون تشغيل الأدوات',
  'mode.unknown': 'وضع غير معروف',
  'mode.yolo': 'وضع YOLO',
  'mode.yolo.desc': 'الموافقة التلقائية على جميع العمليات',
  'model.contextWindow': 'نافذة السياق',
  'model.contextWindow.unknown': '(غير معروف)',
  'model.current': (v) => `الحالي: ${v?.['model'] ?? 'غير معروف'}`,
  'model.modality': 'الوسائط',
  'model.modality.text': 'نص',
  'model.modality.textOnly': 'نص فقط',
  'model.modality.image': 'صور',
  'model.modality.pdf': 'pdf',
  'model.modality.audio': 'صوت',
  'model.modality.video': 'فيديو',
  'model.baseUrl': 'الرابط الأساسي',
  'model.apiKey': 'مفتاح API',
  'model.default': '(افتراضي)',
  'model.notSet': '(غير معيّن)',
  'model.footer': 'Enter للاختيار، ↑↓ للتنقل، Esc للإغلاق',
  'model.searchHint': 'اضغط / للبحث',
  'model.fastHint': 'للاقتراحات والمهام الجانبية',
  'model.refresh': 'تحديث النماذج',
  'model.refreshing': 'جارٍ تحديث النماذج…',
  'model.refreshFailed': (v) => `تعذر تحديث النماذج: ${v?.['error'] ?? ''}`,
  'model.noMatch': (v) => `لا يوجد نموذج يطابق "${v?.['query'] ?? ''}"`,
  'model.unavailable': 'النماذج غير متاحة؛ سيُستخدم افتراضي الخدمة الخلفية.',
  'model.none': 'لا توجد نماذج متاحة',
  'model.select': 'اختيار النموذج',
  'model.manage': 'إدارة النماذج',
  'model.favorites': 'المفضلة',
  'model.recent': 'المستخدمة مؤخرًا',
  'model.pin': 'إضافة إلى المفضلة',
  'model.unpin': 'إزالة من المفضلة',
  'model.section': 'النموذج',
  'model.alias': 'اسم محلي',
  'model.samples': 'عينات غير كافية',
  'model.success': 'نسبة النجاح',
  'model.ttft': (v) => `متوسط زمن أول رمز ${v?.['ms']} مللي ثانية`,
  'model.search': 'البحث عن النماذج',
  'reasoning.options': 'الخيارات',
  'reasoning.thinking': 'التفكير',
  'reasoning.thinkingOff': 'إيقاف التفكير',
  'reasoning.updateFailed': 'فشل تحديث خيارات الاستدلال',
  'model.setFast': 'تعيين النموذج السريع',
  'model.setVoice': 'تعيين نموذج الصوت',
  'auth.purpose.label': 'غرض النموذج',
  'auth.purpose.chat': 'المحادثة',
  'auth.purpose.chatHint':
    'استخدم هذا المزود للمحادثة. يُحتفظ بالنموذج الحالي عندما يكون مضمّنًا في التكوين.',
  'auth.purpose.video': 'توليد الفيديو',
  'auth.purpose.videoHint':
    'اختر بروتوكول الفيديو المتوافق مع عنوان HTTPS هذا.',
  'auth.videoProtocol': 'بروتوكول الفيديو',
  'auth.videoBaseUrl.dashscope-video':
    'أدخل عنوان API الأساسي مثل https://example.com/api/v1. يُضاف مسار video-synthesis تلقائيًا.',
  'auth.videoBaseUrl.openai-videos':
    'أدخل عنوان API الأساسي مثل https://example.com/v1 من دون ‎/videos.',
  'model.setVideo': 'تعيين نموذج الفيديو',
  'auth.purpose.image': 'توليد الصور',
  'auth.purpose.voice': 'نسخ الصوت',
  'auth.purpose.realtime': 'الصوت المباشر',
  'auth.purpose.imageHint':
    'استخدم نقطة نهاية توليد صور HTTPS متوافقة مع DashScope أو MiniMax دون استعلام أو جزء مجزأ. إضافة هذا النموذج تحفظ نموذج المحادثة الحالي.',
  'auth.purpose.voiceHint':
    'استخدم OpenAI Chat Completions مع qwen3-asr-flash أو qwen3-asr-flash-realtime أو fun-asr-realtime أو paraformer-realtime. إضافة هذا النموذج تحفظ نموذج المحادثة الحالي.',
  'model.setAdvisor': 'تعيين نموذج المستشار',
  'model.setImage': 'تعيين نموذج الصور',
  'model.useMain': 'استخدام النموذج الرئيسي',
  'model.disabled': 'معطّل',
  'model.setVision': 'تعيين نموذج الرؤية',
  'model.switch': 'تبديل النموذج',
  'model.unknown': 'غير معروف',
  'resume.current': 'الحالي',
  'resume.activePrompt': 'موجه نشط',
  'resume.filter': 'تصفية',
  'resume.noMatch': (v) => `لا توجد جلسة تطابق "${v?.['query'] ?? ''}"`,
  'resume.none': 'لا توجد جلسات للاستئناف',
  'resume.pressSearch': 'اضغط / للبحث',
  'resume.search': 'بحث',
  'resume.title': 'استئناف الجلسة',
  'skills.actions': 'إجراءات المهارة',
  'skills.disable': 'تعطيل',
  'skills.disableInWorkspace': 'تعطيل في مساحة العمل هذه',
  'skills.disabled': 'تم تعطيل المهارة.',
  'skills.enable': 'تفعيل',
  'skills.enabled': 'تم تفعيل المهارة.',
  'skills.install.action': 'رفع',
  'skills.install.description':
    'ثبّت مهارة من GitHub أو مجلد محلي أو أرشيف ZIP.',
  'skills.install.archiveHelp': (v) =>
    `ZIP: ${v?.['compressed'] ?? ''} MiB مضغوط، ${v?.['expanded'] ?? ''} MiB مستخرج، ${v?.['entries'] ?? ''} مدخلًا؛ وملف SKILL.md الجذري حتى ${v?.['manifest'] ?? ''} MiB. يستمر التثبيت بعد انتهاء الرفع.`,
  'skills.install.legacyHelp':
    'حتى 64 MiB إجمالًا، و32 MiB لكل ملف، و2000 ملف.',
  'skills.install.legacyZipHelp':
    'ملف ZIP حتى 7,864,071 بايت؛ 64 MiB مستخرج، و32 MiB لكل ملف، و2000 ملف.',
  'skills.install.error.archiveTooLarge': (v) =>
    `يتجاوز أرشيف ZIP الحد المضغوط البالغ ${v?.['limit'] ?? ''} MiB.`,
  'skills.install.error.archivePackageTooLarge':
    'يتجاوز الأرشيف 200 MiB بعد الاستخراج، أو يتجاوز ملف SKILL.md الجذري 32 MiB.',
  'skills.install.error.archiveEntries':
    'يحتوي الأرشيف على عدد كبير جدًا من مدخلات ZIP (بحد أقصى 4096، بما في ذلك المجلدات والبيانات الوصفية المتجاهلة).',
  'skills.install.error.zipUpgrade':
    'تقبل هذه الخدمة الخلفية ملفات ZIP حتى 7,864,071 بايت. حدّث الخدمة الخلفية لرفع أرشيفات أكبر.',
  'skills.install.checkingResult': 'جارٍ التحقق من نتيجة التثبيت…',
  'skills.install.stillRunning':
    'لا يزال التثبيت قيد التشغيل. تحقّق من النتيجة مرة أخرى؛ لن يُرفع الأرشيف مجددًا.',
  'skills.install.resultUnknown':
    'تعذر تأكيد نتيجة التثبيت. تحقّق مرة أخرى؛ ولا يعني هذا فشل التثبيت.',
  'skills.install.notCommitted': 'لم يُثبّت هذا الأرشيف.',
  'skills.install.recoveryRequired':
    'يلزم استرداد التثبيت. احتفظ بمسارات الاسترداد الموضحة أدناه.',
  'skills.install.checkResult': 'التحقق من النتيجة',
  'skills.install.stopChecking': 'إيقاف التحقق',
  'skills.install.stoppedChecking':
    'تم إيقاف التحقق. لا يلغي هذا التثبيت أو يتراجع عنه. تحقّق من نتيجته قبل الرفع مرة أخرى.',
  'skills.install.cancelRequest': 'إلغاء التثبيت',
  'skills.install.activationWarning': (v) =>
    `تم التثبيت، ولكن فشل التفعيل أثناء التشغيل: ${v?.['detail'] ?? ''}`,
  'skills.install.error.authentication': 'المصادقة مطلوبة لرفع المهارات.',
  'skills.install.error.folderRequired': 'أدخل مسار مجلد.',
  'skills.install.error.githubRequired': 'أدخل رابط GitHub SKILL.md.',
  'skills.install.error.invalidName':
    'أدخل اسمًا مثل my-skill باستخدام أحرف ASCII والأرقام والنقاط والشرطات السفلية أو الواصلات فقط.',
  'skills.install.error.manifestMissing':
    'يجب أن تحتوي الحزمة على ملف SKILL.md في جذرها.',
  'skills.install.error.invalidPackage':
    'صحّح الملف المُبلّغ عنه أو بنية الحزمة، ثم ارفع المهارة مرة أخرى.',
  'skills.install.error.frontmatter':
    'ضع --- الافتتاحية في السطر الأول من SKILL.md (أزل أي أسطر فارغة سابقة)، وأضف --- ختامية بعد حقول YAML.',
  'skills.install.error.invalidManifest':
    'افتح SKILL.md، وصحّح الحقل المُبلّغ عنه أعلاه، ثم ارفع المهارة مرة أخرى.',
  'skills.install.error.nameMismatch':
    'اجعل اسم المهارة المُدخل يطابق الاسم في SKILL.md، ثم ارفع المهارة مرة أخرى.',
  'skills.install.error.unsafePath':
    'استخدم دليل مهارة وملفات عادية بدلًا من الروابط الرمزية، وتحقق من مسار التثبيت المُبلّغ عنه.',
  'skills.install.error.packageTooLarge':
    'تتجاوز المهارة حد المثبّت البالغ 32 MiB لكل ملف أو 64 MiB إجمالًا.',
  'skills.install.error.tooManyFiles':
    'تحتوي حزمة المهارة على عدد كبير جدًا من الملفات (بحد أقصى 2000).',
  'skills.install.error.zipTooLarge':
    'يجب ألا يتجاوز ملف ZIP حجم 7,864,071 بايت.',
  'skills.install.error.invalidFolder': 'أدخل مجلد مهارة محليًا صالحًا.',
  'skills.install.error.githubFailed':
    'تعذر تنزيل المهارة من GitHub. تحقق من الرابط أو المصادقة وحاول مرة أخرى.',
  'skills.install.error.invalidScope':
    'اختر موقع التثبيت في مساحة العمل أو العام.',
  'skills.install.error.invalidSource':
    'لا تتعرف الخدمة الخلفية على مصدر الرفع هذا. أعد تشغيل الخدمة الخلفية المحدّثة وحاول مرة أخرى.',
  'skills.install.error.notFound': 'لم يتم العثور على المهارة المطلوبة.',
  'skills.install.error.nameRequired': 'أدخل اسم المهارة.',
  'skills.install.error.untrusted': 'ثِق في مساحة العمل هذه قبل رفع المهارات.',
  'skills.install.failed': 'فشل رفع المهارة.',
  'skills.install.folder': 'مجلد محلي',
  'skills.install.folderPath': 'مسار المجلد',
  'skills.install.githubUrl': 'رابط SKILL.md',
  'skills.install.name': 'اسم المهارة',
  'skills.install.scope': 'التثبيت في',
  'skills.install.scope.global': 'عام',
  'skills.install.scope.workspace': 'مساحة العمل',
  'skills.install.selectZip': 'اختر أرشيف ZIP.',
  'skills.install.title': 'رفع مهارة',
  'skills.install.succeeded': (v) =>
    `تم تثبيت المهارة "${v?.['name'] ?? ''}" بنجاح.`,
  'skills.install.zipSelected': (v) => `المحدد: ${v?.['name'] ?? ''}`,
  'skills.delete.action': 'حذف المهارة',
  'skills.delete.description': (v) =>
    `حذف "${v?.['name'] ?? ''}" من القرص؟ لا يمكن التراجع عن هذا الإجراء.`,
  'skills.delete.failed': 'فشل حذف المهارة.',
  'skills.delete.succeeded': (v) =>
    `تم حذف المهارة "${v?.['name'] ?? ''}" بنجاح.`,
  'skills.delete.title': 'حذف المهارة؟',
  'skills.empty': 'لا توجد مهارات متاحة.',
  'skills.count': (v) =>
    [
      arPlural(
        v?.['count'],
        '0 مهارات',
        'مهارة واحدة',
        'مهارتان',
        `${v?.['count']} مهارات`,
        `${v?.['count']} مهارة`,
        `${v?.['count']} مهارة`,
      ),
      ...(v?.['enabled'] ? [`${v['enabled']} مفعّلة`] : []),
      ...(v?.['disabled'] ? [`${v['disabled']} معطّلة`] : []),
    ].join('، '),
  'skills.details': 'تفاصيل المهارة',
  'skills.extension': 'امتداد',
  'skills.filter.all': 'الكل',
  'skills.filter.bundled': 'مدمجة',
  'skills.filter.extension': 'الامتدادات',
  'skills.filter.label': 'تصفية المهارات حسب المصدر',
  'skills.filter.project': 'إعدادات مساحة العمل',
  'skills.filter.status.all': 'الكل',
  'skills.filter.status.disabled': 'معطّلة',
  'skills.filter.status.enabled': 'مفعّلة',
  'skills.filter.status.label': 'تصفية المهارات حسب الحالة',
  'skills.filter.user': 'الإعدادات العامة',
  'skills.hint': 'تلميح',
  'skills.invocation': 'الاستدعاء',
  'skills.level': 'النطاق',
  'skills.level.bundled': 'مدمجة',
  'skills.level.extension': 'امتداد',
  'skills.level.project': 'المشروع',
  'skills.level.user': 'عام',
  'skills.loading': 'جارٍ تحميل المهارات...',
  'skills.manualReference': 'إشارة يدوية',
  'skills.manualReferenceHint':
    'لا يستطيع النموذج اكتشاف هذه المهارة تلقائيًا. أشر إليها يدويًا.',
  'skills.model': 'النموذج',
  'skills.modelAccess': 'وصول النموذج',
  'skills.modelAccess.disabled': 'لا يستدعيها النموذج',
  'skills.modelAccess.enabled': 'يستدعيها النموذج',
  'skills.modelInvocable': 'النموذج',
  'skills.noDescription': 'لا يوجد وصف',
  'skills.noMatches': 'لا توجد مهارات مطابقة.',
  'skills.notToggleable': 'لا يمكن تفعيل هذه المهارة أو تعطيلها.',
  'skills.run': 'الإشارة إلى المهارة',
  'skills.search': 'البحث في المهارات…',
  'skills.settingUpdated': 'تم تحديث إعداد مساحة العمل.',
  'skills.settingUpdatedAvailabilityUnchanged':
    'تم تحديث إعداد مساحة العمل. لم يتغير التوافر الفعلي للمهارة.',
  'skills.settingUnchanged':
    'تملك المهارة بالفعل إعداد مساحة العمل المطلوب؛ لم يتغير أي إعداد.',
  'skills.status': 'الحالة',
  'skills.status.disabled': 'معطّلة',
  'skills.status.enabled': 'مفعّلة',
  'skills.toggleFailed': 'فشل تحديث المهارة.',
  'skills.error.inactiveExtension':
    'تنتمي هذه المهارة إلى امتداد غير نشط. فعّل الامتداد أولًا.',
  'skills.toggleUnsupported':
    'لا تدعم الخدمة الخلفية المتصلة إجراءات تفعيل أو تعطيل المهارات.',
  'skills.title': 'المهارات',
  'plugins.backToChat': 'العودة إلى المحادثة',
  'plugins.extensions': 'الامتدادات',
  'plugins.agents': 'الوكلاء',
  'plugins.mcp': 'MCP',
  'plugins.sections': 'أقسام الإضافات',
  'plugins.skills': 'المهارات',
  'plugins.title': 'الإضافات',
  'plugins.tools': 'الأدوات',
  'contextUsage.refresh': 'تحديث',
  'contextUsage.compress': 'ضغط السياق',
  'contextUsage.compressed': 'اكتمل الضغط. تم تحديث استخدام السياق.',
  'contextUsage.compressedUnknown': 'اكتمل الضغط. تم تحديث استخدام السياق.',
  'managed.compression.unconfirmed':
    'الضغط غير مؤكد. تحقق من حالته قبل المتابعة.',
  'managed.compression.recoveryBlocked': 'الضغط بانتظار الاسترداد.',
  'managed.compression.confirm': 'التحقق من حالة الضغط',
  'managed.compression.storage': 'تعذر حفظ طلب الضغط. لم يبدأ الضغط.',
  'managed.compression.storageUpdate':
    'تعذر حفظ أحدث حالة للضغط. تحقق منها مجددًا بعد التحديث.',
  'managed.compression.conflict':
    'تغيّر السياق. راجع أحدث حالة له وحاول مرة أخرى.',
  'managed.compression.busy': 'الجلسة مشغولة. انتظر حتى تصبح خاملة قبل الضغط.',
  'contextUsage.compressCancelled':
    'تم طلب الإلغاء. حدّث للتحقق من الاستخدام الحالي.',
  'contextUsage.compressInterrupted':
    'تغيّر الاتصال أثناء الضغط. حدّث للتحقق من الاستخدام الحالي.',
  'contextUsage.compressFailed': 'فشل الضغط. يمكنك المحاولة مرة أخرى.',
  'contextUsage.previewTruncated': 'هذا الملف كبير؛ تعرض المعاينة بدايته فقط.',
  'contextUsage.compressRefreshFailed':
    'اكتمل الضغط، ولكن تعذر تحديث الاستخدام. استخدم تحديث لإعادة المحاولة.',
  'contextUsage.compressUnavailable':
    'يتطلب جلسة متصلة وخاملة مع إذن لضغط السياق.',
  'contextUsage.retry': 'إعادة المحاولة',
  'contextUsage.loadError': 'فشل تحميل استخدام السياق.',
  'contextUsage.previousReading': 'تعذر التحديث. تُعرض قراءة سابقة.',
  'contextUsage.unavailable': 'استخدام السياق غير متاح لهذه الجلسة.',
  'contextUsage.unknown': 'لم يُرصَد استخدام السياق لهذه الجلسة بعد.',
  'trajectory.title': 'المسار التنفيذي',
  'trajectory.description': 'عرض الزمن والرموز',
  'trajectory.empty': 'لا توجد سجلات في هذه الجلسة بعد.',
  'trajectory.noTiming': 'لا توجد مدد طلبات أو أدوات مسجّلة لهذه السجلات.',
  'trajectory.loadingPages': (v) =>
    `جارٍ تحميل السجلات… (${arPlural(v?.['pages'], '0 صفحات', 'صفحة واحدة', 'صفحتان', `${v?.['pages']} صفحات`, `${v?.['pages']} صفحة`, `${v?.['pages']} صفحة`)} حتى الآن)`,
  'trajectory.olderFailed': (v) =>
    `تعذرت قراءة السجلات الأقدم: ${v?.['message'] ?? ''}`,
  'trajectory.olderPartial':
    'تعذرت قراءة السجلات الأقدم إلا جزئيًا، لذا تم استبعادها.',
  'trajectory.loadFailed': (v) => `تعذرت قراءة النص: ${v?.['message'] ?? ''}`,
  'trajectory.partial': 'تعذرت قراءة جزء من هذا النص، لذا بعض السجلات مفقودة.',
  'trajectory.turn': (v) => `الدور ${v?.['index'] ?? 0}`,
  'trajectory.turnPartial': (v) => `الدور ${v?.['index'] ?? 0} (متابعة)`,
  'trajectory.turnSummary': (v) =>
    `${arPlural(v?.['requests'], '0 طلبات', 'طلب واحد', 'طلبان', `${v?.['requests']} طلبات`, `${v?.['requests']} طلبًا`, `${v?.['requests']} طلب`)} · ${arPlural(v?.['tools'], '0 أدوات', 'أداة واحدة', 'أداتان', `${v?.['tools']} أدوات`, `${v?.['tools']} أداة`, `${v?.['tools']} أداة`)} · إجمالي النموذج الرئيسي ${v?.['duration'] ?? ''}`,
  'trajectory.turnSummaryNoRequests': (v) =>
    `— · ${arPlural(v?.['tools'], '0 أدوات', 'أداة واحدة', 'أداتان', `${v?.['tools']} أدوات`, `${v?.['tools']} أداة`, `${v?.['tools']} أداة`)} · إجمالي النموذج الرئيسي ${v?.['duration'] ?? ''}`,
  'trajectory.request': 'طلب النموذج',
  'trajectory.requestFailed': 'فشل الطلب',
  'trajectory.toolFailed': 'فشلت الأداة',
  'trajectory.ttft': (v) => `أول رمز ${v?.['duration'] ?? ''}`,
  'trajectory.subagentRollup': (v) =>
    `الوكيل الفرعي ${arPlural(v?.['requests'], '0 طلبات', 'طلب واحد', 'طلبان', `${v?.['requests']} طلبات`, `${v?.['requests']} طلبًا`, `${v?.['requests']} طلب`)} · ${arPlural(v?.['tools'], '0 أدوات', 'أداة واحدة', 'أداتان', `${v?.['tools']} أدوات`, `${v?.['tools']} أداة`, `${v?.['tools']} أداة`)} · ${v?.['duration'] ?? ''}`,
  'trajectory.badge.user': 'أنت',
  'trajectory.badge.message': 'قول',
  'trajectory.badge.thought': 'تفكير',
  'trajectory.badge.tool': 'أداة',
  'trajectory.badge.subagent': 'فرعي',
  'trajectory.badge.shell': 'طرفية',
  'trajectory.badge.permission': 'سؤال',
  'trajectory.badge.status': 'ملاحظة',
  'trajectory.badge.cancelled': 'توقف',
  'trajectory.badge.other': 'أخرى',
  'trajectory.cancelled': 'تم إلغاء الدور',
  'trajectory.overview.label': (v) =>
    `الخط الزمني لـ ${arPlural(v?.['spans'], '0 سجلات مؤقتة', 'سجل مؤقت واحد', 'سجلين مؤقتين', `${v?.['spans']} سجلات مؤقتة`, `${v?.['spans']} سجلًا مؤقتًا`, `${v?.['spans']} سجل مؤقت`)}، ${v?.['busy'] ?? ''} من النشاط`,
  'trajectory.overview.busy': (v) => `${v?.['duration'] ?? ''} نشط`,
  'trajectory.range.status': (v) =>
    `السجلات المرئية ${v?.['shown'] ?? 0} / سجلات النافذة ${v?.['total'] ?? 0} (بما في ذلك السياق)`,
  'trajectory.collapsed': (v) => `تم طي ${v?.['count'] ?? 0} سجلات`,
  'trajectory.expand': (v) => `توسيع ${v?.['name'] ?? ''}`,
  'trajectory.collapse': (v) => `طي ${v?.['name'] ?? ''}`,
  'trajectory.parentUnresolved': 'تعذر تحديد موقع الاستدعاء الأب',
  'trajectory.contextRow': 'السياق',
  'trajectory.inspector.hiddenByCollapse':
    'المجموعة التي تحتوي هذا السجل مطوية.',
  'trajectory.reveal': 'توسيع وتحديد الموقع',
  'trajectory.range.clear': 'مسح التحديد الزمني',
  'trajectory.range.empty': 'لم يعمل أي طلب أو أداة في الوقت المحدد.',
  'trajectory.mode.clock': 'الوقت الحقيقي، شامل الخمول',
  'trajectory.clock.window': (v) =>
    `${v?.['elapsed'] ?? ''} منقضٍ، ${v?.['active'] ?? ''} نشط`,
  'trajectory.clock.label': (v) =>
    `الخط الزمني لـ ${v?.['spans'] ?? 0} سجلًا مؤقتًا خلال ${v?.['elapsed'] ?? ''}، ${v?.['active'] ?? ''} من النشاط`,
  'trajectory.clock.status': 'يعرض الوقت الحقيقي شامل الخمول',
  'trajectory.active.status': 'يعرض وقت النشاط فقط',
  'trajectory.zoom.in': 'تكبير',
  'trajectory.zoom.out': 'تصغير',
  'trajectory.zoom.reset': 'عرض التشغيل بأكمله',
  'trajectory.zoom.window': (v) => `${v?.['to'] ?? ''} من ${v?.['busy'] ?? ''}`,
  'trajectory.zoom.aria': (v) =>
    `، مكبّر إلى ${v?.['from'] ?? ''}–${v?.['to'] ?? ''}`,
  'trajectory.zoom.status': (v) =>
    `عرض ${v?.['from'] ?? ''}–${v?.['to'] ?? ''} من ${v?.['busy'] ?? ''}`,
  'trajectory.range.aria': (v) =>
    `، المحدد من ${v?.['from'] ?? ''} إلى ${v?.['to'] ?? ''}`,
  'trajectory.metric.elapsed.help':
    'النطاق المنقضي: من أقدم بداية مسجلة إلى أحدث نهاية، شاملًا الفجوات؛ للسجلات المرسومة فقط.',
  'trajectory.metric.active.help':
    'التغطية النشطة: الزمن الذي يكون فيه طلب مسجّل واحد أو أداة واحدة على الأقل قيد التشغيل. الزمن المتوازي يُحتسب مرة واحدة.',
  'trajectory.metric.main.help':
    'إجمالي النموذج الرئيسي: مجموع مدد طلبات نموذج الجلسة الرئيسية، باستثناء طلبات وأدوات الوكلاء الفرعيين. قد تُحتسب المحاولات الفاشلة.',
  'trajectory.metric.missing.help':
    'تبقى الطلبات والأدوات غير المرسومة في القائمة. تعني الشرطة الطويلة غير مسجّل؛ بينما الصفر يعني صفرًا مقاسًا.',
  'trajectory.unplotted': (v) =>
    `غير مرسومة: ${v?.['starts'] ?? 0} بلا بداية · ${v?.['timing'] ?? 0} بلا مدة`,
  'trajectory.noStart':
    'لا تملك المدد المسجلة وقت بدء، لذا لا يمكن رسم أي أشرطة.',
  'trajectory.refreshStale': 'فشل التحديث؛ تُعرض آخر قراءة ناجحة',
  'trajectory.historyGap':
    'ربما تغيّر السجل أثناء الانقطاع. حدّث أحدث نافذة للتحديث.',
  'trajectory.lifecycleIncomplete':
    'قد تكون تفاصيل دورة الحياة غير مكتملة أو خارج الحد المحتفظ به.',
  'trajectory.inspector.title': 'تفاصيل السجل',
  'trajectory.inspector.close': 'إغلاق التفاصيل',
  'trajectory.inspector.selectRecord': 'اختر سجلًا لفحصه.',
  'trajectory.inspector.stale': 'تغيّرت نافذة السجلات. اختر سجلًا مرة أخرى.',
  'trajectory.inspector.hiddenByRange': 'هذا السجل خارج الوقت المحدد.',
  'trajectory.inspector.model': 'النموذج',
  'trajectory.inspector.status': 'الحالة',
  'trajectory.inspector.permissionTitle': 'العنوان',
  'trajectory.inspector.permissionPending': 'معلق',
  'trajectory.inspector.executionId': 'معرّف التنفيذ',
  'trajectory.inspector.responseId': 'معرّف الرد',
  'trajectory.inspector.promptId': 'معرّف الموجه',
  'trajectory.inspector.subagent': 'الوكيل الفرعي',
  'trajectory.inspector.parentCall': 'معرّف الاستدعاء الأب',
  'trajectory.inspector.duration': 'المدة',
  'trajectory.inspector.start': 'البداية المسجلة',
  'trajectory.inspector.end': 'النهاية المحسوبة',
  'trajectory.inspector.ttft': 'أول رمز',
  'trajectory.inspector.invalidTtft': 'توقيت أول رمز المسجل غير متسق',
  'trajectory.inspector.tool': 'الأداة',
  'trajectory.inspector.callId': 'معرّف الاستدعاء',
  'trajectory.inspector.kind': 'النوع',
  'trajectory.inspector.images': 'أنواع الصور',
  'trajectory.inspector.files': 'الملفات',
  'trajectory.inspector.resourceLinks': 'روابط الموارد',
  'trajectory.inspector.command': 'الأمر',
  'trajectory.inspector.reason': 'السبب',
  'trajectory.inspector.formatFailed': 'تعذر تنسيق الحقل المسجّل',
  'trajectory.inspector.copied': 'تم النسخ',
  'trajectory.inspector.copyFailed': 'تعذر نسخ المحتوى',
  'trajectory.mode.group': 'مقياس الزمن',
  'trajectory.mode.active': 'زمن النشاط، مع إزالة الخمول',
  'trajectory.mode.active.short': 'زمن النشاط',
  'trajectory.mode.clock.short': 'الوقت الحقيقي',
  'trajectory.legend.ttft': 'الرئيسي: انتظار أول رمز',
  'trajectory.legend.after': 'بعد أول رمز',
  'trajectory.legend.error': 'فشل',
  'trajectory.overview.lane.requests': 'طلبات النموذج',
  'trajectory.overview.lane.tools': 'استدعاءات الأدوات',
  'trajectory.overview.lane.subagents': 'طلبات الوكلاء الفرعيين',
  'status.contextUsed': (v) => `${v?.['pct'] ?? '0.0'}% من السياق مستخدم`,
  'status.disconnected': 'غير متصل',
  'stream.cancel': 'esc للإلغاء',
  'stream.cancelArmed': 'اضغط Esc مرة أخرى للإيقاف',
  'stream.retryNow': 'أعد المحاولة الآن',
  'stream.retryStatus': (v) =>
    `إعادة المحاولة ${v?.['attempt'] ?? 0}/${v?.['maxRetries'] ?? 0} · ${v?.['remaining'] ?? '0s'}`,
  'stream.retryStatusTitle': (v) =>
    `إعادة المحاولة ${v?.['attempt'] ?? 0} من ${v?.['maxRetries'] ?? 0} خلال ${v?.['remaining'] ?? '0s'}`,
  'stream.tokens': (v) => `${v?.['count'] ?? 0} رمز`,
  'theme.current': (v) => `الحالي: ${v?.['theme'] ?? ''}`,
  'theme.auto': 'تلقائي',
  'theme.dark': 'داكن',
  'theme.dark.desc': 'مظهر داكن بأسلوب الطرفية.',
  'theme.light': 'فاتح',
  'theme.light.desc': 'مظهر فاتح بأسلوب الطرفية.',
  'theme.title': 'المظهر',
  'todo.completedAbove': (v) => `✓ اكتمل ${v?.['count'] ?? 0}`,
  'todo.more': (v) => `... ${v?.['count'] ?? 0} إضافية`,
  'todo.moreAbove': (v) => `... ${v?.['count'] ?? 0} أقدم`,
  'todo.showLess': 'إظهار أقل',
  'todo.stepProgress': (v) =>
    `الخطوة ${v?.['current'] ?? 0} / ${v?.['total'] ?? 0}`,
  'todo.stepFraction': (v) => `${v?.['current'] ?? 0} / ${v?.['total'] ?? 0}`,
  'todo.title': 'المهام الحالية',
  'planExecution.dialogTitle': 'الخطة والمهام',
  'planExecution.view': 'عرض تنفيذ الخطة',
  'workflow.chatTitle': 'الدردشة',
  'workflow.title': 'سير العمل',
  'workflow.inspector.summary': 'تقدم سير العمل',
  'workflow.inspector.selectedStep': 'الخطوة المحددة',
  'workflow.inspector.allSteps': 'الخطوات',
  'workflow.inspector.recentActivity': 'نشاط الوكيل الأخير',
  'workflow.inspector.expandGraph': 'توسيع مخطط الاعتماديات',
  'workflow.inspector.graphCanvas': 'مخطط الاعتماديات',
  'workflow.inspector.canvasHint':
    'اختر عقدة في المخطط لفحص اعتمادياتها وعمليات تشغيل الوكيل هنا.',
  'workflow.inspector.activeAgents': (v) =>
    arPlural(
      v?.['count'],
      '0 وكلاء نشطين',
      'وكيل نشط واحد',
      'وكيلان نشطان',
      `${v?.['count']} وكلاء نشطون`,
      `${v?.['count']} وكيلًا نشطًا`,
      `${v?.['count']} وكيل نشط`,
    ),
  'workflow.inspector.attentionCount': (v) =>
    `${v?.['count'] ?? 0} تحتاج إلى انتباه`,
  'workflow.planReview.title': 'الخطة والمراجعة',
  'workflow.planReview.question': 'تأكيد الخطة وبدء التعاون؟',
  'workflow.planReview.confirm': 'تأكيد وبدء',
  'workflow.planReview.continuePlanning': 'متابعة التخطيط',
  'workflow.empty.title': 'لا تملك هذه الجلسة سير عمل مهيكلًا بعد',
  'workflow.empty.copy':
    'عُد إلى الدردشة، وادخل الخطة والمراجعة، واطلب قائمة مهام بمعرّفات ثابتة واعتماديات.',
  'workflow.empty.action': 'العودة إلى الدردشة وإنشاء خطة',
  'workflow.tabs.attention': 'يحتاج إلى انتباه',
  'workflow.connection.connected': 'الخدمة الخلفية متصلة',
  'workflow.connection.reconnecting': 'إعادة اتصال الخدمة الخلفية',
  'workflow.session.defaultTitle': 'سير عمل الجلسة الحالية',
  'workflow.session.workspace': 'مساحة العمل',
  'workflow.dependencies.upstream': 'يعتمد على',
  'workflow.dependencies.none': 'لا شيء',
  'workflow.dependencies.unblocks': 'يفتح الطريق لـ',
  'workflow.dependencies.noDownstream': 'لا توجد خطوات لاحقة',
  'workflow.activity.empty': 'لا ترتبط أي عمليات تشغيل وكيل بمهمة بعد.',
  'workflow.activity.showAll': (v) =>
    `إظهار كل عمليات التشغيل (${v?.['count'] ?? 0})`,
  'workflow.deliverables.title': 'مخرجات الجلسة',
  'workflow.deliverables.none': 'لم تُنشر أي مخرجات بعد',
  'workflow.status.running': 'قيد التشغيل',
  'workflow.status.paused': 'متوقف مؤقتًا',
  'workflow.status.completed': 'مكتمل',
  'workflow.status.failed': 'فشل',
  'workflow.status.cancelled': 'ملغى',
  'status.mode': 'وضع الموافقة',
  'chat.scrollToBottom': 'التمرير إلى الأسفل',
  'chatHeader.toggleEnvironment': 'تبديل معلومات البيئة',
  'chatHeader.backToParentSession': (v) =>
    `العودة إلى الجلسة الأصلية: ${v?.['name'] ?? ''}`,
  'chatHeader.toggleRightPanel': 'تبديل اللوحة الجانبية',
  'environment.title': 'البيئة',
  'environment.changes': 'التغييرات',
  'environment.changeCount': (v) => `${v?.['count'] ?? 0} متغيّر`,
  'environment.clean': 'نظيفة',
  'environment.workspace': 'مساحة العمل',
  'environment.branch': 'الفرع',
  'environment.history': 'سجل الإيداعات',
  'environment.agents': 'الوكلاء الفرعيون',
  'environment.unnamedAgent': (v) => `وكيل (${v?.['index'] ?? 0})`,
  'environment.subSessions': 'الجلسات الفرعية',
  'workflow.open': 'فتح سير عمل الوكيل',
  'workflow.mainAgent': 'الوكيل الرئيسي',
  'workflow.empty': 'لا يوجد وكلاء فرعيون في سير العمل هذا',
  'workflow.loadFailed': 'فشل تحميل سير عمل الوكيل',
  'environment.unavailable': 'غير متاح',
  'sources.title': 'المصادر',
  'sources.add': 'إضافة مصدر',
  'sources.empty': 'أضف ملفات أو روابط للمرجعية.',
  'sources.explanation': 'إضافة مرجع لا ترسل محتواه إلى المساعد.',
  'sources.remove': 'إزالة المصدر',
  'sources.viewAll': 'عرض الكل',
  'sources.type': 'نوع المرجع',
  'sources.workspaceFile': 'ملف مساحة العمل',
  'sources.link': 'رابط',
  'sources.location': 'المسار أو الرابط',
  'sources.name': 'العنوان (اختياري)',
  'sources.description': 'الوصف (اختياري)',
  'sources.registrationFailed': 'أُرسلت الرسالة؛ تعذر حفظ بعض تفاصيل المصادر',
  'sources.attachmentsLoadFailed': (v) =>
    `فشل تحميل الملفات المرفوعة: ${v?.['error'] ?? 'خطأ غير معروف'}`,
  'sources.openOriginal': 'فتح الأصل',
  'sources.openSession': 'فتح الجلسة',
  'sources.displayOnly': 'للعرض فقط',
  'sources.details': 'تفاصيل المصدر',
  'sources.unavailable': 'لم يعد هذا المرجع متاحًا في مساحة العمل هذه.',
  'environment.attachments': 'المرفقات',
  'environment.artifacts': 'المخرجات',
  'environment.artifactsEmpty': 'ستظهر المخرجات المولّدة في هذه الجلسة هنا.',
  'rightPanel.attachmentLoadFailed': (v) =>
    `فشل تحميل المرفق: ${v?.['error'] ?? 'خطأ غير معروف'}`,
  'rightPanel.savedContentUnavailable': 'محتوى اللوحة المحفوظ غير متاح',
  'rightPanel.restoreFailed': (v) =>
    `فشلت استعادة اللوحة: ${v?.['error'] ?? 'خطأ غير معروف'}`,
  'userMessage.editBusy': 'انتظر انتهاء الدور الحالي قبل التعديل.',
  'userMessage.editStale': 'تغيّرت الرسالة. أعد فتح المحرر وحاول مرة أخرى.',
  'userMessage.editAttachmentUnavailable':
    'أحد المرفقات غير متاح. لم تُرجع الرسالة.',
  'userMessage.editSyncFailed':
    'تعذر تأكيد الإرجاع. تم الاحتفاظ بتعديلك أثناء انتظار المزامنة.',
  'userMessage.editFailed': (v) =>
    `تعذرت إعادة إرسال الرسالة المعدّلة: ${v?.['reason'] ?? ''}`,
  'turn.executionSteps': (v) =>
    arPlural(
      v?.['count'],
      '0 خطوات',
      'خطوة واحدة',
      'خطوتان',
      `${v?.['count']} خطوات`,
      `${v?.['count']} خطوة`,
      `${v?.['count']} خطوة`,
    ),
  'tasks.waitingForInput': 'بانتظار إجابتك',
  'tasks.pill.agent': (v) => `${v?.['count'] ?? 0} وكيل محلي`,
  'tasks.pill.agents': (v) => `${v?.['count'] ?? 0} وكلاء محليين`,
  'tasks.pill.monitor': (v) => `${v?.['count'] ?? 0} مراقب`,
  'tasks.pill.monitors': (v) => `${v?.['count'] ?? 0} مراقبين`,
  'tasks.pill.shell': (v) => `${v?.['count'] ?? 0} طرفية`,
  'tasks.pill.shells': (v) => `${v?.['count'] ?? 0} طرفيات`,
  'tasks.pill.workflow': (v) => `${v?.['count'] ?? 0} سير عمل`,
  'tasks.pill.workflows': (v) => `${v?.['count'] ?? 0} تدفقات عمل`,
  'tasks.detail.startedAt': 'بدأ في',
  'tasks.detail.endedAt': 'انتهى في',
  'tasks.detail.totalDuration': 'المدة الإجمالية',
  'tasks.detail.residentMemory': 'الذاكرة المقيمة',
  'tasks.detail.output': 'المخرجات',
  'tasks.detail.outputSize': (v) => `: ${v?.['size'] ?? ''}`,
  'tasks.detail.outputEmpty': 'لا توجد مخرجات بعد',
  'tasks.detail.outputNone': 'لا توجد مخرجات',
  'tasks.detail.runtimeUnavailable': 'لم تعد تفاصيل المهمة متاحة',
  'tasks.detail.outputPartial': 'المخرجات متاحة، ولكن تعذرت قراءة تفاصيل الملف',
  'tasks.detail.outputRefreshFailed': 'تعذر تحديث المخرجات. ',
  'tasks.detail.outputTruncated': 'عرض النهاية فقط',
  'tasks.detail.outputUnavailable': 'المخرجات غير متاحة',
  'tasks.detail.lastWrite': 'آخر كتابة',
  'tasks.detail.eventCount': 'الأحداث',
  'tasks.detail.pid': 'PID',
  'tasks.detail.lastEvent': 'آخر حدث',
  'tasks.detail.droppedCount': 'المُسقَطة',
  'tasks.detail.exitCode': 'رمز الخروج',
  'tips.items':
    'اكتب / لعرض جميع الأوامر المتاحة.|استخدم @ للإشارة إلى مسارات الملفات.|اضغط Esc لإلغاء طلب قيد التنفيذ.|استخدم Shift+Enter لإدراج سطر جديد.|اضغط ↑↓ لتصفح سجل الرسائل.',
  'tools.available': 'الأدوات المتاحة:',
  'tools.none': 'لا توجد أدوات متاحة.',
  'tools.empty': 'لا توجد أدوات مدمجة متاحة. افتح جلسة أولًا.',
  'tools.footer': (v) =>
    v?.['name']
      ? `${v?.['details'] ? 'Enter/Space للتفاصيل · ' : ''}t لتبديل ${v['name']} · r للتحديث · Esc للإغلاق`
      : 'r للتحديث · Esc للإغلاق',
  'tools.details.hide': 'إخفاء التفاصيل',
  'tools.details.show': 'إظهار التفاصيل',
  'tools.description': 'الوصف',
  'tools.details': 'تفاصيل الأداة',
  'tools.loading': 'جارٍ تحميل الأدوات...',
  'tools.name': 'اسم الأداة',
  'tools.noDescription': 'لا يوجد وصف',
  'tools.noMatches': 'لا توجد أدوات مطابقة.',
  'tools.search': 'البحث في الأدوات…',
  'tools.status': 'الحالة',
  'tools.status.disabled': 'معطّلة',
  'tools.status.enabled': 'مفعّلة',
  'tools.summary': (v) => `${v?.['enabled'] ?? 0}/${v?.['total'] ?? 0} مفعّل`,
  'tools.title': 'الأدوات',
  'tools.update.disable': 'تعطيل',
  'tools.update.enable': 'تفعيل',
  'tools.updating': 'جارٍ التحديث...',
  'tool.collapse': '▲ طي',
  'toolGroup.moreKinds': (v) => ` +${v?.['count'] ?? 0}`,
  'sessionsOverview.current': 'الحالية',
  'sessionsOverview.empty': 'أرسل رسالة لبدء جلسة وتابع حالتها هنا.',
  'changeOverview.emptyUncommitted':
    'بعد تعديل ملف في مساحة العمل، حدّث القائمة لرؤية التغييرات غير الملتزم بها.',
  'changes.scopeTurn': 'الدور',
  'changes.unifiedDescription':
    'عرض فروق الدور والتغييرات غير المثبّتة وطلبات السحب.',
  'sessionsOverview.loadFailed': 'فشل تحميل الجلسات',
  'sessionsOverview.loading': 'جارٍ تحميل الجلسات…',
  'sessionsOverview.noData': 'لا توجد جلسات مطابقة',
  'sessionsOverview.openInSplit': 'فتح في العرض المقسم',
  'sessionsOverview.openInSplitHint':
    'عرض الجلسات المحددة جنبًا إلى جنب في هذه النافذة',
  'sessionsOverview.splitLimit': (v) =>
    `حدّد ${v?.['max'] ?? 6} جلسات كحد أقصى لفتحها معًا`,
  'sessionsOverview.openInTab': 'فتح في علامة تبويب جديدة',
  'sessionsOverview.openInTabHint':
    'فتح الجلسات المحددة كعرض مقسم في علامة تبويب متصفح جديدة',
  'sessionsOverview.popupBlocked':
    'تم حظر النافذة المنبثقة. اسمح بالنوافذ المنبثقة لهذا الموقع لفتح الجلسات في علامات تبويب جديدة.',
  'sessionsOverview.refresh': 'تحديث',
  'sessionsOverview.selectAll': 'تحديد الكل',
  'sessionsOverview.titleColumn': 'العنوان',
  'sessionsOverview.actions': 'الإجراءات',
  'sessionsOverview.time': 'الوقت',
  'sessionsOverview.selectedRows': (v) =>
    `تم تحديد ${v?.['count'] ?? 0} من أصل ${v?.['total'] ?? 0} صفوف.`,
  'sessionsOverview.previousPage': 'السابق',
  'sessionsOverview.nextPage': 'التالي',
  'sessionsOverview.pageInfo': (v) =>
    `الصفحة ${v?.['page'] ?? 0} من ${v?.['total'] ?? 0}`,
  'sessionsOverview.rowsPerPage': 'صفوف في كل صفحة',
  'sessionsOverview.workspaceFilter': 'تصفية حسب مساحة العمل',
  'sessionsOverview.allWorkspaces': 'الكل',
  'sessionsOverview.searchPlaceholder':
    'ابحث بالعنوان أو الفرع أو PR أو المعرّف…',
  'sessionsOverview.workspaceAll': 'جميع مساحات العمل',
  'sessionsOverview.workspacesSelected': (v) =>
    `${v?.['count'] ?? 0}/${v?.['total'] ?? 0} مساحات عمل`,
  'sessionsOverview.statusColumn': 'الحالة',
  'sessionsOverview.statusFilter': 'تصفية حسب حالة الجلسة',
  'sessionsOverview.filter.all': 'الكل',
  'sessionsOverview.filter.attention': 'تحتاج إلى انتباه',
  'sessionsOverview.filter.running': 'قيد التشغيل',
  'sessionsOverview.filter.idle': 'خاملة',
  'sessionsOverview.status.idle': 'خاملة',
  'sessionsOverview.details': (v) => `تفاصيل ${v?.['name'] ?? ''}`,
  'sessionsOverview.sessionCount': (v) =>
    arPlural(
      v?.['total'],
      '0 جلسات',
      'جلسة واحدة',
      'جلستان',
      `${v?.['total']} جلسات`,
      `${v?.['total']} جلسة`,
      `${v?.['total']} جلسة`,
    ),
  'sessionsOverview.confirmArchiveTitle': 'أرشفة الجلسة؟',
  'sessionsOverview.confirmArchive': (v) =>
    `ستُنقل "${v?.['name'] ?? ''}" إلى الجلسات المؤرشفة.`,
  'sessionsOverview.confirmArchiveBulkTitle': (v) =>
    `أرشفة ${arPlural(v?.['count'], '0 جلسات', 'جلسة واحدة', 'جلستين', `${v?.['count']} جلسات`, `${v?.['count']} جلسة`, `${v?.['count']} جلسة`)}؟`,
  'sessionsOverview.confirmArchiveBulk': (v) =>
    `ستُنقل ${arPlural(v?.['count'], '0 جلسات محددة', 'جلسة واحدة محددة', 'جلستان محددتان', `${v?.['count']} جلسات محددة`, `${v?.['count']} جلسة محددة`, `${v?.['count']} جلسة محددة`)} إلى الجلسات المؤرشفة.`,
  'sessionsOverview.confirmDeleteTitle': 'حذف الجلسة؟',
  'sessionsOverview.confirmDelete': (v) =>
    `ستُحذف "${v?.['name'] ?? ''}" وسجل محادثتها نهائيًا. لا يمكن التراجع عن هذا الإجراء.`,
  'sessionsOverview.deleteFailed': 'فشل حذف الجلسة',
  'sessionsOverview.archiveFailed': 'فشلت أرشفة الجلسة',
  'sessionsOverview.actionUnavailable':
    'هذا الإجراء غير متاح للجلسة أو مساحة العمل المحددة',
  'sessionsOverview.bulkArchive': 'أرشفة',
  'sessionsOverview.bulkArchiveHint': (v) =>
    `أرشفة ${v?.['count'] ?? 0} جلسات محددة`,
  'sessionsOverview.bulkDelete': 'حذف',
  'sessionsOverview.bulkDeleteHint': (v) =>
    `حذف ${v?.['count'] ?? 0} جلسات محددة`,
  'sessionsOverview.confirmDeleteBulkTitle': (v) =>
    `حذف ${arPlural(v?.['count'], '0 جلسات', 'جلسة واحدة', 'جلستين', `${v?.['count']} جلسات`, `${v?.['count']} جلسة`, `${v?.['count']} جلسة`)}؟`,
  'sessionsOverview.confirmDeleteBulk': (v) =>
    `ستُحذف ${arPlural(v?.['count'], '0 جلسات محددة', 'جلسة واحدة محددة', 'جلستان محددتان', `${v?.['count']} جلسات محددة`, `${v?.['count']} جلسة محددة`, `${v?.['count']} جلسة محددة`)} وسجل محادثاتها نهائيًا. لا يمكن التراجع عن هذا الإجراء.`,
  'sessionsOverview.selectSession': (v) => `تحديد ${v?.['name'] ?? ''}`,
  'sessionsOverview.status.askUserQuestion': 'يلزم إدخال من المستخدم',
  'sessionsOverview.status.needsApproval': 'تحتاج إلى موافقة',
  'sessionsOverview.status.running': 'قيد التشغيل',
  'sessionsOverview.title': 'نظرة عامة على الجلسات',
  'workspacesOverview.title': 'مساحات العمل',
  'workspacesOverview.count': (v) =>
    arPlural(
      v?.['count'],
      '0 مساحات عمل',
      'مساحة عمل واحدة',
      'مساحتا عمل',
      `${v?.['count']} مساحات عمل`,
      `${v?.['count']} مساحة عمل`,
      `${v?.['count']} مساحة عمل`,
    ),
  'workspacesOverview.column.name': 'الاسم',
  'workspacesOverview.column.path': 'المسار',
  'workspacesOverview.column.sessions': 'الجلسات',
  'workspacesOverview.column.mcp': 'MCP',
  'workspacesOverview.column.git': 'الفرع',
  'workspacesOverview.column.lastActivity': 'آخر نشاط',
  'workspacesOverview.column.actions': 'الإجراءات',
  'workspacesOverview.primaryBadge': 'أساسية',
  'workspacesOverview.running': (v) => `${v?.['count'] ?? 0} قيد التشغيل`,
  'workspacesOverview.attention': (v) =>
    `${v?.['count'] ?? 0} تحتاج إلى انتباه`,
  'workspacesOverview.truncated':
    'توجد جلسات أكثر من صفحة واحدة؛ الأعداد تمثل الحد الأدنى.',
  'workspacesOverview.dirty': (v) => `${v?.['count'] ?? 0} متغيّر`,
  'workspacesOverview.mcpFailed': (v) => `${v?.['count'] ?? 0} فشل`,
  'workspacesOverview.newTask': 'جلسة جديدة',
  'workspacesOverview.trust': 'توثيق',
  'workspacesOverview.trusting': 'جارٍ التوثيق…',
  'workspacesOverview.trustFailed': 'تعذر توثيق مساحة العمل',
  'workspacesOverview.remove': 'إزالة مساحة العمل',
  'workspacesOverview.back': 'رجوع',
  'splitView.title': 'العرض المقسم',
  'splitView.count': (v) =>
    arPlural(
      v?.['count'],
      '0 أجزاء',
      'جزء واحد',
      'جزءان',
      `${v?.['count']} أجزاء`,
      `${v?.['count']} جزءًا`,
      `${v?.['count']} جزء`,
    ),
  'splitView.addPane': 'إضافة جلسة',
  'splitView.closePane': 'إغلاق الجزء',
  'splitView.maximizePane': 'تكبير الجزء',
  'splitView.restorePane': 'استعادة الجزء',
  'splitView.morePaneActions': 'المزيد من إجراءات الجزء',
  'splitView.defaultActionLabel': 'إجراء',
  'splitView.paneError': 'واجه جزء الجلسة هذا خطأً',
  'splitView.paneConnectionError': 'انقطع الاتصال',
  'splitView.outerApprovalPending': 'جلستك الرئيسية بانتظار الموافقة.',
  'splitView.goToApproval': 'الانتقال إليها',
  'splitView.pendingCount': (v) => `${v?.['count'] ?? 0} بانتظار الإدخال`,
  'splitView.nextPending': 'الانتقال إلى الجلسة التالية بانتظار الإدخال',
  'splitView.noOtherSessions': 'لا توجد جلسات أخرى',
  'splitView.empty': 'لا توجد جلسات في العرض المقسم. أضف جلسة للبدء.',
  'splitView.composerPlaceholder': 'أرسل رسالة لهذه الجلسة…',
  'splitView.openInChat': 'فتح في المحادثة',
  'splitView.paneReconnect': 'إعادة الاتصال',
  'splitView.paneReconnecting': 'جارٍ إعادة الاتصال…',
  'splitView.paneStatusRunning': 'قيد التشغيل',
  'splitView.paneStatusApproval': 'بانتظار الإدخال',
  'splitView.paneStatusError': 'خطأ في الاتصال',
  'splitView.paneTabs': 'أجزاء العرض المقسم',
  'splitView.pickerSearchPlaceholder': 'البحث في الجلسات…',
  'splitView.pickerSearchLabel': 'تصفية الجلسات للإضافة',
  'splitView.pickerNoMatches': 'لا توجد جلسات مطابقة',
  'channels.title': 'القنوات',
  'channels.description':
    'اربط Qwen Code بالأماكن التي يعمل فيها فريقك بالفعل.',
  'channels.summary': (v) =>
    `${v?.['workspace'] ?? ''} · ${v?.['count'] ?? 0} مهيّأة`,
  'channels.workspace.current': 'مساحة العمل الحالية',
  'channels.workspace.label': 'مساحة العمل',
  'channels.workspace.primary': 'الأساسية',
  'channels.loading': 'جارٍ تحميل القنوات',
  'channels.configuredCount': (v) =>
    arPlural(
      v?.['count'],
      '0 قنوات مهيّأة',
      'قناة واحدة مهيّأة',
      'قناتان مهيّأتان',
      `${v?.['count']} قنوات مهيّأة`,
      `${v?.['count']} قناة مهيّأة`,
      `${v?.['count']} قناة مهيّأة`,
    ),
  'channels.configured': 'القنوات المهيّأة',
  'channels.configured.description':
    'إدارة البوتات التي تستقبل الرسائل وتسلمها لمساحة العمل هذه.',
  'channels.availablePlatforms': 'المنصات المتاحة',
  'channels.availablePlatforms.description':
    'اختر منصة لإضافة اتصال آخر إلى مساحة العمل هذه.',
  'channels.platform.available': 'متاحة',
  'channels.platform.configure': 'تهيئة',
  'channels.platform.add': 'إضافة اتصال',
  'channels.platform.name.dingtalk': 'DingTalk',
  'channels.platform.name.feishu': 'Feishu',
  'channels.platform.name.wecom': 'WeCom',
  'channels.platform.name.generic-webhook': 'Generic Webhook',
  'channels.method.title': (v) => `اختيار اتصال ${v?.['platform'] ?? 'القناة'}`,
  'channels.method.description': (v) =>
    `اختر كيفية اتصال هذه القناة بـ ${v?.['platform'] ?? 'المنصة'}.`,
  'channels.method.applicationBot': 'بوت تطبيق',
  'channels.method.applicationBot.description':
    'استقبال الرسائل والرد باستخدام بوت تطبيق.',
  'channels.method.intelligentBot': 'بوت ذكي',
  'channels.method.intelligentBot.description':
    'استقبال الرسائل والرد باستخدام بوت ذكي.',
  'channels.method.webhook': 'Webhook (إرسال فقط)',
  'channels.method.webhook.description':
    'إرسال الإشعارات إلى المجموعة المهيّأة بواسطة webhook لبوت مخصص.',
  'channels.status.readyToSend': 'جاهزة للإرسال',
  'channels.statusDescription.readyToSend':
    'جاهزة محليًا. تُفحص بيانات الاعتماد البعيدة عند الإرسال.',
  'channels.statusDescription.notReadyToSend': 'غير جاهزة لإرسال الإشعارات.',
  'channels.statusDescription.outbound': 'ترسل الإشعارات إلى الوجهة المهيّأة.',
  'channels.platform.configureNamed': (v) =>
    `تهيئة ${v?.['platform'] ?? 'القناة'}`,
  'channels.status.stopped': 'متوقفة',
  'channels.status.starting': 'قيد البدء',
  'channels.health.all': 'الكل',
  'channels.health.filter': 'تصفية حسب حالة التشغيل',
  'channels.health.inbound': 'آخر استلام',
  'channels.health.outbound': 'آخر إرسال',
  'channels.health.poll': 'آخر استطلاع',
  'channels.health.none':
    'لا توجد سجلات مطابقة للاستلام أو الإرسال أو الاستطلاع',
  'channels.health.noneTruncated':
    'لا توجد سجلات مطابقة للاستلام أو الإرسال أو الاستطلاع في نافذة السجل الأخيرة',
  'channels.status.connected': 'متصلة',
  'channels.status.partial': 'متصلة جزئيًا',
  'channels.status.error': 'خطأ',
  'channels.statusDescription.stopped': 'غير متصلة ولا تستقبل الرسائل.',
  'channels.statusDescription.starting': 'جارٍ الاتصال بالمنصة الآن.',
  'channels.statusDescription.connected': 'متصلة وجاهزة لاستقبال الرسائل.',
  'channels.statusDescription.partial': 'متصلة، ولكن بعض القدرات غير متاحة.',
  'channels.statusDescription.error': 'تحتاج إلى معالجة قبل أن تتصل.',
  'channels.startsWithServe': 'الاتصال عند بدء تشغيل Qwen Code',
  'channels.startsWithServe.description':
    'تشغيل هذه القناة تلقائيًا بعد بدء تشغيل Qwen Code.',
  'channels.unsupported.title': 'إدارة القنوات غير مدعومة',
  'channels.unsupported.description':
    'حدّث Qwen Code إلى إصدار يدعم إدارة القنوات.',
  'channels.readOnly.title': 'إدارة القنوات للقراءة فقط',
  'channels.readOnly.description':
    'أعد تشغيل Qwen Code مع رمز bearer للتحكم في القنوات.',
  'channels.loadError.title': 'تعذر تحميل القنوات',
  'channels.empty.title': 'لا توجد قنوات مدعومة مهيّأة',
  'channels.empty.description':
    'هيّئ WeChat أو DingTalk أو WeCom أو Feishu أو GitHub أو GitLab أو البريد الإلكتروني لاستقبال الرسائل في مساحة العمل هذه.',
  'channels.runtimeError': 'خطأ وقت التشغيل في القناة',
  'channels.action.back': 'رجوع',
  'channels.action.refresh': 'تحديث',
  'channels.action.start': 'بدء',
  'channels.action.stop': 'إيقاف',
  'channels.action.restart': 'إعادة تشغيل',
  'channels.action.restartNamed': (v) =>
    `إعادة تشغيل ${v?.['name'] ?? 'القناة'}`,
  'channels.action.startWithServeNamed': (v) =>
    `الاتصال عند بدء تشغيل Qwen Code: ${v?.['name'] ?? 'القناة'}`,
  'channels.action.retry': 'إعادة المحاولة',
  'channels.action.edit': 'تعديل',
  'channels.action.editNamed': (v) => `تعديل ${v?.['name'] ?? 'القناة'}`,
  'channels.action.moreNamed': (v) =>
    `المزيد من الإجراءات لـ ${v?.['name'] ?? 'القناة'}`,
  'channels.action.delete': 'حذف',
  'channels.action.deleteNamed': (v) => `حذف ${v?.['name'] ?? 'القناة'}`,
  'channels.delete.title': (v) => `حذف ${v?.['name'] ?? 'القناة'}؟`,
  'channels.delete.description':
    'سيتم إيقاف القناة وإزالتها من مساحة العمل هذه. لا يمكن التراجع عن هذا الإجراء.',
  'channels.delete.error': 'لم تُحذف القناة',
  'channels.editor.addTitle': (v) => `تهيئة ${v?.['platform'] ?? 'القناة'}`,
  'channels.editor.editTitle': (v) => `تعديل ${v?.['platform'] ?? 'القناة'}`,
  'channels.editor.addDescription': 'اربط مساحة عمل مسجّلة بتطبيق منصة قائم.',
  'channels.editor.editDescription':
    'حدّث الإعدادات العامة أو غيّر بيانات الاعتماد المخزّنة صراحةً.',
  'channels.editor.section.identity': 'الهوية',
  'channels.editor.section.credentials': 'بيانات الاعتماد',
  'channels.editor.section.connection': 'الاتصال',
  'channels.editor.section.routing': 'الإشعارات والتوجيه',
  'channels.editor.section.boundSessions': 'الجلسات المرتبطة بـ PR',
  'channels.editor.section.boundSessions.description':
    'تنطبق أحداث المراقبة على طلبات السحب المرتبطة بجلسة حية. فعّل التسليم أولًا، ثم اختر التحولات المراد مراقبتها.',
  'channels.editor.section.session': 'إدارة المحادثات',
  'channels.editor.section.access': 'التحكم في الوصول',
  'channels.editor.section.access.description':
    'هيّئ وصول الرسائل المباشرة والمجموعات على حدة.',
  'channels.editor.draftPreview': 'معاينة المسودة',
  'channels.editor.draftPreview.incompatibleWithNamedTasks':
    'يتعارض مع المهام المسماة',
  'channels.editor.section.advanced': 'إعدادات متقدمة',
  'channels.editor.section.advanced.description':
    'ضبط نادر التغيير لسلوك الاتصال والتوجيه والجلسات.',
  'channels.editor.section.advanced.configuredCount': (v) =>
    `${v?.['count'] ?? 0} مهيّأة`,
  'channels.editor.session.isolation': 'عزل المحادثات',
  'channels.editor.instanceName': 'اسم المثيل',
  'channels.editor.instanceNamePlaceholder': 'مثلًا release-bot',
  'channels.editor.workspace': 'مساحة العمل',
  'channels.editor.workspace.description':
    'تنتمي الرسائل والجلسات وإعدادات القناة إلى مساحة العمل هذه. تُحدّد مساحة العمل الأساسية افتراضيًا.',
  'channels.editor.workspace.lockedDescription':
    'تبقى القناة المهيّأة مرتبطة بمساحة عملها. أنشئ مثيلًا آخر لاستخدام مساحة عمل مختلفة.',
  'channels.editor.environmentReference': '$ENV_VAR مدعوم',
  'channels.editor.field.sessionScope': 'نطاق الجلسة',
  'channels.editor.field.sessionScope.description':
    'يتحكم في المحادثات الواردة التي تتشارك جلسة وكيل واحدة.',
  'channels.editor.field.sessionScope.option.user': 'لكل مستخدم ودردشة',
  'channels.editor.field.sessionScope.option.thread': 'لكل سلسلة محادثة',
  'channels.editor.field.sessionScope.option.chat_thread':
    'لكل دردشة وسلسلة محادثة',
  'channels.editor.field.sessionScope.option.single': 'جلسة واحدة مشتركة',
  'channels.qrLogin.title': 'الربط برمز QR',
  'channels.qrLogin.description':
    'امسح بتطبيق QQ على الجوال لربط بوت. يبقى السر على هذا الجهاز.',
  'channels.qrLogin.start': 'امسح للربط',
  'channels.qrLogin.refresh': 'رمز جديد',
  'channels.qrLogin.waiting': 'جارٍ تحضير رمز QR…',
  'channels.qrLogin.scanHint': 'افتح QQ على هاتفك وامسح هذا الرمز.',
  'channels.qrLogin.imageAlt': 'رمز QR لربط بوت QQ',
  'channels.qrLogin.bound':
    'تم ربط البوت. تستخدم القناة الآن بيانات الاعتماد الجديدة.',
  'channels.qrLogin.failed': 'فشل الربط',
  'channels.qrLogin.expired': 'انتهت صلاحية الرمز. اطلب رمزًا جديدًا.',
  'channels.qrLogin.cancelled': 'تم إلغاء الربط.',
  'channels.qrLogin.error': 'تعذر إتمام ربط رمز QR.',
  'channels.editor.field.dingtalk.clientId': 'Client ID (AppKey)',
  'channels.editor.field.dingtalk.clientSecret': 'Client Secret (AppSecret)',
  'channels.editor.field.webhook.webhookUrl': 'رابط Webhook',
  'channels.editor.field.webhook.webhookUrl.description':
    'عنوان webhook السري الخاص بالبوت المخصص لديك.',
  'channels.editor.field.webhook.signingSecret': 'سر التوقيع',
  'channels.editor.field.webhook.signingSecret.description':
    'مطلوب إذا كان التحقق من التوقيع مفعّلًا للبوت المخصص.',
  'channels.editor.field.weixin.groupPolicy': 'سياسة المجموعات',
  'channels.editor.field.weixin.groupPolicy.description':
    'يدعم WeChat iLink Bot الرسائل المباشرة فقط، لذا تبقى المجموعات معطّلة.',
  'channels.editor.field.weixin.groupPolicy.option.disabled': 'معطّل',
  'channels.editor.field.weixin.allowedUsers':
    'المستخدمون المعتمدون مسبقًا (اختياري)',
  'channels.editor.field.weixin.allowedUsers.description':
    'اتركه فارغًا ووافق على الأشخاص ضمن "الطلبات المعلقة" أدناه بدلًا من ذلك — فالموافقة تُحفظ. املأ هذا فقط لاعتماد شخص تملك بالفعل معرّف مستخدمه على المنصة (يبدو مثل oAbCd…@im.wechat). لا يتطابق اسم WeChat أو معرّفه هنا ويُتجاهل بصمت.',
  'channels.weixin.title': 'حساب WeChat',
  'channels.weixin.description':
    'سجّل الدخول بمسح رمز QR عبر WeChat. يُشارَك هذا الحساب بين كل قنوات WeChat على هذه الخدمة الخلفية.',
  'channels.weixin.loggedIn': 'مسجل الدخول',
  'channels.weixin.loggedOut': 'غير مسجل الدخول',
  'channels.weixin.login': 'تسجيل الدخول برمز QR',
  'channels.weixin.relogin': 'تسجيل الدخول مرة أخرى',
  'channels.weixin.logout': 'تسجيل الخروج',
  'channels.weixin.refresh': 'تحديث رمز QR',
  'channels.weixin.waiting': 'امسح رمز QR عبر WeChat.',
  'channels.weixin.preparing': 'جارٍ تحضير رمز QR جديد…',
  'channels.weixin.scanned': 'تم المسح. أكّد على هاتفك.',
  'channels.weixin.ready': 'تم ربط WeChat.',
  'channels.weixin.expired': 'انتهت صلاحية رمز QR. حدّث للمحاولة مرة أخرى.',
  'channels.weixin.error': 'فشل تسجيل الدخول إلى WeChat. حاول مرة أخرى.',
  'channels.weixin.credentialsError':
    'تم ربط WeChat، ولكن تعذر على الخدمة الخلفية حفظ بيانات الاعتماد. تحقق من قابلية الكتابة في مجلد المنزل الخاص بها، ثم حاول مرة أخرى.',
  'channels.weixin.unsupported':
    'لا تدعم هذه الخدمة الخلفية تسجيل دخول WeChat. حدّث الخدمة الخلفية، أو شغّل "qwen channel configure-weixin" على المضيف.',
  'channels.weixin.restartHint':
    'تحتفظ القنوات التي تعمل بالفعل بالحساب السابق حتى تتم إعادة تشغيلها.',
  'channels.weixin.userId': (v) => `معرّف المستخدم: ${v?.['id'] ?? ''}`,
  'channels.weixin.savedAt': (v) => `سُجّل الدخول في ${v?.['time'] ?? ''}`,
  'channels.weixin.qrAlt': 'رمز QR لتسجيل دخول WeChat',
  'channels.weixin.openUrl': 'فتح رابط تسجيل الدخول',
  'channels.editor.field.wecom.botId': 'Bot ID',
  'channels.editor.field.wecom.secret': 'Bot Secret',
  'channels.editor.field.wecom.wsUrl': 'رابط WebSocket',
  'channels.editor.field.feishu.clientId': 'App ID',
  'channels.editor.field.feishu.clientSecret': 'App Secret',
  'channels.editor.field.github.token': 'رمز الوصول الشخصي (PAT)',
  'channels.editor.field.github.token.description':
    'رمز PAT كلاسيكي اختياري بنطاق "notifications". يتجاوز مصادقة gh المحلية',
  'channels.editor.field.github.token.localGhHint':
    'تم تحديد مصادقة gh المحلية. لا يمكن تعديل الرمز هنا، وسيُزال أي رمز مخزّن عند الحفظ.',
  'channels.editor.field.github.allowedRepos': 'المستودعات المسموح بها',
  'channels.editor.field.github.allowedRepos.description':
    'أسماء المستودعات الكاملة مفصولة بفواصل، مثل owner/repo.',
  'channels.editor.field.github.allowedRepos.placeholder': 'owner/repo',
  'channels.editor.field.gitlab.allowedRepos': 'المشاريع المسموح بها',
  'channels.editor.field.gitlab.allowedRepos.description':
    'مسارات المشاريع مفصولة بفواصل، مثل group/subgroup/project.',
  'channels.editor.field.gitlab.allowedRepos.placeholder': 'group/project',
  'channels.editor.field.github.useLocalGh':
    'استخدام مصادقة GitHub CLI المحلية',
  'channels.editor.field.github.useLocalGh.description':
    'إعادة استخدام تسجيل دخول gh على مستوى حساب مضيف الخدمة الخلفية صراحةً عندما لا يُضبط رمز',
  'channels.editor.field.github.baseUrl': 'رابط API الأساسي',
  'channels.editor.field.github.baseUrl.description':
    'جذر GitHub Enterprise API (مثل https://ghe.example.com/api/v3). اتركه فارغًا لـ github.com',
  'channels.editor.field.github.pollInterval': 'فترة الاستطلاع (ms)',
  'channels.editor.field.github.pollInterval.description':
    'معدل التحقق من إشعارات GitHub الجديدة. اتركه فارغًا لـ 60000 (دقيقة واحدة). يُرفع الاستطلاع في الحالة المستقرة إلى قيمة X-Poll-Interval الخاصة بنقطة النهاية عندما تكون أكبر، مما يضبط وتيرة مراقبة PR أيضًا، لذا لن يجعل الرقم الأصغر الاكتشاف أسرع؛ وبشكل افتراضي الترويسة 60 ثانية كذلك.',
  'channels.editor.field.github.repositorySettings': 'إعدادات كل مستودع',
  'channels.editor.field.github.repositorySettings.description':
    'يرث كل مستودع في قائمة السماح إعدادات القناة العامة أدناه ما لم تتجاوزها هنا.',
  'channels.editor.field.github.requireMention': 'تطلّب الإشارة (@mention)',
  'channels.editor.field.github.requireMention.inheritOn':
    'موروث (تطلّب الإشارة)',
  'channels.editor.field.github.requireMention.inheritOff':
    'موروث (الرد دون إشارة)',
  'channels.editor.field.github.requireMention.on': 'تطلّب الإشارة',
  'channels.editor.field.github.requireMention.off': 'الرد دون إشارة',
  'channels.editor.field.github.repositorySenders': 'من يحق له التحدث',
  'channels.editor.field.github.repositorySenders.inheritOpen':
    'موروث (أي شخص)',
  'channels.editor.field.github.repositorySenders.inheritAllowlist':
    'موروث (قائمة السماح فقط)',
  'channels.editor.field.github.repositorySenders.open': 'أي شخص',
  'channels.editor.field.github.repositorySenders.allowlist':
    'قائمة السماح فقط',
  'channels.editor.field.github.repositorySpeakers': 'المتحدثون المسموح لهم',
  'channels.editor.field.github.repositorySpeakers.placeholder': 'alice, bob',
  'channels.editor.field.github.repositorySpeakers.description':
    'أسماء دخول GitHub المسموح لها ببدء المهام في هذا المستودع. الفراغ يعني لا أحد.',
  'channels.editor.field.github.repositorySpeakers.inherited':
    'أسماء دخول GitHub المسموح لها في هذا المستودع. اتركه فارغًا لاستخدام قائمة القناة بأكملها.',
  'channels.editor.field.gitlab.repositorySpeakers.description':
    'أسماء مستخدمي GitLab المسموح لها ببدء المهام في هذا المشروع. الفراغ يعني لا أحد.',
  'channels.editor.field.gitlab.repositorySpeakers.inherited':
    'أسماء مستخدمي GitLab المسموح لها في هذا المشروع. اتركه فارغًا لاستخدام قائمة القناة بأكملها.',
  'channels.editor.field.github.retainedRepositorySettings.title':
    'ما زالت إعدادات المستودعات سارية',
  'channels.editor.field.github.retainedRepositorySettings.description': (v) =>
    `تحتفظ هذه المستودعات بإعدادات المتحدثين والإشارة الخاصة بها رغم أن سياسة المجموعات لم تعد تستخدم قائمة سماح: ${v?.['repositories'] ?? ''}. أعد سياسة المجموعات إلى قائمة السماح لتعديلها.`,
  'channels.editor.field.github.retainedRepositorySettings.disabled.title':
    'تم الاحتفاظ بإعدادات المستودعات ولكنها غير مطبقة',
  'channels.editor.field.github.retainedRepositorySettings.disabled.description':
    (v) =>
      `سياسة المجموعات معطّلة، لذا لا تُعالج أي حركة للمستودعات. تحتفظ هذه المستودعات بإعدادات المتحدثين والإشارة الخاصة بها، وتُطبّق مجددًا بمجرد أن تسمح السياسة بحركة المجموعات: ${v?.['repositories'] ?? ''}. أعد سياسة المجموعات إلى قائمة السماح لتعديلها.`,
  'channels.editor.field.github.groupPolicy': 'سياسة المجموعات',
  'channels.editor.field.github.groupPolicy.description':
    'يجب أن تكون "مفتوحة" أو "قائمة السماح" أو "اقتران" لتتدفق الإشعارات',
  'channels.editor.field.github.reasonFilter': 'مرشح الأسباب',
  'channels.editor.field.github.reasonFilter.description':
    'اختياري. تُعالج الإشعارات ذات السبب المحدد فقط. اترك جميع الأسباب غير محددة لمعالجتها كلها.',
  'channels.editor.field.github.reasonFilter.option.mention':
    'mention — تمّت الإشارة إلى البوت (@bot)',
  'channels.editor.field.github.reasonFilter.option.review_requested':
    'review_requested — طُلب من البوت أو فريق ينتمي إليه مراجعة طلب سحب',
  'channels.editor.field.github.reasonFilter.option.assign':
    'assign — تم تعيين البوت للمشكلة',
  'channels.editor.field.github.reasonFilter.option.author':
    'author — أنشأ البوت سلسلة المحادثة',
  'channels.editor.field.github.reasonFilter.option.comment':
    'comment — علّق البوت على سلسلة المحادثة',
  'channels.editor.field.github.reasonFilter.option.ci_activity':
    'ci_activity — اكتمل تشغيل سير عمل أطلقه البوت',
  'channels.editor.field.github.reasonFilter.option.manual':
    'manual — اشترك البوت في السلسلة من مشكلة أو طلب سحب',
  'channels.editor.field.github.reasonFilter.option.state_change':
    'state_change — غيّر البوت حالة السلسلة، مثل إغلاق مشكلة',
  'channels.editor.field.github.reasonFilter.option.subscribed':
    'subscribed — يراقب البوت المستودع',
  'channels.editor.field.github.reasonFilter.option.team_mention':
    'team_mention — تمّت الإشارة إلى فريق ينتمي إليه البوت',
  'channels.editor.field.github.reasonFilter.option.security_alert':
    'security_alert — وجد GitHub ثغرة أمنية في المستودع',
  'channels.editor.field.github.reasonFilter.option.approval_requested':
    'approval_requested — طُلب من البوت مراجعة نشر والموافقة عليه',
  'channels.editor.field.github.reasonFilter.option.invitation':
    'invitation — قبل البوت دعوة للمساهمة في المستودع',
  'channels.editor.field.github.reasonFilter.option.member_feature_requested':
    'member_feature_requested — طلب أعضاء المؤسسة تفعيل ميزة مثل Copilot',
  'channels.editor.field.github.reasonFilter.option.security_advisory_credit':
    'security_advisory_credit — نُسب للبوت الفضل في المساهمة بإشعار أمني',
  'channels.editor.field.github.repoFilterMode': 'مرشح المستودعات',
  'channels.editor.field.github.repoFilterMode.description':
    'صفِّ الإشعارات الواردة حسب المستودع. وتُصفّى إشعارات طلبات السحب المرتبطة بجلسة أيضًا؛ فقط أحداث مراقبة حالة PR الخاصة بها تتجاوز المرشح.',
  'channels.editor.field.github.repoFilterMode.option.off':
    'متوقف — جميع المستودعات',
  'channels.editor.field.github.repoFilterMode.option.allowlist':
    'قائمة السماح — المستودعات المدرجة فقط',
  'channels.editor.field.github.repoFilterMode.option.blocklist':
    'قائمة الحظر — الجميع ما عدا المستودعات المدرجة',
  'channels.editor.field.github.repoFilter': 'المستودعات المُصفّاة',
  'channels.editor.field.github.repoFilter.description':
    'أسماء owner/repo مفصولة بفواصل. يمكنك لصق روابط المستودعات أو PR؛ وتُختصر إلى owner/repo عند الحفظ.',
  'channels.editor.field.github.deliverToBoundSessions':
    'التسليم إلى الجلسات المرتبطة بـ PR',
  'channels.editor.field.github.deliverToBoundSessions.description':
    'سلّم الأحداث لطلبات السحب المرتبطة بجلسة حية إلى تلك الجلسة كموجه، بدلًا من جلسة مملوكة للقناة. يتطلب قناة مُدارة بالخدمة الخلفية.',
  'channels.editor.field.github.requireBoundWatch':
    'تطلّب مراقبة نشطة لجلسات المراجعة/التحقق',
  'channels.editor.field.github.requireBoundWatch.description':
    'سلّم الأحداث إلى جلسات المراجعة/التحقق المرتبطة فقط أثناء احتفاظها بمراقبة نشطة على ذلك الـ PR (مراقبة /autofix-pr أو /verify-pr --watch). تبقى جلسات /review و/verify-pr ذات التشغيل الواحد مرتبطة ولكن لا تتلقى شيئًا؛ والأحداث التي بلا جلسة مؤهلة تتنحّى بصمت بدل الرد العام. يتطلب "التسليم إلى الجلسات المرتبطة بـ PR". تستمر حالة المراقبة غير المعروفة (فشل الاكتشاف) بالتسليم.',
  'channels.editor.field.github.requireBoundWatch.disabledHint':
    'فعّل "التسليم إلى الجلسات المرتبطة بـ PR" أعلاه لتطلّب مراقبة نشطة.',
  'channels.editor.field.github.prCommentWatch': 'مراقبة تعليقات PR',
  'channels.editor.field.github.prCommentWatch.description':
    'استطلع تعليقات المحادثة والمراجعة المضمّنة من نفس الحساب على طلبات السحب المرتبطة وسلّم كل تعليق جديد إلى كل جلسة مرتبطة لم تنشره. مفعّل افتراضيًا؛ أوقفه للتعطيل. يتطلب "التسليم إلى الجلسات المرتبطة بـ PR".',
  'channels.editor.field.github.trustedCiBotLogin':
    'اسم مستخدم روبوت CI الموثوق',
  'channels.editor.field.github.trustedCiBotLogin.description':
    'اختياري: اسم مستخدم GitHub لروبوت دورية فشل CI الموثوق. عند التعيين مع "التسليم إلى الجلسات المرتبطة بـ PR"، تشارك إشعارات فشل CI الموثّقة إيصال إزالة التكرار الخاص مع مراقبات PR للخدمة الخلفية.',
  'channels.editor.field.github.prWatchEvents': 'أحداث مراقبة PR',
  'channels.editor.field.github.prWatchEvents.description':
    'مهجور. تكتشف الخدمة الخلفية الآن تحولات حالة PR: هيّئ serve.sessionPrWatch في إعدادات الخدمة الخلفية. ولإصدار فرعي واحد يُقبل المفتاح ويُقرأ كاسم مستعار لكل مضيف لطلبات السحب على مضيف الويب لهذه القناة بينما يكون ذلك الإعداد غير معيّن و"التسليم إلى الجلسات المرتبطة بـ PR" قيد التشغيل.',
  'channels.editor.field.github.prWatchEvents.disabledHint':
    'فعّل "التسليم إلى الجلسات المرتبطة بـ PR" أعلاه لتحديد أحداث المراقبة.',
  'channels.editor.field.github.prWatchEvents.option.ci_failure':
    'ci_failure — تتحول فحوصات CI إلى اللون الأحمر على إيداع الرأس',
  'channels.editor.field.github.prWatchEvents.option.merge_conflict':
    'merge_conflict — يظهر تعارض دمج في طلب السحب',
  'channels.editor.field.github.prWatchEvents.option.head_change':
    'head_change — يتغير إيداع الرأس لطلب السحب',
  'channels.editor.field.github.prWatchEvents.option.state_change':
    'state_change — يُدمج طلب السحب أو يُغلق',
  'channels.editor.field.github.boundSessionActions': 'إجراءات الجلسة المرتبطة',
  'channels.editor.field.github.boundSessionActions.description':
    'اختياري. قوالب تعليمات تُسلَّم إلى الجلسات المرتبطة بـ PR. اختر مفتاح حدث أدناه؛ وتستهدف بادئة الدور (review: أو verify: أو fix:) دور الربط هذا فقط. يتطلب "التسليم إلى الجلسات المرتبطة بـ PR". يحصل كل دور له مفتاح مطابق على تسليمه الخاص؛ أما الأدوار التي لا تملكه فتتخطى الحدث. المتغيرات: %repo%, %pr%, %url%, %title%, %event%, %sender%, %role%؛ واستخدم %% لعلامة % الحرفية. اتركه فارغًا للموجه العام الافتراضي.',
  'channels.editor.field.github.boundSessionActions.disabledHint':
    'فعّل "التسليم إلى الجلسات المرتبطة بـ PR" أعلاه لإضافة القوالب.',
  'channels.editor.field.github.boundSessionActions.group.any': 'أي دور',
  'channels.editor.field.github.boundSessionActions.group.review':
    'review — جلسات مراجعة الشيفرة',
  'channels.editor.field.github.boundSessionActions.group.verify':
    'verify — جلسات التحقق',
  'channels.editor.field.github.boundSessionActions.group.fix':
    'fix — جلسات الإصلاح',
  'channels.editor.field.github.boundSessionActions.empty':
    'لم تُهيّأ أي قوالب بعد.',
  'channels.editor.field.github.boundSessionActions.addPlaceholder':
    'إضافة قالب…',
  'channels.editor.field.gitlab.action_prompt_template.empty':
    'لم تُهيّأ أي قوالب بعد.',
  'channels.editor.field.gitlab.action_prompt_template.addPlaceholder':
    'إضافة قالب…',
  'channels.editor.record.addPlaceholder': 'إضافة مدخل…',
  'channels.editor.record.empty': 'لم تُهيّأ أي مدخلات بعد.',
  'channels.editor.record.remove': (v) => `إزالة ${v?.['key'] ?? ''}`,
  'channels.editor.field.gitlab.token': 'رمز الوصول الشخصي (PAT)',
  'channels.editor.field.gitlab.token.description':
    'رمز PAT بنطاقَي "read_api" + "api"',
  'channels.editor.field.gitlab.baseUrl': 'رابط المثيل',
  'channels.editor.field.gitlab.baseUrl.description':
    'رابط مثيل مستضاف ذاتيًا (مثل https://gitlab.example.com). اتركه فارغًا لـ gitlab.com',
  'channels.editor.field.gitlab.groupPolicy': 'سياسة المجموعات',
  'channels.editor.field.gitlab.groupPolicy.description':
    'يجب أن تكون "مفتوحة" أو "قائمة السماح" أو "اقتران" لمعالجة المهام (todos)',
  'channels.editor.field.gitlab.action_prompt_template': 'قوالب الإجراءات',
  'channels.editor.field.gitlab.action_prompt_template.description':
    'تُعالج الإجراءات ذات القالب فقط؛ وتُتخطى الأخرى. متغيرات القالب: %project%, %project_url%, %author%, %target_type%, %iid%, %title%, %description%, %todo_id%. استخدم %% لعلامة % الحرفية. مثال لـ "mentioned": Project: %project% | Author: %author% | Title: %title%',
  'channels.editor.field.gitlab.action_prompt_template.option.mentioned':
    'تمت الإشارة (Mentioned) — @bot في تعليق أو وصف',
  'channels.editor.field.gitlab.action_prompt_template.option.directly_addressed':
    'موجّه مباشرةً (Directly Addressed) — يبدأ التعليق بـ @bot',
  'channels.editor.field.gitlab.action_prompt_template.option.assigned':
    'مُعيّن (Assigned) — تم تعيين البوت لمشكلة أو MR',
  'channels.editor.field.gitlab.action_prompt_template.option.review_requested':
    'مراجعة مطلوبة (Review Requested) — طُلب البوت كمراجع لـ MR',
  'channels.editor.field.gitlab.action_prompt_template.option.approval_required':
    'موافقة مطلوبة (Approval Required) — يحتاج MR لموافقة البوت',
  'channels.editor.field.gitlab.action_prompt_template.option.marked':
    'معلّم بنجمة (Marked) — علّم أحدهم تعليق/مشكلة/MR البوت بنجمة',
  'channels.editor.field.gitlab.action_prompt_template.option.build_failed':
    'فشل البناء (Build Failed) — فشل مسار CI/CD على فرع/MR البوت',
  'channels.editor.field.gitlab.action_prompt_template.option.unmergeable':
    'غير قابل للدمج (Unmergeable) — أصبح MR غير قابل للدمج (تعارضات)',
  'channels.editor.field.gitlab.action_prompt_template.option.merge_train_removed':
    'أُزيل من قطار الدمج (Merge Train Removed) — أُزيل MR من قطار الدمج',
  'channels.editor.field.email.address': 'عنوان صندوق البريد',
  'channels.editor.field.email.imapHost': 'مضيف IMAP',
  'channels.editor.field.email.imapUser': 'اسم مستخدم IMAP',
  'channels.editor.field.email.imapPassword': 'كلمة مرور IMAP',
  'channels.editor.field.email.smtpHost': 'مضيف SMTP',
  'channels.editor.field.email.smtpUser': 'اسم مستخدم SMTP',
  'channels.editor.field.email.smtpPassword': 'كلمة مرور SMTP',
  'channels.editor.field.email.folder': 'مجلد IMAP',
  'channels.editor.field.email.imapPort': 'منفذ IMAP',
  'channels.editor.field.email.smtpPort': 'منفذ SMTP',
  'channels.editor.field.email.imapSecure': 'IMAP Implicit TLS',
  'channels.editor.field.email.imapSecure.description':
    'عند التعطيل، يكون STARTTLS إلزاميًا.',
  'channels.editor.field.email.smtpSecure': 'SMTP Implicit TLS',
  'channels.editor.field.email.smtpSecure.description':
    'عند التعطيل، يكون STARTTLS إلزاميًا.',
  'channels.editor.field.email.proactiveRecipients': 'المستلمون الاستباقيون',
  'channels.editor.field.email.proactiveRecipients.description':
    'عناوين بريدية مجردة صريحة. الترك فارغًا يعطّل البريد الاستباقي.',
  'channels.editor.field.email.pollInterval': 'فترة الاستطلاع (ms)',
  'channels.editor.field.email.maxMessageBytes': 'حد حجم الرسالة (بايت)',
  'channels.editor.field.email.maxAttachmentBytes': 'حد حجم المرفق (بايت)',
  'channels.editor.field.email.maxTextLength': 'حد أحرف النص',
  'channels.editor.field.email.allowedUsers':
    'عناوين البريد الإلكتروني المسموح بها',
  'channels.editor.field.email.allowedUsers.description':
    'عناوين صناديق بريد مجردة مفصولة بفواصل يمكنها بدء محادثات خاصة.',
  'channels.editor.field.email.operators': 'عناوين مشغّلي الجلسات',
  'channels.editor.field.email.operators.description':
    'عناوين صناديق بريد مجردة مفصولة بفواصل يمكنها الموافقة على استخدام الأدوات وتشغيل /cancel أو /clear أو /loop في الجلسات المشتركة.',
  'channels.editor.secret.environment': 'مخزّن في متغير البيئة',
  'channels.editor.secret.stored': 'مخزّن بأمان',
  'channels.editor.secret.preserve': 'الإبقاء',
  'channels.editor.secret.replace': 'استبدال',
  'channels.editor.secret.clear': 'مسح',
  'channels.editor.secret.placeholder': (v) => `أدخل ${v?.['label'] ?? 'السر'}`,
  'channels.editor.secret.clearHint': 'ستُزال بيانات الاعتماد هذه عند الحفظ.',
  'channels.editor.field.shared.outputMode': 'وضع الإخراج',
  'channels.editor.field.shared.outputMode.description':
    'اختر نتيجة نهائية واحدة للمهمة الكاملة، أو لكل رد مساعد مكتمل، أو لآخر رد في كل دور. الافتراضي لكل دور: ينتهي الرد الرئيسي باستقلالية عن المتابعات في الخلفية. ينطبق على البطاقات والرسائل العادية.',
  'channels.editor.field.shared.outputMode.option.per_task': 'لكل مهمة',
  'channels.editor.field.shared.outputMode.option.per_response': 'لكل رد',
  'channels.editor.field.shared.outputMode.option.per_turn':
    'لكل دور (افتراضي)',
  'channels.editor.field.shared.privatePolicy': 'سياسة الرسائل المباشرة',
  'channels.editor.field.dws.privatePolicy': 'سياسة الرسائل المباشرة',
  'channels.editor.field.dws.privatePolicy.description':
    'يتحكم في المستخدمين الذين يمكنهم بدء مهام الرسائل المباشرة وإشعارات المستندات والمهام الأصلية (native-todo).',
  'channels.editor.field.shared.privatePolicy.description':
    'اختر من يمكنه بدء محادثة مباشرة مع هذه القناة.',
  'channels.editor.field.shared.privatePolicy.option.disabled': 'معطّل',
  'channels.editor.field.shared.privatePolicy.option.pairing': 'الاقتران',
  'channels.editor.field.shared.privatePolicy.option.allowlist': 'قائمة السماح',
  'channels.editor.field.shared.privatePolicy.option.open': 'مفتوح',
  'channels.editor.field.shared.allowedUsers': 'معرّفات المستخدمين المسموح بهم',
  'channels.editor.field.shared.allowedUsers.description':
    'معرّفات مستخدمين ثابتة مفصولة بفواصل يمكنها بدء محادثات خاصة دون اقتران.',
  'channels.editor.field.shared.groupPolicy': 'سياسة المجموعات',
  'channels.editor.field.shared.groupPolicy.description':
    'اختر محادثات المجموعات التي يمكنها استخدام هذه القناة.',
  'channels.editor.field.shared.groupPolicy.option.disabled': 'معطّل',
  'channels.editor.field.shared.groupPolicy.option.pairing': 'الاقتران',
  'channels.editor.field.shared.groupPolicy.option.allowlist': 'قائمة السماح',
  'channels.editor.field.shared.groupPolicy.option.open': 'مفتوح',
  'channels.editor.field.shared.allowedGroupIds':
    'معرّفات المجموعات المسموح بها',
  'channels.editor.field.shared.allowedGroupIds.description':
    'معرّفات دردشات أو مستودعات ثابتة مفصولة بفواصل يُسمح لها باستخدام هذه القناة.',
  'channels.editor.field.shared.allowedGroupIds.placeholder':
    'group-a, group-b',
  'channels.editor.field.shared.groupSenders': 'من يمكنه التحدث في المجموعات',
  'channels.editor.field.shared.groupSenders.description':
    'ينطبق على كل مجموعة مقبولة. اضبط مجموعة واحدة بشكل مختلف في settings.json.',
  'channels.editor.field.shared.groupSenders.option.open': 'أي عضو في المجموعة',
  'channels.editor.field.shared.groupSenders.option.allowlist':
    'الأعضاء المدرجون فقط',
  'channels.editor.field.shared.groupAllowedUsers':
    'معرّفات أعضاء المجموعات المسموح بهم',
  'channels.editor.field.shared.groupAllowedUsers.description':
    'معرّفات مستخدمين ثابتة مفصولة بفواصل يمكنها التحدث في المجموعات. منفصلة عن معرّفات المستخدمين المسموح بها للرسائل المباشرة.',
  'channels.editor.field.shared.groupAllowedUsers.placeholder':
    'user-a, user-b',
  'channels.editor.field.shared.operators': 'مشغّلو الجلسات',
  'channels.editor.field.shared.operators.description':
    'معرّفات مستخدمين مفصولة بفواصل يمكنها الموافقة على استخدام الأدوات وتشغيل /cancel أو /clear أو /loop في الجلسات المشتركة. اتركه فارغًا لعدم منح صلاحيات مشغّل للجلسات المشتركة.',
  'channels.editor.field.shared.sessionScope': 'عزل المحادثات',
  'channels.editor.field.shared.sessionScope.description':
    'اختر كيفية مشاركة المحادثات لسياق الوكيل المستمر.',
  'channels.editor.field.shared.sessionScope.option.user': 'حسب المستخدم',
  'channels.editor.field.shared.sessionScope.option.thread':
    'حسب السلسلة (تقليدي)',
  'channels.editor.field.shared.sessionScope.option.chat_thread':
    'حسب الدردشة أو السلسلة',
  'channels.editor.field.shared.sessionScope.option.single': 'مشاركة الكل',
  'channels.editor.field.shared.sessionScope.detail.user':
    'تستمر رسائل المستخدم نفسه في محادثة واحدة؛ ويبقى المستخدمون معزولين بعضهم عن بعض.',
  'channels.editor.field.shared.sessionScope.detail.thread':
    'يحفظ توجيه السلاسل التقليدي المستخدم في جلسات القنوات الحالية.',
  'channels.editor.field.shared.sessionScope.detail.chat_thread':
    'تتشارك الرسائل في المجموعة أو الموضوع نفسه محادثة واحدة؛ الأفضل للتعاون.',
  'channels.editor.field.shared.sessionScope.detail.single':
    'تتشارك كل رسالة محادثة واحدة؛ الأفضل لقناة مهام ببوت واحد.',
  'channels.editor.field.shared.multiSession': 'المهام المسماة',
  'channels.editor.field.shared.instructions': 'التعليمات',
  'channels.editor.field.shared.instructions.description':
    'إرشادات تُحقن في سياق كل جلسة قناة. تستبدل بعض القنوات إرشاداتها الافتراضية عند تعيين هذا.',
  'channels.editor.field.shared.multiSession.description':
    'الاحتفاظ بفهرس منفصل محدود بالمالك للمهام المسماة في الوضع المُدار بالخدمة الخلفية.',
  'channels.editor.policy.disabled.title': 'معطّل',
  'channels.editor.policy.disabled.description': 'تعطيل المحادثات الخاصة.',
  'channels.editor.policy.allowlist.title': 'قائمة السماح',
  'channels.editor.policy.allowlist.description':
    'يستطيع المستخدمون المدرجون فقط بدء محادثات خاصة.',
  'channels.editor.policy.pairing.title': 'الاقتران',
  'channels.editor.policy.pairing.description':
    'يتلقى الأشخاص رمز اقتران ويمكنهم الدردشة بعد موافقتك عليهم.',
  'channels.editor.pairing.title': 'الطلبات المعلقة',
  'channels.editor.pairing.description':
    'طابِق الرمز المشترك قبل الموافقة على الوصول. تسري الموافقات فورًا؛ ولا يتراجع الحفظ والإلغاء عنها.',
  'channels.editor.pairing.subject.group': (v) =>
    `المجموعة: ${v?.['name'] ?? 'غير معروفة'}`,
  'channels.editor.pairing.requestedBy': (v) =>
    `طلب من ${v?.['sender'] ?? 'غير معروف'}`,
  'channels.editor.pairing.refresh': 'تحديث طلبات الاقتران',
  'channels.editor.pairing.approve': 'موافقة',
  'channels.editor.pairing.approveFor': (v) =>
    `الموافقة على ${v?.['sender'] ?? 'الطلب'}، الرمز ${v?.['code'] ?? ''}`,
  'channels.editor.pairing.approved': (v) =>
    `يمكن لـ ${v?.['sender'] ?? 'هذا الشخص'} الآن استخدام هذه القناة.`,
  'channels.editor.pairing.error': 'لم يتم تحديث طلبات الاقتران',
  'channels.editor.pairing.unavailable':
    'طلبات الاقتران غير متاحة مؤقتًا. حاول مرة أخرى.',
  'channels.editor.pairing.retry': 'حاول مرة أخرى',
  'channels.editor.pairing.empty.title': 'لا توجد طلبات معلقة',
  'channels.editor.pairing.empty.description':
    'تظهر الطلبات الجديدة هنا بعد أن يراسل أحدهم البوت.',
  'channels.editor.pairing.saveFirst.title': 'احفظ وضع الاقتران أولًا',
  'channels.editor.pairing.saveFirst.description':
    'ستظهر الطلبات المعلقة هنا بعد حفظ هذه القناة في وضع الاقتران.',
  'channels.editor.pairing.approvals.title': 'موافقات الاقتران',
  'channels.editor.pairing.approvals.description':
    'معرّفات المستخدمين والمجموعات المعتمدة عبر الاقتران لهذه القناة.',
  'channels.editor.pairing.approvals.refresh': 'تحديث موافقات الاقتران',
  'channels.editor.pairing.approvals.revoke': 'إبطال',
  'channels.editor.pairing.approvals.revokeFor': (v) =>
    `إبطال ${v?.['senderId'] ?? 'موافقة الاقتران'}`,
  'channels.editor.pairing.approvals.revoked': (v) =>
    `تم إبطال موافقة الاقتران لـ ${v?.['senderId'] ?? 'هذا المرسل'}.`,
  'channels.editor.pairing.approvals.error': 'لم يتم تحديث موافقات الاقتران',
  'channels.editor.pairing.approvals.unavailable':
    'موافقات الاقتران غير متاحة مؤقتًا. حاول مرة أخرى.',
  'channels.editor.pairing.approvals.empty.title': 'لا توجد موافقات اقتران',
  'channels.editor.pairing.approvals.empty.description':
    'ستظهر معرّفات المستخدمين والمجموعات المعتمدة هنا.',
  'channels.editor.pairing.approvals.confirm.title': (v) =>
    `إبطال موافقة الاقتران لـ ${v?.['senderId'] || 'هذا المرسل'}؟`,
  'channels.editor.pairing.approvals.confirm.description':
    'تُزال فقط الموافقة المُنشأة عبر الاقتران. ولا يتغير الوصول المهيّأ في قائمة سماح القناة.',
  'channels.editor.pairing.approvals.confirm.action': 'إبطال الموافقة',
  'channels.editor.pairing.allowlist.title': 'قائمة السماح المهيّأة',
  'channels.editor.pairing.allowlist.description':
    'يبقى مستخدمو قائمة السماح المهيّأة مسموحًا لهم بعد إبطال موافقة الاقتران.',
  'channels.editor.policy.open.title': 'مفتوح',
  'channels.editor.policy.open.description':
    'يمكن لأي شخص يصل إلى البوت بدء محادثة.',
  'channels.editor.validation.required': (v) =>
    `${v?.['label'] ?? 'هذا الحقل'} مطلوب.`,
  'channels.editor.validation.credential':
    'أدخل رمزًا أو فعّل مصادقة GitHub CLI المحلية.',
  'channels.editor.validation.duplicate': 'توجد قناة بهذا الاسم بالفعل.',
  'channels.editor.validation.invalidName': 'اختر اسم مثيل مختلفًا.',
  'channels.editor.validation.invalidGroupId':
    'أدخل معرّف مجموعة غير __proto__ أو constructor أو prototype.',
  'channels.editor.validation.invalidRepoId':
    'أدخل كل مستودع بصيغة owner/repo.',
  'channels.editor.validation.invalidProjectPath':
    'أدخل كل مشروع كمسار، مثل group/subgroup/project.',
  'channels.editor.validation.conflictingRepoAliases':
    'تدرج هذه القناة مستودعًا واحدًا مرتين بإعدادات مختلفة وتهجئة مختلفة (مثل Owner/repo وowner/repo). أزل أحد المدخلين من settings.json قبل الحفظ.',
  'channels.editor.validation.conflictingProjectAliases':
    'تدرج هذه القناة مشروعًا واحدًا مرتين بإعدادات مختلفة وتهجئة مختلفة (مثل Group/Project وgroup/project). أزل أحد المدخلين من settings.json قبل الحفظ.',
  'channels.editor.validation.invalidGroupEntry': (v) =>
    `تخزّن هذه القناة مدخل مجموعة ليس كائنًا: ${v?.['repositories'] ?? ''}. ترفض الخدمة الخلفية كل حفظ أثناء وجوده، ولا يحتوي النموذج على صف له. أصلح ذلك المدخل أو أزله في settings.json، ثم أعد تحميل القناة.`,
  'channels.editor.validation.invalidOption':
    'أزل القيم غير الموجودة في القائمة المسموح بها.',
  'channels.editor.validation.requiresUserScope':
    'اختر «حسب المستخدم» لعزل المحادثات أو عطّل «المهام المسماة».',
  'channels.editor.validation.requiresBoundDeliveryForActions':
    'فعّل «التسليم إلى الجلسات المرتبطة بـ PR» أو أزل قوالب الإجراءات.',
  'channels.editor.validation.requiresBoundDeliveryForWatchGate':
    'فعّل "التسليم إلى الجلسات المرتبطة بـ PR" لتطلّب مراقبة نشطة.',
  'channels.editor.validation.repoFilterRequired':
    'أدرج مستودعًا واحدًا على الأقل، أو اضبط مرشح المستودعات على متوقف.',
  'channels.editor.validation.number': 'أدخل رقمًا صالحًا.',
  'channels.editor.validation.outOfRange': (v) => {
    const lower =
      v?.['minInclusive'] !== undefined
        ? `على الأقل ${v['minInclusive']}`
        : v?.['min'] !== undefined
          ? `أكبر من ${v['min']}`
          : undefined;
    if (lower !== undefined && v?.['max'] !== undefined) {
      return `أدخل رقمًا ${lower} وبحد أقصى ${v['max']}.`;
    }
    if (v?.['max'] !== undefined) return `أدخل رقمًا بحد أقصى ${v['max']}.`;
    return `أدخل رقمًا ${lower ?? 'أكبر من 0'}.`;
  },
  'channels.editor.validation.policy': 'اختر سياسة وصول.',
  'channels.editor.saveError': 'لم تُحفظ التغييرات',
  'channels.editor.reloadLatest': 'إعادة تحميل الأحدث',
  'channels.editor.cancel': 'إلغاء',
  'channels.editor.save': 'حفظ',
  'localControl.open': 'الوصول عبر الجوال',
  'localControl.expires': (v) =>
    `رمز QR لمرة واحدة · ينتهي خلال ${v?.['seconds'] ?? ''} ث · يتحدث تلقائيًا`,
  'localControl.expired': 'انتهت صلاحية رمز QR. جارٍ جلب رمز جديد…',
  'localControl.retry': 'إعادة المحاولة',
  'localControl.noNetwork':
    'لا يتوفر عنوان شبكة محلية. افتح Web Shell عبر عنوان يستطيع هاتفك الوصول إليه.',
  'localControl.securePairing':
    'امسح لمنح الوصول حتى إعادة تشغيل هذه الخدمة الخلفية.',
  'localControl.insecurePairing':
    'امسح لمنح الوصول حتى إعادة تشغيل هذه الخدمة الخلفية. حركة البيانات غير مشفرة؛ استخدم شبكة موثوقة.',
  'localControl.securePairingDynamic':
    'امسح لمنح الوصول إلى هذه الخدمة الخلفية. يبقى الجهاز الماسح مسجل الدخول حتى إعادة تشغيل الخدمة الخلفية أو إغلاق علامة تبويب ذلك الجهاز.',
  'localControl.insecurePairingDynamic':
    'امسح لمنح الوصول إلى هذه الخدمة الخلفية. يبقى الجهاز الماسح مسجل الدخول حتى إعادة تشغيل الخدمة الخلفية أو إغلاق علامة تبويب ذلك الجهاز. حركة البيانات غير مشفرة؛ استخدم شبكة موثوقة.',
  'localControl.disabledHint':
    'التحكم المحلي متوقف. فعّله من الإعدادات لإقران هاتف على الشبكة نفسها.',
  'localControl.openSettings': 'فتح الإعدادات',
  'localControl.guide': 'إعداد HTTPS والإضافة إلى الشاشة الرئيسية',
  'welcome.changeModel': '(/model للتغيير)',
  'welcome.defaultModel': 'نموذج غير معروف',
  'welcome.exitShellForSuggestion':
    'اخرج من وضع سطر الأوامر لاستخدام مهمة مقترحة.',
  'welcome.modeHint': 'Shift+Tab أو /approval-mode',
  'welcome.placeholder': 'صِف المهمة أو استخدم @ للإشارة إلى ملف',
  'welcome.prompt': 'ما الذي تود فعله؟',
  'welcome.taskSuggestions': 'اقتراحات المهام',
  'welcome.explore': 'استكشف المشروع',
  'welcome.explorePrompt':
    'اشرح هدف المشروع ودور ملفاته الرئيسية دون تعديل أي ملف.',
  'welcome.run': 'طريقة التشغيل',
  'welcome.runPrompt':
    'راجع وثائق المشروع وإعداداته واشرح كيفية تشغيله محليًا دون تنفيذ أوامر أو تعديل ملفات.',
  'welcome.titlePrefix': 'مرحبًا بك في',
  'welcome.tipLabel': 'نصائح:',

  // Activity messages (from components/sidebar/activity-messages.ts)
  'activity.title': 'النشاط',
  'activity.open': 'عرض النشاط',
  'activity.close': 'إغلاق عرض النشاط',
  'activity.options': 'خيارات النشاط',
  'activity.display': 'العرض',
  'activity.priority': 'الأولوية',
  'activity.priorityOption': 'قسم الأولوية',
  'activity.pinned': 'المثبتة',
  'activity.scheduled': 'المهام المجدولة',
  'activity.reset': 'إعادة تعيين خيارات العرض',
  'activity.clearRead': 'مسح الدردشات المقروءة',
  'activity.markRead': 'تحديد الكل كمقروء',
  'activity.archive': 'أرشفة الدردشات',
  'activity.archiveTitle': 'أرشفة المحادثات؟',
  'activity.archiveDescription': (v) =>
    `أرشفة ${arPlural(v?.['count'], '0 محادثات أولوية', 'محادثة أولوية واحدة', 'محادثتي أولوية', `${v?.['count']} محادثات أولوية`, `${v?.['count']} محادثة أولوية`, `${v?.['count']} محادثة أولوية`)}. لا تُشمَل المحادثات الأخيرة والمثبتة بشكل منفصل.`,
  'activity.archiveRunning':
    'سيتوقف العمل الجاري في هذه المحادثات. يستعيد التراجع المحادثات لكنه لا يعيد تشغيل العمل.',
  'activity.confirmArchive': 'أرشفة',
  'activity.confirmStopArchive': 'إيقاف وأرشفة',
  'activity.cancel': 'إلغاء',
  'activity.undo': 'تراجع',
  'activity.result': (v) =>
    `${v?.['succeeded'] ?? 0} نجح · ${v?.['failed'] ?? 0} فشل`,
  'activity.actionFailed':
    'فشل الإجراء. تبقى محادثاتك متاحة؛ يُرجى المحاولة مرة أخرى.',
  'activity.readDone': 'تم تحديد محادثات الأولوية كمقروءة.',
  'activity.loading': 'جارٍ فحص المحادثات…',
  'activity.unavailable': 'بعض المحادثات غير متاحة.',
  'activity.retry': 'إعادة المحاولة',
  'activity.empty': 'لا توجد محادثات تحتاج إلى انتباه.',
  'activity.recentEmpty': 'لا توجد محادثات حديثة.',
  'activity.more': 'إظهار المزيد',
  'activity.previewFailed': 'المعاينة غير متاحة',
  'activity.previewRetry': 'إعادة محاولة المعاينة',
  'activity.previewTooLarge': 'المعاينة غير متاحة: سجل المحادثة كبير جدًا',
  'activity.today': 'اليوم',
  'activity.yesterday': 'أمس',

  // Channel events messages (from components/channels/channel-events-messages.ts)
  'channelEvents.title': 'أحداث القنوات',
  'channelEvents.subtitle':
    'ما فعلته كل قناة: ما قبلته أو تخطته، وما نشرته، وكيف تحركت مهامها، وكيف سارت عمليات الاستطلاع.',
  'channelEvents.refresh': 'تحديث',
  'channelEvents.filterChannel': 'القناة',
  'channelEvents.allChannels': 'جميع القنوات',
  'channelEvents.filterType': 'النوع',
  'channelEvents.filterResult': 'النتيجة',
  'channelEvents.result.all': 'كل النتائج',
  'channelEvents.result.failed': 'فشل',
  'channelEvents.result.filtered': 'تمت التصفية',
  'channelEvents.result.pending': 'قيد الانتظار',
  'channelEvents.result.success': 'نجاح',
  'channelEvents.window': (v) =>
    `تسري تصفية النتائج على الأحداث المحمّلة فقط (حتى ${v?.['limit'] ?? 0} حدث).`,
  'channelEvents.noMatch': 'لا توجد نتائج مطابقة في الأحداث المحمّلة.',
  'channelEvents.truncatedEmpty': 'لا توجد أحداث في النافذة المحمّلة.',
  'channelEvents.hint.sender':
    'قارن معرّف المرسل بقائمة المرسلين المسموح لهم في القناة.',
  'channelEvents.hint.groupSender':
    'قارن معرّف المرسل بقائمة أعضاء المجموعة أو المستودع المسموح لهم.',
  'channelEvents.hint.senderPolicy':
    'تحقق من سياسة المرسلين وقائمة السماح في القناة.',
  'channelEvents.hint.group': 'تحقق من وجود المجموعة في قائمة السماح للقناة.',
  'channelEvents.hint.policy':
    'تحقق من سياسات المجموعات والرسائل المباشرة للقناة.',
  'channelEvents.hint.bindings':
    'تحقق من ارتباطات PR والوصول إلى الجلسات وبيانات اعتماد العامل في الـ daemon.',
  'channelEvents.hint.pairing': 'راجع طلب الاقتران في إعدادات القناة.',
  'channelEvents.hint.pairingPolicy':
    'تحقق من سياسة اقتران المجموعات في القناة؛ وافق على المجموعة في إعدادات القناة أو اذكر الروبوت لبدء الاقتران.',
  'channelEvents.hint.preflight':
    'تحقق من قائمة المرسلين المسموح لهم وسياسة المجموعات ومسارات الرسائل في القناة.',
  'channelEvents.hint.mention': 'اذكر الروبوت باستخدام @ للحصول على رد.',
  'channelEvents.hint.boundWatch':
    'تأكد من أن جلسة review/verify المرتبطة تحتفظ بمراقبة نشطة لهذا الـ PR.',
  'channelEvents.hint.boundTargets':
    'تحقق من الجلسات المرتبطة بـ PR وأدوارها وقوالب الإجراءات والمراقبات النشطة واستثناءات المؤلفين.',
  'channelEvents.hint.commentWatch':
    'إذا كان أحد الجلسات المرتبطة هو من نشر هذا التعليق، فهذا التخطي متوقع؛ وإلا فتحقق من الجلسات المرتبطة بـ PR وإعدادات مراقبة تعليقات PR.',
  'channelEvents.hint.route': 'تحقق من مسارات الرسائل المهيأة للقناة.',
  'channelEvents.hint.github':
    'تحقق من حدود GitHub API وأذونات المستودع وملفات حالة القناة المحلية.',
  'channelEvents.hint.localState':
    'تحقق من مساحة القرص في الـ daemon وملفات حالة القناة المحلية.',
  'channelEvents.hint.deadLetter':
    'تحقق من الجلسة المرتبطة وأخطاء التسليم الأخيرة وسجل dead-letter في القناة.',
  'channelEvents.hint.budget':
    'انتظر تجدد حصة GitHub API ثم تحقق من الاستطلاع التالي.',
  'channelEvents.hint.cursorAgedOut':
    'قم بزيادة تكرار استطلاع هذا المستودع أو قلّل التراكم حتى تُعالج الأحداث قبل انتهاء صلاحية المؤشر.',
  'channelEvents.hint.repoFailed':
    'تحقق من صلاحية الوصول إلى المستودع وإعداده وتفاصيل الخطأ.',
  'channelEvents.hint.ambiguous':
    'تحقق من وجود رد في الوجهة قبل إعادة المحاولة.',
  'channelEvents.typeAll': 'الكل',
  'channelEvents.type.inbound': 'وارد',
  'channelEvents.type.outbound': 'صادر',
  'channelEvents.type.task': 'مهمة',
  'channelEvents.type.poll': 'استطلاع',
  'channelEvents.outcome.accepted': 'مقبول',
  'channelEvents.outcome.skipped': 'متخطّى',
  'channelEvents.outcome.posted': 'منشور',
  'channelEvents.outcome.suppressed': 'مكتوم',
  'channelEvents.outcome.posting': 'جارٍ النشر',
  'channelEvents.outcome.failed': 'فشل',
  'channelEvents.outcome.failed_ambiguous': 'فشل (ربما نُشر)',
  'channelEvents.outcome.repo_failed': 'فشل استطلاع المستودع',
  'channelEvents.outcome.cursor_aged_out': 'انتهت صلاحية المؤشر',
  'channelEvents.outcome.ok': 'سليم',
  'channelEvents.outcome.degraded': 'متدهور',
  'channelEvents.outcome.recovered': 'مُستعاد',
  'channelEvents.outcome.running': 'قيد التشغيل',
  'channelEvents.outcome.delivered': 'مُسلَّم',
  'channelEvents.outcome.retired': 'مُتوقّف',
  'channelEvents.outcome.reply_pending': 'بانتظار الرد',
  'channelEvents.outcome.cancelled': 'ملغى',
  'channelEvents.emptyTitle': 'لا توجد أحداث بعد',
  'channelEvents.emptyDescription':
    'تظهر الأحداث فور استطلاع القناة أو تلقيها رسالة أو نشرها ردًا.',
  'channelEvents.errorTitle': 'تعذر تحميل أحداث القنوات',
  'channelEvents.channelsErrorTitle': 'تعذر تحميل قائمة القنوات',
  'channelEvents.unavailable':
    'تتطلب أحداث القنوات إدارة القنوات في مساحة العمل هذه.',
  'channelEvents.truncated': 'الأحداث الأقدم غير معروضة.',
  'channelEvents.loading': 'جارٍ تحميل الأحداث…',
  'channelEvents.duration': (v) => `${v?.['ms'] ?? 0} مللي ثانية`,
  'channelEvents.notifications': (v) =>
    arPlural(
      v?.['count'],
      '0 إشعارات',
      'إشعار واحد',
      'إشعاران',
      `${v?.['count']} إشعارات`,
      `${v?.['count']} إشعارًا`,
      `${v?.['count']} إشعار`,
    ),
  'channelEvents.moreFiltered': (v) =>
    `${v?.['count'] ?? 0} إضافية مُصفّاة في هذا الاستطلاع`,
  'channelEvents.session': (v) => `الجلسة ${v?.['id'] ?? ''}`,
  'channelEvents.streak': (v) =>
    arPlural(
      v?.['count'],
      '0 فحوصات ربط متتالية',
      'فحص ربط متتالٍ واحد',
      'فحصا ربط متتاليان',
      `${v?.['count']} فحوصات ربط متتالية`,
      `${v?.['count']} فحص ربط متتالي`,
      `${v?.['count']} فحص ربط متتالي`,
    ),
  'channelEvents.sessions': (v) =>
    `${arPlural(v?.['count'], '0 جلسات', 'جلسة واحدة', 'جلستان', `${v?.['count']} جلسات`, `${v?.['count']} جلسة`, `${v?.['count']} جلسة`)} مدرجة`,
  'channelEvents.budget': (v) =>
    `المتبقي من الميزانية ${v?.['remaining'] ?? 0}، الاحتياطي ${v?.['reserve'] ?? 0}`,
  'channelEvents.openTarget': (v) => `فتح ${v?.['target'] ?? ''} على GitHub`,
  'channelEvents.openSession': 'فتح الجلسة',
  'channelEvents.copySenderId': 'نسخ معرّف المرسل',
  'channelEvents.senderIdCopied': 'تم نسخ معرّف المرسل',

  // Managed extensions messages (from components/managed/managed-extension-messages.ts)
  'managed.install.skillsTitle': 'المهارات المُدارة',
  'managed.extensions.title': 'الامتدادات المُدارة',
  'managed.extensions.description':
    'انشر حزمة ثابتة، واختر الإصدارات، ثم طبّقها على جلسة خاملة.',
  'managed.extensions.selectSession': 'اختر مساحة عمل وجلسة لإدارة الامتدادات.',
  'managed.extensions.unsupported': 'امتدادات الحزم غير متاحة لهذا الهدف.',
  'managed.extensions.source': 'مصدر Git أو npm أو دليل أو أرشيف الأصلي',
  'managed.extensions.ref': 'مراجعة المصدر (اختياري)',
  'managed.extensions.target': 'المنصة المستهدفة',
  'managed.extensions.publish': 'نشر الحزمة',
  'managed.extensions.new': 'امتداد جديد',
  'managed.extensions.update': 'تحديث الامتداد المحدد',
  'managed.extensions.apply': 'تطبيق التحديد',
  'managed.extensions.retry': 'إعادة محاولة الطلب الأصلي',
  'managed.extensions.continue': 'متابعة العملية الأصلية',
  'managed.extensions.recover': 'استعادة الإصدار السابق',
  'managed.extensions.settings': 'الإعدادات',
  'managed.extensions.settingsDescription':
    'أدخل المجموعة الكاملة لإعدادات البيئة. لا تُعرض القيم المحفوظة أبدًا.',
  'managed.extensions.addSetting': 'إضافة إعداد',
  'managed.extensions.key': 'متغير البيئة',
  'managed.extensions.value': 'القيمة',
  'managed.extensions.saveSettings': 'حفظ مراجعة الإعدادات',
  'managed.extensions.useSettings': 'استخدام مراجعة الإعدادات المحفوظة',
  'managed.extensions.settingsRevision': 'مراجعة الإعدادات (اختياري)',
  'managed.extensions.installed': 'مثبّت',
  'managed.extensions.pending': 'بانتظار التطبيق',
  'managed.extensions.active': 'نشط',
  'managed.extensions.preparing': 'قيد التحضير',
  'managed.extensions.prepared': 'جاهز للتطبيق',
  'managed.extensions.committed': 'جارٍ التطبيق',
  'managed.extensions.recovery_required': 'الاسترداد محظور',
  'managed.extensions.failed': 'فشل',
  'managed.extensions.empty': 'لا توجد حزم منشورة في مساحة العمل هذه.',
  'managed.extensions.failedRequest':
    'تعذر تأكيد الطلب. حدّث الحالة أو أعد محاولة الطلب الأصلي.',
  'managed.extensions.localPublisher':
    'يلزم وجود خدمة خلفية متصلة لتحضير مصدر أصلي.',
  'managed.install.title': 'تثبيت مهارة أو اتصال MCP',
  'managed.install.description':
    'احفظ إصدارًا في مساحة العمل هذه وطبّقه فقط على الجلسة الخاملة المحددة.',
  'managed.install.kind': 'مصدر التثبيت',
  'managed.install.kind.skill': 'أرشيف مهارة',
  'managed.install.kind.extension': 'أرشيف امتداد',
  'managed.install.kind.mcp': 'تكوين MCP',
  'managed.install.name': 'الاسم (اختياري للأرشيفات)',
  'managed.install.serverName': 'اسم خادم MCP',
  'managed.install.archive': 'أرشيف ZIP أو tar.gz',
  'managed.install.transport': 'النقل',
  'managed.install.command': 'أمر قابل للتنفيذ',
  'managed.install.arguments': 'الوسائط (مصفوفة نصوص JSON)',
  'managed.install.environment': 'البيئة (كائن JSON)',
  'managed.install.url': 'رابط خادم MCP',
  'managed.install.headers': 'الترويسات (كائن JSON)',
  'managed.install.secretHelp':
    'صرّح بأسماء إعدادات الأسرار أدناه. استخدم ${NAME} في الوسائط أو البيئة أو الرابط أو الترويسات؛ وأدخل القيمة فقط في حقل كلمة المرور الخاص بها.',
  'managed.install.secretKeys': 'أسماء إعدادات الأسرار، مفصولة بفواصل',
  'managed.install.workspaceCredentials':
    'يمكن لعمليات التنفيذ المصرح بها في مساحة العمل هذه استخدام بيانات اعتماد خدمة مساحة العمل. لا تُعرض القيم المحفوظة أبدًا.',
  'managed.install.keepSettings':
    'الاحتفاظ بمراجعة الإعدادات المحفوظة المحددة حاليًا',
  'managed.install.updateTarget': 'حزمة جديدة أو هدف تحديث',
  'managed.install.install': 'تثبيت في الجلسة الحالية',
  'managed.install.complete': 'تم التثبيت في الجلسة المحددة.',
  'managed.install.savedNotApplied':
    'التثبيت غير مؤكد. قد تتوفر حزمة محفوظة؛ تحقّق من الطلب الأصلي أو أعد محاولته قبل بدء تثبيت آخر.',
  'managed.install.recoverBeforeEdit':
    'يتطلب تثبيت سابق استردادًا. ألغِ التعديل للعودة إلى التثبيت الأصلي قبل تغيير هذا الاتصال.',
  'managed.install.required.source':
    'اختر الإدخال الأصلي أو أعد إنشاءه للمتابعة. يجب أن يطابق ملخصه الطلب المحفوظ.',
  'managed.install.required.settings':
    'أدخل المجموعة الكاملة لقيم بيانات الاعتماد للمتابعة. لا يُحتفظ بالقيم بعد إعادة التحميل.',
  'managed.install.stage.publish': 'جارٍ حفظ إصدار الحزمة…',
  'managed.install.stage.settings': 'تم حفظ الحزمة؛ جارٍ تحضير الإعدادات…',
  'managed.install.stage.apply':
    'تم حفظ الحزمة؛ جارٍ التطبيق على الجلسة المحددة…',
  'managed.install.reviewAgain': 'مراجعة التحديد الحالي',
  'managed.install.inspect': 'فحص الحزمة',
  'managed.install.packageSource': 'حزمة بإصدارات',
  'managed.install.staticSource': 'لقطة جلسة ثابتة',
  'managed.install.staticHelp':
    'تبقى لقطات المهارات الثابتة دون تغيير. ثبّت مهارة حزمة مؤهلة بشكل منفصل أو أنشئ جلسة جديدة لتغيير اللقطة الأساسية.',
  'managed.install.ownedMcp':
    'ينتمي هذا الاتصال إلى حزمة. عدّل تكوين الحزمة بدلًا من تعريف الخادم المستقل.',
  'managed.install.editMcp': 'تعديل تكوين الاتصال',
  'managed.install.files': 'ملفات الحزمة',
  'managed.install.truncated': 'قائمة الملفات مقتطعة.',
  'managed.install.workflowsNotRun':
    'تحتوي هذه الحزمة على سير عمل لا يشغّله Managed Agent. لا تتأثر المكوّنات الأخرى.',
  'managed.install.review': 'مراجعة الحزمة',
  'managed.install.reviewed':
    'تم تحميل التحديد الحالي. أكّد التثبيت الأصلي مرة أخرى لتطبيق حزمته المحفوظة.',
  'managed.install.invalidInput':
    'تعذر تحضير المصدر. تحقق من الأرشيف وحقول التكوين والإعدادات المصرّح بها.',
  'managed.install.redacted':
    'تُحجب قيم البيئة/الترويسات الحرفية المحفوظة. أدخلها مرة أخرى أو استبدلها بعناصر نائبة للأسرار المصرّح بها قبل المراجعة.',
  'managed.install.createMcp': 'إنشاء اتصال MCP',
  'managed.install.packageEditUnavailable':
    'تعذر فتح هذه الحزمة كاتصال واحد. أدر الامتدادات المركبة من صفحة الامتدادات.',
  'managed.install.replacePackage':
    'يحدّث هذا الحزمة المحددة بأكملها في هذه الجلسة. وتحتفظ الجلسات الأخرى بإصداراتها المحددة.',
  'managed.runtimeSkills.title': 'استيراد من مساحة العمل الحالية',
  'managed.runtimeSkills.description':
    'افحص مهارات المشروع في بيئة التشغيل المحددة، وراجع لقطة غير قابلة للتعديل، ثم ثبّتها صراحةً في هذه الجلسة.',
  'managed.runtimeSkills.scan': 'فحص بيئة التشغيل الحالية',
  'managed.runtimeSkills.empty':
    'لم يتم العثور على مهارات مشروع في بيئة التشغيل الحالية.',
  'managed.runtimeSkills.shadowed': 'مصدر ذو أولوية أدنى',
  'managed.runtimeSkills.incompatible':
    'تستخدم هذه المهارة بيانات وصفية غير مدعومة.',
  'managed.runtimeSkills.failed':
    'تعذر تأكيد مصدر بيئة التشغيل. تحقق من العملية الأصلية؛ وتتطلب المصادر المتغيّرة أو مالكو بيئة التشغيل فحصًا ولقطة جديدين صراحةً.',
  'managed.install.discardDraft':
    'تجاهل المسودة؛ الإبقاء على الإصدارات المحفوظة',
  'managed.install.discarded':
    'تم تجاهل المسودة. تبقى أي مراجعات محفوظة للحزم أو الإعدادات متاحة في مساحة العمل هذه.',
  'restartRecovery.interrupted': 'تمت المقاطعة',
  'restartRecovery.dismiss': 'تجاهل',
  'restartRecovery.circuitBroken':
    'توقف الاستئناف التلقائي بعد تكرار الأعطال. راجع المهمة قبل المتابعة أو التجاهل.',
  'restartRecovery.dismissAll': 'تجاهل الكل',
  'restartRecovery.dismissFailed': 'تعذر التجاهل',
  'restartRecovery.dismissBatchStopped':
    'لا يوجد رد من daemon. قد تكون عمليات التجاهل السابقة قد حُفظت بالفعل؛ حدّث القائمة قبل إعادة المحاولة.',
  'markdownTable.readability.cellDialogTitle': (v) =>
    v?.column ? `قيمة الحقل الحالية · ${v.column}` : 'قيمة الحقل الحالية',
};
