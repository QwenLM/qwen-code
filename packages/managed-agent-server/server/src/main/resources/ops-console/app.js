/* global AbortController, clearInterval, clearTimeout, crypto, document, fetch, navigator, setInterval, setTimeout */
(function () {
  'use strict';

  const API_BASE = '/internal/managed-ops/v1';
  const POLL_MS = 20000;

  const MESSAGES = {
    zh: {
      title: '平台集群运维台 · Fleet Ops',
      authBtn: '凭据配置',
      autoRefreshOn: '自动刷新 20s',
      autoRefreshOff: '自动刷新已暂停',
      refresh: '立即刷新',
      light: '浅色',
      dark: '深色',
      updatedAt: '采集于',
      authTitle: '运维凭据（仅存当前页面内存，绝不写入本地存储）',
      authHint: '若内网代理已自动注入 Authorization 请求头，此处可留空。',
      tokenLabel: 'Operator Bearer Token',
      opIdLabel: 'Operator ID (X-Qwen-Operator-Id)',
      applyAuth: '应用并刷新',
      clearAuth: '清空内存凭据',
      tabs: {
        cluster: '集群总览',
        harness: 'Harness 池',
        recovery: '恢复收件箱',
        tenants: 'Noisy Neighbor Top-N',
        queues: '队列与审计日志',
      },
      kpiSessionsTurns: '活跃会话 / 活跃 Turn',
      kpiRuntimesAcp: '活跃 Runtime / ACP 连接',
      kpiRecovery: '待人工恢复关注项',
      kpiOpsDead: '待办操作 / 渠道死信',
      replicaCard: '控制面副本运行时（Control Plane Replica）',
      metricsCard: 'Micrometer 低基数指标快照',
      timers: '延迟指标 (Timers)',
      countersGauges: '计数与水位 (Counters & Gauges)',
      harnessFleet: 'Hosted Harness 进程池（ma_harness_boot）',
      harnessContracts: '契约代际收敛（ma_harness_contract）',
      relayQueue: '中继请求队列（ma_harness_request）',
      drain: 'Drain 排空',
      undrain: '恢复接单',
      confirmDrain: '确认执行排空',
      confirmUndrain: '确认恢复接单',
      cancel: '取消',
      reasonLabel: '运维原因（必填，写入审计日志）',
      reasonPlaceholder: '例如：节点维护 / 契约升级排空 / 突发流量保护',
      recoveryDist: '按 Provisioner 分布的绑定状态',
      recoveryBindings: '待恢复异常绑定（ma_runtime_binding）',
      storageFences: '物理存储围栏（ma_storage_owner）',
      cleanupRetries: '托管清理重试积压（ma_hosted_cleanup_retry）',
      copyRecoveryCmd: '复制恢复命令',
      loadMore: '加载下一页',
      topTenants: '跨租户资源消耗排行榜（Noisy Neighbor Top-N）',
      cachedBadge: '服务端短缓存命中',
      liveBadge: '实时查询',
      sortLabels: {
        turns: '活跃 Turn',
        runtimes: '活跃 Runtime',
        streams: '活跃流',
        storage: '输出存储',
        retries: '15m 重试',
      },
      throttle: '临时限流',
      unthrottle: '解除限流',
      confirmThrottle: '确认下发限流',
      confirmUnthrottle: '确认解除限流',
      maxTurnsLabel: '并发 Turn 上限',
      durationMinLabel: '有效期（分钟）',
      operationsCard: '异步操作队列（ma_operation）',
      schedulesCard: '定时调度器（ma_schedule）',
      deliveriesCard: '渠道投递与死信（ma_delivery）',
      journalCard: 'Session Journal 打包滞后',
      auditCard: '不可变运维审计日志（ma_ops_audit_log）',
      noData: '暂无记录',
      loading: '加载中…',
      authRequiredHint:
        '需要本机回环运维凭据（403）。请点击右上角「凭据配置」填入 Bearer Token。',
      reasonRequired: '请填写运维原因（将写入不可变审计日志）',
      invalidThrottle: '请输入有效的并发上限（>= 0）与有效期（>= 1 分钟）',
      copiedCmd: '已复制受控恢复命令（inspect / prepare）',
      actionDone: '操作已提交并写入审计日志',
      actionReplayed: '命中幂等重放，状态未重复变更',
    },
    en: {
      title: 'Platform Fleet Ops Console',
      authBtn: 'Credentials',
      autoRefreshOn: 'Auto 20s',
      autoRefreshOff: 'Auto Paused',
      refresh: 'Refresh',
      light: 'Light',
      dark: 'Dark',
      updatedAt: 'Captured',
      authTitle: 'Operator Credentials (in-memory only, never persisted)',
      authHint:
        'Leave blank if an internal SRE proxy injects the Authorization header.',
      tokenLabel: 'Operator Bearer Token',
      opIdLabel: 'Operator ID (X-Qwen-Operator-Id)',
      applyAuth: 'Apply & Refresh',
      clearAuth: 'Clear Memory',
      tabs: {
        cluster: 'Cluster Overview',
        harness: 'Harness Fleet',
        recovery: 'Recovery Inbox',
        tenants: 'Noisy Neighbor Top-N',
        queues: 'Queues & Audit Log',
      },
      kpiSessionsTurns: 'Active Sessions / Turns',
      kpiRuntimesAcp: 'Active Runtimes / ACP',
      kpiRecovery: 'Recovery Attention Items',
      kpiOpsDead: 'Pending Ops / Dead Letters',
      replicaCard: 'Control Plane Replica Runtime',
      metricsCard: 'Micrometer Low-Cardinality Metrics',
      timers: 'Timers',
      countersGauges: 'Counters & Gauges',
      harnessFleet: 'Hosted Harness Fleet (ma_harness_boot)',
      harnessContracts: 'Contract Convergence (ma_harness_contract)',
      relayQueue: 'Relay Request Queue (ma_harness_request)',
      drain: 'Drain',
      undrain: 'Resume',
      confirmDrain: 'Confirm Drain',
      confirmUndrain: 'Confirm Resume',
      cancel: 'Cancel',
      reasonLabel: 'Operational reason (required, audited)',
      reasonPlaceholder:
        'e.g. node maintenance / contract rollout / burst protection',
      recoveryDist: 'Runtime Bindings by Provisioner',
      recoveryBindings: 'Attention Bindings (ma_runtime_binding)',
      storageFences: 'Physical Storage Fences (ma_storage_owner)',
      cleanupRetries: 'Hosted Cleanup Retries (ma_hosted_cleanup_retry)',
      copyRecoveryCmd: 'Copy Recovery CLI',
      loadMore: 'Load More',
      topTenants: 'Cross-Tenant Resource Leaderboard (Noisy Neighbor Top-N)',
      cachedBadge: 'Short Cache Hit',
      liveBadge: 'Live Query',
      sortLabels: {
        turns: 'Active Turns',
        runtimes: 'Active Runtimes',
        streams: 'Active Streams',
        storage: 'Output Storage',
        retries: '15m Retries',
      },
      throttle: 'Throttle',
      unthrottle: 'Lift Throttle',
      confirmThrottle: 'Confirm Throttle',
      confirmUnthrottle: 'Confirm Lift',
      maxTurnsLabel: 'Max Active Turns',
      durationMinLabel: 'Duration (min)',
      operationsCard: 'Async Operations (ma_operation)',
      schedulesCard: 'Scheduler (ma_schedule)',
      deliveriesCard: 'Deliveries & Dead Letters (ma_delivery)',
      journalCard: 'Session Journal Pack Lag',
      auditCard: 'Immutable Operator Audit Log (ma_ops_audit_log)',
      noData: 'No records',
      loading: 'Loading...',
      authRequiredHint:
        'Loopback operator credential required (403). Open Credentials to enter a Bearer token.',
      reasonRequired:
        'Operational reason is required for the immutable audit log.',
      invalidThrottle:
        'Enter valid max active turns (>= 0) and duration (>= 1 min).',
      copiedCmd: 'Copied attested WorkspaceRecoveryCommand instructions.',
      actionDone: 'Action applied and recorded in audit log.',
      actionReplayed: 'Idempotent replay returned existing audit record.',
    },
  };

  const state = {
    lang: 'zh',
    theme: 'dark',
    tab: 'cluster',
    autoRefresh: true,
    token: '',
    operatorId: '',
    sortBy: 'turns',
    loading: false,
    error: null,
    data: {
      cluster: null,
      harness: null,
      recovery: null,
      tenants: null,
      queues: null,
    },
    pendingAction: null, // { kind: 'drain'|'throttle', targetId, targetState }
    submitting: false,
  };

  let inflightController = null;
  let pollTimer = null;
  let toastTimer = null;

  function msg() {
    return MESSAGES[state.lang];
  }

  function esc(val) {
    return String(val == null ? '' : val).replace(
      /[&<>"']/g,
      (ch) =>
        ({
          '&': '&amp;',
          '<': '&lt;',
          '>': '&gt;',
          '"': '&quot;',
          "'": '&#39;',
        })[ch],
    );
  }

  function genIdempotencyKey(prefix) {
    if (
      typeof crypto !== 'undefined' &&
      typeof crypto.randomUUID === 'function'
    ) {
      return prefix + '-' + crypto.randomUUID();
    }
    return (
      prefix +
      '-' +
      Date.now().toString(36) +
      '-' +
      Math.random().toString(36).slice(2, 10)
    );
  }

  function fmtBytes(bytes) {
    const n = Number(bytes || 0);
    if (!Number.isFinite(n) || n <= 0) return '0 B';
    const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
    let idx = 0;
    let val = n;
    while (val >= 1024 && idx < units.length - 1) {
      val /= 1024;
      idx++;
    }
    return (
      (idx === 0 ? val.toFixed(0) : val.toFixed(val >= 10 ? 1 : 2)) +
      ' ' +
      units[idx]
    );
  }

  function fmtDurationMs(ms) {
    const n = Number(ms || 0);
    if (!Number.isFinite(n) || n < 0) return '--';
    const sec = Math.floor(n / 1000);
    const d = Math.floor(sec / 86400);
    const h = Math.floor((sec % 86400) / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = sec % 60;
    if (d > 0) return d + 'd ' + h + 'h';
    if (h > 0) return h + 'h ' + m + 'm';
    if (m > 0) return m + 'm ' + s + 's';
    return s + 's';
  }

  function fmtTime(epochMs) {
    if (!epochMs) return '--';
    const d = new Date(epochMs);
    if (Number.isNaN(d.getTime())) return '--';
    return (
      d.toLocaleTimeString([], { hour12: false }) +
      ' (' +
      d.toISOString().slice(0, 10) +
      ')'
    );
  }

  function fmtMs(val) {
    if (val == null || !Number.isFinite(Number(val))) return '--';
    const n = Number(val);
    return n >= 1000 ? (n / 1000).toFixed(2) + ' s' : n.toFixed(1) + ' ms';
  }

  function showToast(text) {
    const el = document.getElementById('opsToast');
    el.textContent = text;
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('show'), 2800);
  }

  function authHeaders(extra) {
    const headers = Object.assign({ Accept: 'application/json' }, extra || {});
    if (state.token) {
      headers.Authorization = state.token.startsWith('Bearer ')
        ? state.token
        : 'Bearer ' + state.token;
    }
    if (state.operatorId) {
      headers['X-Qwen-Operator-Id'] = state.operatorId;
    }
    return headers;
  }

  async function apiFetch(path, options) {
    const opts = Object.assign({}, options || {});
    opts.headers = authHeaders(opts.headers);
    const res = await fetch(API_BASE + path, opts);
    let payload = null;
    try {
      payload = await res.json();
    } catch {
      payload = null;
    }
    if (!res.ok) {
      const code =
        payload && payload.error && payload.error.code
          ? payload.error.code
          : String(res.status);
      const detail =
        payload && payload.error && payload.error.message
          ? payload.error.message
          : res.statusText;
      const err = new Error(code + ': ' + detail);
      err.status = res.status;
      err.code = code;
      throw err;
    }
    return payload;
  }

  async function loadActiveTab(opts) {
    const appendCursor = opts && opts.appendCursor ? opts.appendCursor : null;
    if (inflightController) {
      inflightController.abort();
    }
    inflightController = new AbortController();
    const signal = inflightController.signal;
    state.loading = true;
    state.error = null;
    renderChrome();

    try {
      if (state.tab === 'cluster') {
        state.data.cluster = await apiFetch('/cluster/summary', { signal });
      } else if (state.tab === 'harness') {
        state.data.harness = await apiFetch('/harness/fleet', { signal });
      } else if (state.tab === 'recovery') {
        const qs = appendCursor
          ? '?cursor=' + encodeURIComponent(appendCursor)
          : '';
        const next = await apiFetch('/recovery/inbox' + qs, { signal });
        if (appendCursor && state.data.recovery) {
          state.data.recovery = Object.assign({}, next, {
            bindings: state.data.recovery.bindings.concat(next.bindings || []),
          });
        } else {
          state.data.recovery = next;
        }
      } else if (state.tab === 'tenants') {
        state.data.tenants = await apiFetch(
          '/tenants/top?sortBy=' +
            encodeURIComponent(state.sortBy) +
            '&limit=20',
          { signal },
        );
      } else if (state.tab === 'queues') {
        state.data.queues = await apiFetch('/queues/summary', { signal });
      }
    } catch (err) {
      if (err && err.name === 'AbortError') return;
      state.error =
        err && err.status === 403
          ? msg().authRequiredHint
          : err && err.message
            ? err.message
            : String(err);
      if (err && err.status === 403) {
        document.getElementById('authPanel').hidden = false;
      }
    } finally {
      state.loading = false;
      render();
    }
  }

  function renderChrome() {
    const m = msg();
    document.documentElement.setAttribute('data-theme', state.theme);
    document.documentElement.setAttribute(
      'lang',
      state.lang === 'zh' ? 'zh-CN' : 'en',
    );
    document.getElementById('appTitle').textContent = m.title;
    document.getElementById('authToggleBtn').textContent = m.authBtn;
    const autoBtn = document.getElementById('autoRefreshBtn');
    autoBtn.textContent = state.autoRefresh
      ? m.autoRefreshOn
      : m.autoRefreshOff;
    autoBtn.setAttribute('aria-pressed', String(state.autoRefresh));
    document.getElementById('refreshBtn').textContent = m.refresh;
    document.getElementById('langToggleBtn').textContent =
      state.lang === 'zh' ? 'EN' : '中文';
    document.getElementById('themeToggleBtn').textContent =
      state.theme === 'dark' ? m.light : m.dark;
    document.getElementById('authPanelTitle').textContent = m.authTitle;
    document.getElementById('authPanelHint').textContent = m.authHint;
    document.getElementById('tokenLabel').textContent = m.tokenLabel;
    document.getElementById('operatorIdLabel').textContent = m.opIdLabel;
    document.getElementById('applyAuthBtn').textContent = m.applyAuth;
    document.getElementById('clearAuthBtn').textContent = m.clearAuth;

    const tabIds = {
      cluster: 'tabCluster',
      harness: 'tabHarness',
      recovery: 'tabRecovery',
      tenants: 'tabTenants',
      queues: 'tabQueues',
    };
    const recCount =
      state.data.cluster && state.data.cluster.store
        ? state.data.cluster.store.recoveryAttentionCount
        : state.data.recovery && state.data.recovery.bindings
          ? state.data.recovery.bindings.length
          : 0;

    Object.keys(tabIds).forEach((key) => {
      const btn = document.getElementById(tabIds[key]);
      const active = state.tab === key;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-selected', String(active));
      if (key === 'recovery' && recCount > 0) {
        btn.innerHTML =
          esc(m.tabs[key]) +
          ' <span class="ops-tab-badge mono">' +
          esc(recCount) +
          '</span>';
      } else {
        btn.textContent = m.tabs[key];
      }
    });

    const activeData = state.data[state.tab];
    const cap =
      activeData && activeData.capturedAt
        ? m.updatedAt + ' ' + fmtTime(activeData.capturedAt)
        : '--';
    document.getElementById('capturedAtLabel').textContent = cap;

    const errBanner = document.getElementById('errorBanner');
    if (state.error) {
      errBanner.textContent = state.error;
      errBanner.hidden = false;
    } else {
      errBanner.hidden = true;
    }
  }

  function renderCluster(d) {
    const m = msg();
    if (!d)
      return (
        '<div class="ops-empty">' +
        esc(state.loading ? m.loading : m.noData) +
        '</div>'
      );
    const st = d.store || {};
    const rep = d.replica || {};
    const metrics = d.metrics || {};
    const heapPct =
      rep.heapMaxBytes > 0
        ? Math.min(
            100,
            Math.round((rep.heapUsedBytes / rep.heapMaxBytes) * 100),
          )
        : 0;

    const timerRows = Object.entries(metrics.timers || {})
      .map(
        ([name, t]) => `
      <tr>
        <td class="mono">${esc(name)}</td>
        <td class="mono">${esc(t.count)}</td>
        <td class="mono">${esc(fmtMs(t.meanMs))}</td>
        <td class="mono">${esc(fmtMs(t.p95Ms))}</td>
        <td class="mono">${esc(fmtMs(t.maxMs))}</td>
      </tr>
    `,
      )
      .join('');

    const cgRows = Object.entries(metrics.counters || {})
      .map(
        ([k, v]) => `
      <tr><td class="mono">${esc(k)}</td><td><span class="ops-pill ops-pill-muted">COUNTER</span></td><td class="mono">${esc(v)}</td></tr>
    `,
      )
      .concat(
        Object.entries(metrics.gauges || {}).map(
          ([k, v]) => `
      <tr><td class="mono">${esc(k)}</td><td><span class="ops-pill ops-pill-info">GAUGE</span></td><td class="mono">${esc(v)}</td></tr>
    `,
        ),
      )
      .join('');

    return `
      <div class="ops-grid-4">
        <div class="ops-kpi" data-ops-kpi="sessions-turns">
          <div class="ops-kpi-val mono">${esc(st.activeSessions || 0)} / ${esc(st.activeTurns || 0)}</div>
          <div class="ops-kpi-label">${esc(m.kpiSessionsTurns)}</div>
        </div>
        <div class="ops-kpi" data-ops-kpi="runtimes-acp">
          <div class="ops-kpi-val mono">${esc(st.activeRuntimes || 0)} / ${esc(st.activeAcpConnections || 0)}</div>
          <div class="ops-kpi-label">${esc(m.kpiRuntimesAcp)}</div>
        </div>
        <div class="ops-kpi" data-ops-kpi="recovery">
          <div class="ops-kpi-val mono ${st.recoveryAttentionCount > 0 ? 'ops-text-err' : 'ops-text-ok'}">${esc(st.recoveryAttentionCount || 0)}</div>
          <div class="ops-kpi-label">${esc(m.kpiRecovery)}</div>
        </div>
        <div class="ops-kpi" data-ops-kpi="ops-dead">
          <div class="ops-kpi-val mono">${esc(st.pendingOperations || 0)} / ${esc(st.deadLetterDeliveries || 0)}</div>
          <div class="ops-kpi-label">${esc(m.kpiOpsDead)}</div>
        </div>
      </div>

      <div class="ops-grid-2">
        <section class="ops-card">
          <div class="ops-card-head">
            <span class="ops-card-title">${esc(m.replicaCard)}</span>
            <span class="ops-pill ops-pill-ok">UP · v${esc(rep.serverVersion || 'dev')}</span>
          </div>
          <div class="ops-row"><span class="ops-row-label">Uptime / CPUs</span><span class="ops-row-val mono">${esc(fmtDurationMs(rep.uptimeMs))} · ${esc(rep.availableProcessors || 0)} cores</span></div>
          <div class="ops-row"><span class="ops-row-label">JVM Heap</span><span class="ops-row-val mono">${esc(fmtBytes(rep.heapUsedBytes))} / ${esc(fmtBytes(rep.heapMaxBytes))} (${heapPct}%)</span></div>
          <progress class="ops-progress ${heapPct >= 85 ? 'err' : heapPct >= 70 ? 'warn' : ''}" value="${heapPct}" max="100" aria-label="JVM Heap Usage">${heapPct}%</progress>
          <div class="ops-row"><span class="ops-row-label">Local SSE Sessions</span><span class="ops-row-val mono">${esc(rep.localSubscribedSseSessions || 0)}</span></div>
          <div class="ops-row"><span class="ops-row-label">Runtime Provisioner</span><span class="ops-row-val mono">${esc(rep.runtimeProvisioner || 'none')} · harness=${esc(String(Boolean(rep.harnessEnabled)))}</span></div>
          <div class="ops-row"><span class="ops-row-label">Draining Harnesses / Throttled Tenants</span><span class="ops-row-val mono">${esc(st.drainingHarnesses || 0)} / ${esc(st.activeTenantThrottles || 0)}</span></div>
          <div class="ops-row"><span class="ops-row-label">Event Transport / Retry Buffer</span><span class="ops-row-val mono">enabled=${esc(String(Boolean(rep.eventTransportEnabled)))} · cap=${esc(rep.eventTransportRetryBufferCapacity || 0)}</span></div>
        </section>

        <section class="ops-card">
          <div class="ops-card-head">
            <span class="ops-card-title">${esc(m.countersGauges)}</span>
            <span class="ops-pill ${metrics.available ? 'ops-pill-ok' : 'ops-pill-muted'}">${metrics.available ? 'Micrometer OK' : 'Unavailable'}</span>
          </div>
          <div class="ops-table-wrap">
            <table class="ops-table">
              <thead><tr><th>Metric</th><th>Kind</th><th>Value</th></tr></thead>
              <tbody>${cgRows || '<tr><td colspan="3" class="ops-empty">' + esc(m.noData) + '</td></tr>'}</tbody>
            </table>
          </div>
        </section>
      </div>

      <section class="ops-card">
        <div class="ops-card-head">
          <span class="ops-card-title">${esc(m.metricsCard)} · ${esc(m.timers)}</span>
        </div>
        <div class="ops-table-wrap">
          <table class="ops-table">
            <thead><tr><th>Timer</th><th>Count</th><th>Mean</th><th>P95</th><th>Max</th></tr></thead>
            <tbody>${timerRows || '<tr><td colspan="5" class="ops-empty">' + esc(m.noData) + '</td></tr>'}</tbody>
          </table>
        </div>
      </section>
    `;
  }

  function renderHarness(d) {
    const m = msg();
    if (!d)
      return (
        '<div class="ops-empty">' +
        esc(state.loading ? m.loading : m.noData) +
        '</div>'
      );
    const q = d.requestQueue || {};
    const instances = d.instances || [];
    const contracts = d.contracts || [];

    const instRows = instances
      .map((h) => {
        const pending =
          state.pendingAction &&
          state.pendingAction.kind === 'drain' &&
          state.pendingAction.targetId === h.instanceId;
        const nextDraining = !h.draining;
        return `
        <tr data-ops-harness="${esc(h.instanceId)}">
          <td class="mono">
            <strong>${esc(h.instanceId)}</strong>
            ${h.draining ? ' <span class="ops-pill ops-pill-warn">DRAINING</span>' : ''}
            ${h.drainReason ? '<div class="ops-note">' + esc(h.drainReason) + '</div>' : ''}
          </td>
          <td class="mono">${esc(h.bootId)}</td>
          <td class="mono">
            <span class="ops-pill ${h.leaseAlive ? 'ops-pill-ok' : 'ops-pill-err'}">${h.leaseAlive ? 'ALIVE' : 'EXPIRED'} · ${esc(h.leaseRemainingSeconds)}s</span>
          </td>
          <td class="mono">${esc(h.heldSessionCount)}</td>
          <td class="mono">${esc(h.pendingRequestCount)} / ${esc(h.deliveredRequestCount)} / ${esc(h.expiredRequestCount)}</td>
          <td>
            <button type="button" class="ops-btn ops-btn-xs ${h.draining ? '' : 'ops-btn-warn'}" data-ask-drain="${esc(h.instanceId)}" data-next-draining="${nextDraining}">
              ${esc(h.draining ? m.undrain : m.drain)}
            </button>
            ${
              pending
                ? `
              <div class="ops-inline-panel" data-confirm-panel="drain">
                <label class="ops-field ops-field-grow">
                  <span>${esc(m.reasonLabel)}</span>
                  <input type="text" id="drainReasonInput" placeholder="${esc(m.reasonPlaceholder)}" />
                </label>
                <button type="button" class="ops-btn ops-btn-xs ops-btn-danger" data-submit-drain="${esc(h.instanceId)}" data-next-draining="${nextDraining}" ${state.submitting ? 'disabled' : ''}>
                  ${esc(nextDraining ? m.confirmDrain : m.confirmUndrain)}
                </button>
                <button type="button" class="ops-btn ops-btn-xs" data-cancel-action="1">${esc(m.cancel)}</button>
              </div>
            `
                : ''
            }
          </td>
        </tr>
      `;
      })
      .join('');

    const contractRows = contracts
      .map(
        (c) => `
      <tr>
        <td class="mono">${esc(c.generation)}</td>
        <td class="mono">${esc((c.contractHash || '').slice(0, 16))}…</td>
        <td class="mono">${esc((c.capabilityDigest || '').slice(0, 16))}…</td>
        <td><span class="ops-pill ${c.leaseAlive ? 'ops-pill-ok' : 'ops-pill-warn'}">${c.leaseAlive ? 'ALIVE' : 'STALE'}</span></td>
        <td class="mono">${esc(fmtTime(c.updatedAt))}</td>
      </tr>
    `,
      )
      .join('');

    return `
      <div class="ops-grid-4">
        <div class="ops-kpi"><div class="ops-kpi-val mono">${esc(instances.length)}</div><div class="ops-kpi-label">Harness Instances</div></div>
        <div class="ops-kpi"><div class="ops-kpi-val mono">${esc(q.pending || 0)}</div><div class="ops-kpi-label">${esc(m.relayQueue)} · PENDING</div></div>
        <div class="ops-kpi"><div class="ops-kpi-val mono">${esc(q.delivered || 0)}</div><div class="ops-kpi-label">${esc(m.relayQueue)} · DELIVERED</div></div>
        <div class="ops-kpi"><div class="ops-kpi-val mono ${q.expired > 0 ? 'ops-text-warn' : ''}">${esc(q.expired || 0)}</div><div class="ops-kpi-label">${esc(m.relayQueue)} · EXPIRED</div></div>
      </div>

      <section class="ops-card">
        <div class="ops-card-head"><span class="ops-card-title">${esc(m.harnessFleet)}</span></div>
        <div class="ops-table-wrap">
          <table class="ops-table">
            <thead><tr><th>Instance</th><th>Boot ID</th><th>Lease</th><th>Held Sessions</th><th>Pending / Delivered / Expired</th><th>Control</th></tr></thead>
            <tbody>${instRows || '<tr><td colspan="6" class="ops-empty">' + esc(m.noData) + '</td></tr>'}</tbody>
          </table>
        </div>
      </section>

      <section class="ops-card">
        <div class="ops-card-head"><span class="ops-card-title">${esc(m.harnessContracts)}</span></div>
        <div class="ops-table-wrap">
          <table class="ops-table">
            <thead><tr><th>Generation</th><th>Contract Hash</th><th>Capability Digest</th><th>Lease</th><th>Updated</th></tr></thead>
            <tbody>${contractRows || '<tr><td colspan="5" class="ops-empty">' + esc(m.noData) + '</td></tr>'}</tbody>
          </table>
        </div>
      </section>
    `;
  }

  function renderRecovery(d) {
    const m = msg();
    if (!d)
      return (
        '<div class="ops-empty">' +
        esc(state.loading ? m.loading : m.noData) +
        '</div>'
      );
    const dist = d.bindingCountsByProvisioner || {};
    const bindings = d.bindings || [];
    const fences = d.storageFences || [];
    const retries = d.cleanupRetries || [];

    const distHtml =
      Object.keys(dist).length === 0
        ? '<div class="ops-note">' + esc(m.noData) + '</div>'
        : Object.entries(dist)
            .map(([prov, counts]) => {
              const pills = Object.entries(counts || {})
                .map(([st, cnt]) => {
                  const cls =
                    st === 'RECOVERY_BLOCKED' ||
                    st === 'LOST' ||
                    st === 'OPERATOR_RECOVERY'
                      ? 'ops-pill-err'
                      : st === 'READY'
                        ? 'ops-pill-ok'
                        : 'ops-pill-muted';
                  return (
                    '<span class="ops-pill ' +
                    cls +
                    ' mono">' +
                    esc(st) +
                    ': ' +
                    esc(cnt) +
                    '</span>'
                  );
                })
                .join(' ');
              return (
                '<div class="ops-row"><span class="ops-row-label mono">' +
                esc(prov) +
                '</span><span class="ops-row-val">' +
                pills +
                '</span></div>'
              );
            })
            .join('');

    const bindRows = bindings
      .map((b) => {
        const cli =
          'operator-recovery inspect ' +
          b.bindingId +
          ' ' +
          b.runtimeGeneration;
        return `
        <tr data-ops-binding="${esc(b.bindingId)}">
          <td class="mono">${esc(b.bindingId)}</td>
          <td class="mono">${esc(b.tenantId)} / ${esc(b.workspaceId)}</td>
          <td class="mono">${esc(b.provisionerKind)} (gen ${esc(b.runtimeGeneration)})</td>
          <td><span class="ops-pill ops-pill-err">${esc(b.bindingState)}</span></td>
          <td class="mono">${esc(b.storageId || '--')}</td>
          <td class="mono">${esc(fmtTime(b.lastActiveAt))}</td>
          <td><button type="button" class="ops-btn ops-btn-xs" data-copy-cmd="${esc(cli)}">${esc(m.copyRecoveryCmd)}</button></td>
        </tr>
      `;
      })
      .join('');

    const fenceRows = fences
      .map(
        (f) => `
      <tr>
        <td class="mono">${esc(f.tenantId)}</td>
        <td class="mono">${esc(f.storageId)}</td>
        <td class="mono">${esc(f.storageKind)}</td>
        <td><span class="ops-pill ops-pill-warn">${esc(f.mountState)}</span></td>
        <td class="mono">${esc(f.maintenanceId || '--')}</td>
        <td class="mono">${esc(f.memberCount)}</td>
      </tr>
    `,
      )
      .join('');

    const retryRows = retries
      .map(
        (r) => `
      <tr>
        <td class="mono">${esc(r.tenantId)}</td>
        <td class="mono">${esc(r.sessionId)}</td>
        <td class="mono">${esc(r.ownerRef)}</td>
        <td class="mono"><span class="ops-pill ops-pill-err">${esc(r.failureCount)}</span></td>
        <td class="mono">${esc(fmtTime(r.updatedAt))}</td>
      </tr>
    `,
      )
      .join('');

    return `
      <section class="ops-card">
        <div class="ops-card-head"><span class="ops-card-title">${esc(m.recoveryDist)}</span></div>
        ${distHtml}
      </section>

      <section class="ops-card">
        <div class="ops-card-head">
          <span class="ops-card-title">${esc(m.recoveryBindings)}</span>
          ${d.nextCursor ? '<button type="button" class="ops-btn ops-btn-xs" data-load-more-recovery="' + esc(d.nextCursor) + '">' + esc(m.loadMore) + '</button>' : ''}
        </div>
        <div class="ops-table-wrap">
          <table class="ops-table">
            <thead><tr><th>Binding ID</th><th>Tenant / Workspace</th><th>Provisioner</th><th>State</th><th>Storage ID</th><th>Last Active</th><th>Attested CLI</th></tr></thead>
            <tbody>${bindRows || '<tr><td colspan="7" class="ops-empty">' + esc(m.noData) + '</td></tr>'}</tbody>
          </table>
        </div>
      </section>

      <div class="ops-grid-2">
        <section class="ops-card">
          <div class="ops-card-head"><span class="ops-card-title">${esc(m.storageFences)}</span></div>
          <div class="ops-table-wrap">
            <table class="ops-table">
              <thead><tr><th>Tenant</th><th>Storage ID</th><th>Kind</th><th>Mount State</th><th>Maintenance ID</th><th>Members</th></tr></thead>
              <tbody>${fenceRows || '<tr><td colspan="6" class="ops-empty">' + esc(m.noData) + '</td></tr>'}</tbody>
            </table>
          </div>
        </section>

        <section class="ops-card">
          <div class="ops-card-head"><span class="ops-card-title">${esc(m.cleanupRetries)}</span></div>
          <div class="ops-table-wrap">
            <table class="ops-table">
              <thead><tr><th>Tenant</th><th>Session ID</th><th>Owner Ref</th><th>Failures</th><th>Updated</th></tr></thead>
              <tbody>${retryRows || '<tr><td colspan="5" class="ops-empty">' + esc(m.noData) + '</td></tr>'}</tbody>
            </table>
          </div>
        </section>
      </div>
    `;
  }

  function renderTenants(d) {
    const m = msg();
    if (!d)
      return (
        '<div class="ops-empty">' +
        esc(state.loading ? m.loading : m.noData) +
        '</div>'
      );
    const items = d.items || [];
    const sorts = ['turns', 'runtimes', 'streams', 'storage', 'retries'];

    const rows = items
      .map((t) => {
        const pending =
          state.pendingAction &&
          state.pendingAction.kind === 'throttle' &&
          state.pendingAction.targetId === t.tenantId;
        const lifting = pending && state.pendingAction.targetState === 'lift';
        return `
        <tr data-ops-tenant="${esc(t.tenantId)}">
          <td class="mono">
            <strong>${esc(t.tenantId)}</strong>
            ${t.throttled ? ' <span class="ops-pill ops-pill-err">THROTTLED · max ' + esc(t.throttleMaxActiveTurns) + '</span>' : ''}
          </td>
          <td class="mono">${esc(t.activeTurns)}</td>
          <td class="mono">${esc(t.activeRuntimes)}</td>
          <td class="mono">${esc(t.activeStreams)}</td>
          <td class="mono">${esc(fmtBytes(t.outputCaptureBytes))}</td>
          <td class="mono ${t.dispatchRetries15m >= 20 ? 'ops-text-err ops-text-strong' : ''}">${esc(t.dispatchRetries15m)}</td>
          <td>
            <button type="button" class="ops-btn ops-btn-xs ${t.throttled ? '' : 'ops-btn-danger'}" data-ask-throttle="${esc(t.tenantId)}" data-throttle-mode="${t.throttled ? 'lift' : 'apply'}">
              ${esc(t.throttled ? m.unthrottle : m.throttle)}
            </button>
            ${
              pending
                ? `
              <div class="ops-inline-panel" data-confirm-panel="throttle">
                ${
                  lifting
                    ? ''
                    : `
                  <label class="ops-field ops-field-sm">
                    <span>${esc(m.maxTurnsLabel)}</span>
                    <input type="number" id="throttleMaxTurnsInput" min="0" value="5" />
                  </label>
                  <label class="ops-field ops-field-sm">
                    <span>${esc(m.durationMinLabel)}</span>
                    <input type="number" id="throttleDurationInput" min="1" value="30" />
                  </label>
                `
                }
                <label class="ops-field ops-field-grow">
                  <span>${esc(m.reasonLabel)}</span>
                  <input type="text" id="throttleReasonInput" placeholder="${esc(m.reasonPlaceholder)}" />
                </label>
                <button type="button" class="ops-btn ops-btn-xs ops-btn-danger" data-submit-throttle="${esc(t.tenantId)}" data-throttle-mode="${lifting ? 'lift' : 'apply'}" ${state.submitting ? 'disabled' : ''}>
                  ${esc(lifting ? m.confirmUnthrottle : m.confirmThrottle)}
                </button>
                <button type="button" class="ops-btn ops-btn-xs" data-cancel-action="1">${esc(m.cancel)}</button>
              </div>
            `
                : ''
            }
          </td>
        </tr>
      `;
      })
      .join('');

    return `
      <section class="ops-card">
        <div class="ops-card-head">
          <span class="ops-card-title">${esc(m.topTenants)}</span>
          <span class="ops-pill ${d.cached ? 'ops-pill-info' : 'ops-pill-ok'}">${esc(d.cached ? m.cachedBadge : m.liveBadge)}</span>
        </div>
        <div class="ops-chips">
          ${sorts.map((k) => '<button type="button" class="ops-chip ' + (state.sortBy === k ? 'active' : '') + '" data-sort-by="' + k + '">' + esc(m.sortLabels[k]) + '</button>').join('')}
        </div>
        <div class="ops-table-wrap">
          <table class="ops-table">
            <thead><tr><th>Tenant ID</th><th>Active Turns</th><th>Runtimes</th><th>Streams</th><th>Output Storage</th><th>15m Retries</th><th>Mitigation</th></tr></thead>
            <tbody>${rows || '<tr><td colspan="7" class="ops-empty">' + esc(m.noData) + '</td></tr>'}</tbody>
          </table>
        </div>
      </section>
    `;
  }

  function renderQueues(d) {
    const m = msg();
    if (!d)
      return (
        '<div class="ops-empty">' +
        esc(state.loading ? m.loading : m.noData) +
        '</div>'
      );
    const ops = d.operations || {};
    const sch = d.schedules || {};
    const del = d.deliveries || {};
    const jnl = d.journal || {};
    const audits = d.recentAuditLogs || [];

    const kvRows = (obj) => {
      const entries = Object.entries(obj || {});
      if (entries.length === 0)
        return '<div class="ops-note">' + esc(m.noData) + '</div>';
      return entries
        .map(
          ([k, v]) =>
            '<div class="ops-row"><span class="ops-row-label mono">' +
            esc(k) +
            '</span><span class="ops-row-val mono">' +
            esc(v) +
            '</span></div>',
        )
        .join('');
    };

    const auditRows = audits
      .map(
        (a) => `
      <tr data-ops-audit="${esc(a.auditId)}">
        <td class="mono">${esc(fmtTime(a.createdAt))}</td>
        <td class="mono">${esc(a.operatorPrincipal)}</td>
        <td><span class="ops-pill ops-pill-purple mono">${esc(a.actionKind)}</span></td>
        <td class="mono">${esc(a.targetScope)}:${esc(a.targetId)}</td>
        <td>${esc(a.reason)}</td>
        <td><span class="ops-pill ops-pill-ok">${esc(a.outcome)}</span></td>
      </tr>
    `,
      )
      .join('');

    return `
      <div class="ops-grid-2">
        <section class="ops-card">
          <div class="ops-card-head">
            <span class="ops-card-title">${esc(m.operationsCard)}</span>
            <span class="ops-pill ${ops.expiredLeaseTotal > 0 ? 'ops-pill-err' : 'ops-pill-ok'} mono">pending=${esc(ops.pendingTotal || 0)} · expired=${esc(ops.expiredLeaseTotal || 0)}</span>
          </div>
          ${kvRows(ops.byState)}
          <div class="ops-note">Pending by Kind</div>
          ${kvRows(ops.pendingByKind)}
        </section>

        <section class="ops-card">
          <div class="ops-card-head"><span class="ops-card-title">${esc(m.schedulesCard)}</span></div>
          <div class="ops-row"><span class="ops-row-label">Active / Paused / Blocked</span><span class="ops-row-val mono">${esc(sch.active || 0)} / ${esc(sch.paused || 0)} / ${esc(sch.blocked || 0)}</span></div>
          <div class="ops-row"><span class="ops-row-label">Due / Max Slots Per Tick</span><span class="ops-row-val mono">${esc(sch.due || 0)} / ${esc(sch.maxSlotsPerTick || 0)}</span></div>
          <div class="ops-row"><span class="ops-row-label">Failed Occurrences (24h)</span><span class="ops-row-val mono">${esc(sch.failedOccurrences24h || 0)}</span></div>
          <div class="ops-card-head ops-head-gap"><span class="ops-card-title">${esc(m.deliveriesCard)}</span></div>
          <div class="ops-row"><span class="ops-row-label">Pending / Dead Letter</span><span class="ops-row-val mono">${esc(del.pending || 0)} / ${esc(del.deadLetter || 0)}</span></div>
          ${kvRows(del.deadLetterByKind)}
          <div class="ops-card-head ops-head-gap"><span class="ops-card-title">${esc(m.journalCard)}</span></div>
          <div class="ops-row"><span class="ops-row-label">Pack Lag Sessions / Max Revisions</span><span class="ops-row-val mono">${esc(jnl.packLagSessions || 0)} / ${esc(jnl.maxPackLagRevisions || 0)}</span></div>
        </section>
      </div>

      <section class="ops-card">
        <div class="ops-card-head"><span class="ops-card-title">${esc(m.auditCard)}</span></div>
        <div class="ops-table-wrap">
          <table class="ops-table">
            <thead><tr><th>Time</th><th>Operator</th><th>Action</th><th>Target</th><th>Reason</th><th>Outcome</th></tr></thead>
            <tbody>${auditRows || '<tr><td colspan="6" class="ops-empty">' + esc(m.noData) + '</td></tr>'}</tbody>
          </table>
        </div>
      </section>
    `;
  }

  function render() {
    renderChrome();
    const main = document.getElementById('opsMain');
    if (state.tab === 'cluster')
      main.innerHTML = renderCluster(state.data.cluster);
    else if (state.tab === 'harness')
      main.innerHTML = renderHarness(state.data.harness);
    else if (state.tab === 'recovery')
      main.innerHTML = renderRecovery(state.data.recovery);
    else if (state.tab === 'tenants')
      main.innerHTML = renderTenants(state.data.tenants);
    else main.innerHTML = renderQueues(state.data.queues);
  }

  async function submitDrain(instanceId, draining) {
    const input = document.getElementById('drainReasonInput');
    const reason = input ? input.value.trim() : '';
    if (!reason) {
      showToast(msg().reasonRequired);
      return;
    }
    state.submitting = true;
    render();
    try {
      const res = await apiFetch(
        '/harness/' + encodeURIComponent(instanceId) + ':drain',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            draining: Boolean(draining),
            reason: reason,
            idempotencyKey: genIdempotencyKey('ops-ui-drain'),
          }),
        },
      );
      state.pendingAction = null;
      showToast(
        (res && res.replayed ? msg().actionReplayed : msg().actionDone) +
          ' (' +
          res.auditId +
          ')',
      );
      await loadActiveTab();
    } catch (err) {
      state.error = err && err.message ? err.message : String(err);
      render();
    } finally {
      state.submitting = false;
      render();
    }
  }

  async function submitThrottle(tenantId, mode) {
    const reasonEl = document.getElementById('throttleReasonInput');
    const reason = reasonEl ? reasonEl.value.trim() : '';
    if (!reason) {
      showToast(msg().reasonRequired);
      return;
    }
    let maxActiveTurns = null;
    let expiresAt = null;
    if (mode !== 'lift') {
      const maxEl = document.getElementById('throttleMaxTurnsInput');
      const durEl = document.getElementById('throttleDurationInput');
      const rawMax = maxEl ? maxEl.value.trim() : '';
      const rawDur = durEl ? durEl.value.trim() : '';
      const maxNum = rawMax === '' ? NaN : Number(rawMax);
      const durMin = rawDur === '' ? NaN : Number(rawDur);
      if (
        !Number.isInteger(maxNum) ||
        maxNum < 0 ||
        !Number.isFinite(durMin) ||
        durMin < 1
      ) {
        showToast(msg().invalidThrottle);
        return;
      }
      maxActiveTurns = maxNum;
      expiresAt = Date.now() + Math.round(durMin * 60000);
    }
    state.submitting = true;
    render();
    try {
      const res = await apiFetch(
        '/tenants/' + encodeURIComponent(tenantId) + '/throttle',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            maxActiveTurns: maxActiveTurns,
            expiresAt: expiresAt,
            reason: reason,
            idempotencyKey: genIdempotencyKey('ops-ui-throttle'),
          }),
        },
      );
      state.pendingAction = null;
      showToast(
        (res && res.replayed ? msg().actionReplayed : msg().actionDone) +
          ' (' +
          res.auditId +
          ')',
      );
      await loadActiveTab();
    } catch (err) {
      state.error = err && err.message ? err.message : String(err);
      render();
    } finally {
      state.submitting = false;
      render();
    }
  }

  function resetPoll() {
    clearInterval(pollTimer);
    if (!state.autoRefresh) return;
    pollTimer = setInterval(() => {
      if (!document.hidden && !state.pendingAction && !state.submitting) {
        void loadActiveTab();
      }
    }, POLL_MS);
  }

  document.getElementById('opsApp').addEventListener('click', (e) => {
    const el = e.target.closest('button');
    if (!el) return;

    if (el.id === 'authToggleBtn') {
      const panel = document.getElementById('authPanel');
      panel.hidden = !panel.hidden;
      return;
    }
    if (el.id === 'applyAuthBtn') {
      state.token = document.getElementById('tokenInput').value.trim();
      state.operatorId = document
        .getElementById('operatorIdInput')
        .value.trim();
      document.getElementById('authPanel').hidden = true;
      void loadActiveTab();
      return;
    }
    if (el.id === 'clearAuthBtn') {
      state.token = '';
      state.operatorId = '';
      document.getElementById('tokenInput').value = '';
      document.getElementById('operatorIdInput').value = '';
      return;
    }
    if (el.id === 'autoRefreshBtn') {
      state.autoRefresh = !state.autoRefresh;
      resetPoll();
      renderChrome();
      return;
    }
    if (el.id === 'refreshBtn') {
      void loadActiveTab();
      return;
    }
    if (el.id === 'langToggleBtn') {
      state.lang = state.lang === 'zh' ? 'en' : 'zh';
      render();
      return;
    }
    if (el.id === 'themeToggleBtn') {
      state.theme = state.theme === 'dark' ? 'light' : 'dark';
      renderChrome();
      return;
    }
    if (el.dataset.tab) {
      state.tab = el.dataset.tab;
      state.pendingAction = null;
      render();
      void loadActiveTab();
      return;
    }
    if (el.dataset.sortBy) {
      state.sortBy = el.dataset.sortBy;
      state.pendingAction = null;
      void loadActiveTab();
      return;
    }
    if (el.dataset.askDrain) {
      state.pendingAction = {
        kind: 'drain',
        targetId: el.dataset.askDrain,
        targetState: el.dataset.nextDraining,
      };
      render();
      return;
    }
    if (el.dataset.submitDrain) {
      void submitDrain(
        el.dataset.submitDrain,
        el.dataset.nextDraining === 'true',
      );
      return;
    }
    if (el.dataset.askThrottle) {
      state.pendingAction = {
        kind: 'throttle',
        targetId: el.dataset.askThrottle,
        targetState: el.dataset.throttleMode,
      };
      render();
      return;
    }
    if (el.dataset.submitThrottle) {
      void submitThrottle(el.dataset.submitThrottle, el.dataset.throttleMode);
      return;
    }
    if (el.dataset.cancelAction) {
      state.pendingAction = null;
      render();
      return;
    }
    if (el.dataset.loadMoreRecovery) {
      void loadActiveTab({ appendCursor: el.dataset.loadMoreRecovery });
      return;
    }
    if (el.dataset.copyCmd) {
      const text = el.dataset.copyCmd;
      if (
        navigator.clipboard &&
        typeof navigator.clipboard.writeText === 'function'
      ) {
        void navigator.clipboard
          .writeText(text)
          .then(() => showToast(msg().copiedCmd));
      } else {
        showToast(text);
      }
    }
  });

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && state.autoRefresh && !state.pendingAction) {
      void loadActiveTab();
    }
  });

  render();
  resetPoll();
  void loadActiveTab();
})();
