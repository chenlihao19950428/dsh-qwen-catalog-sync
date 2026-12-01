window.__ModuleLoader__.load({
  id: 'dsh-qwen-catalog-sync',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    /** 面板 id，同时也是 sidebar 行的 id 和 main 面板的 key。 */
    const PANEL_ID = 'qwen-catalog-sync';
    /** 宿主半身（web-ui.js）注册的路由前缀。 */
    const API = '/dsh-qwen-catalog';

    /**
     * 路由按 document.baseURI 解析，不写死根绝对路径：DSH Web 既可能挂在
     * `/`（dsh.startroot.cn），也可能挂在 `/dsh/`（门户反代）下，根绝对路径
     * 在后者会打到反代外面去。参考 dshmarket 的 api() 做法。
     */
    function routePath(path) {
      const relative = path.replace(/^\/+/, '');
      if (typeof document === 'undefined' || document.baseURI === undefined) return `/${relative}`;
      return new URL(relative, document.baseURI).pathname;
    }

    /**
     * 调宿主路由。`credentials: 'same-origin'` 必须带上：这条路走的是宿主的
     * token/cookie 准入，不带 cookie 会被 401。
     */
    async function call(path, options) {
      const init = { credentials: 'same-origin', ...options };
      if (init.body !== undefined) {
        init.headers = { 'content-type': 'application/json', ...(init.headers ?? {}) };
        init.body = typeof init.body === 'string' ? init.body : JSON.stringify(init.body);
      }
      const response = await fetch(routePath(`${API}${path}`), init);
      const text = await response.text();
      let value;
      try {
        value = text === '' ? {} : JSON.parse(text);
      } catch {
        value = { ok: false, error: text.slice(0, 300) };
      }
      if (!response.ok && value.ok !== false) {
        value = { ok: false, error: value.error ?? `HTTP ${response.status}` };
      }
      return value;
    }

    function compact(seconds) {
      const total = Math.max(0, Math.round(Number(seconds) || 0));
      const day = Math.floor(total / 86400);
      const hour = Math.floor((total % 86400) / 3600);
      const minute = Math.floor((total % 3600) / 60);
      if (day > 0) return `${day} 天 ${hour} 小时`;
      if (hour > 0) return `${hour} 小时 ${minute} 分`;
      if (minute > 0) return `${minute} 分`;
      return `${total} 秒`;
    }

    const css = `
      .mcs-root { max-width: 880px; margin: 0 auto; padding: 28px 24px 64px; color: inherit; font-family: var(--font-sans, inherit); }
      .mcs-head { display: flex; align-items: baseline; gap: 12px; margin: 0 0 4px; }
      .mcs-title { font-size: 20px; font-weight: 650; margin: 0; }
      .mcs-sub { font-size: 13px; opacity: .6; margin: 0 0 22px; line-height: 1.6; }
      .mcs-card { border: 1px solid color-mix(in srgb, currentColor 14%, transparent); border-radius: 12px; padding: 16px 18px; margin-bottom: 16px; background: color-mix(in srgb, currentColor 2%, transparent); }
      .mcs-card-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 10px; }
      .mcs-card-title { font-size: 15px; font-weight: 600; margin: 0; }
      .mcs-meta { font-size: 12.5px; opacity: .65; line-height: 1.7; margin: 6px 0 0; }
      .mcs-row { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin-top: 12px; }
      .mcs-btn { font: inherit; font-size: 13px; line-height: 1; padding: 8px 13px; border-radius: 8px; cursor: pointer; color: inherit;
        border: 1px solid color-mix(in srgb, currentColor 20%, transparent); background: transparent; transition: background .15s; }
      .mcs-btn:hover:not(:disabled) { background: color-mix(in srgb, currentColor 8%, transparent); }
      .mcs-btn:disabled { opacity: .45; cursor: default; }
      .mcs-btn-primary { background: #3b82f6; border-color: #3b82f6; color: #fff; }
      .mcs-btn-primary:hover:not(:disabled) { background: #2f6fe0; }
      .mcs-btn-danger { border-color: color-mix(in srgb, #ef4444 55%, transparent); color: #ef4444; }
      .mcs-btn-danger:hover:not(:disabled) { background: color-mix(in srgb, #ef4444 10%, transparent); }
      .mcs-pill { display: inline-block; font-size: 11.5px; padding: 3px 8px; border-radius: 999px; border: 1px solid color-mix(in srgb, currentColor 18%, transparent); opacity: .85; }
      .mcs-ok { color: #16a34a; }
      .mcs-warn { color: #d97706; }
      .mcs-err { color: #dc2626; }
      .mcs-pre { margin: 10px 0 0; padding: 10px 12px; border-radius: 8px; font-size: 12.5px; line-height: 1.65; white-space: pre-wrap; word-break: break-word;
        background: color-mix(in srgb, currentColor 5%, transparent); font-family: var(--font-mono, ui-monospace, monospace); }
      .mcs-code { font-family: var(--font-mono, ui-monospace, monospace); font-size: 12px; opacity: .8; }
      .mcs-details summary { cursor: pointer; font-size: 12.5px; opacity: .7; margin-top: 8px; }
      .mcs-list { columns: 2; column-gap: 20px; font-family: var(--font-mono, ui-monospace, monospace); font-size: 12px; opacity: .75; margin: 6px 0 0; padding-left: 18px; }
      .mcs-busy { font-size: 12.5px; opacity: .7; }
    `;

    /** 侧边栏图标：齿轮 + 刷新箭头，跟常见"维护"入口贴近。 */
    function MaintenanceIcon(owner) {
      const size = owner?.size ?? 16;
      return h(
        'svg',
        { viewBox: '0 0 24 24', width: size, height: size, fill: 'none', stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true, style: { display: 'block' } },
        h('path', { d: 'M4 7h9M4 12h16M4 17h9' }),
        h('path', { d: 'M17.5 5.5a2.5 2.5 0 1 0 2.4 3.2M19.9 8.7l1.4 1.1' }),
      );
    }

    function Card(props) {
      return h(
        'section',
        { className: 'mcs-card' },
        h('div', { className: 'mcs-card-head' }, h('h2', { className: 'mcs-card-title' }, props.title), props.aside ?? null),
        props.children,
      );
    }

    /** 把一次同步结果渲染成给人看的几行字。 */
    function syncLines(value) {
      if (value === null) return [];
      if (value.ok === false && (value.targets ?? []).length === 0) return [`失败：${value.error ?? '未知错误'}`];
      const lines = [];
      for (const row of value.targets ?? []) {
        if (row.error) {
          lines.push(`✗ ${row.provider}：${row.error}`);
          continue;
        }
        const head = `${row.provider}：远端 ${row.total} 个模型`;
        if (!row.changed) {
          lines.push(`✓ ${head}，本地已是最新`);
          continue;
        }
        const verb = row.applied ? '已写入并热生效' : '预览（未写入）';
        lines.push(`${row.applied ? '＋' : '·'} ${head}，新增 ${row.added.length} / 移除 ${row.pruned.length} —— ${verb}`);
        for (const item of row.added) lines.push(`    ${item.id}${item.fromCatalog ? '（目录已知）' : ''}`);
        for (const item of row.pruned) lines.push(`    移除 ${item.id}`);
        for (const item of row.skipped) lines.push(`    跳过 ${item.id}：${item.reason}`);
      }
      return lines;
    }

    function CatalogCard() {
      const [status, setStatus] = React.useState(null);
      const [result, setResult] = React.useState(null);
      const [busy, setBusy] = React.useState('');
      const [error, setError] = React.useState('');

      const loadStatus = React.useCallback(async () => {
        try {
          setStatus(await call('/status'));
        } catch (err) {
          setError(String(err?.message ?? err));
        }
      }, []);

      React.useEffect(() => {
        void loadStatus();
      }, [loadStatus]);

      const run = async (apply) => {
        setBusy(apply ? 'apply' : 'preview');
        setError('');
        try {
          const value = await call('/sync', { method: 'POST', body: { apply } });
          setResult(value);
          if (value.ok === true) await loadStatus();
        } catch (err) {
          setError(String(err?.message ?? err));
        } finally {
          setBusy('');
        }
      };

      const targets = status?.targets ?? [];
      return h(
        Card,
        {
          title: '模型目录',
          aside: h('span', { className: 'mcs-pill' }, 'qwen token plan'),
        },
        h(
          'p',
          { className: 'mcs-meta' },
          '上游 /models 里有、本地配置里没有的模型，点一下就登记进选择器（写回 profile 配置，立即生效，不用重启）。新模型会先发一次最小请求探活，图片/视频/音频模型自动跳过。',
        ),
        targets.length === 0
          ? h('p', { className: 'mcs-meta' }, status === null ? '读取中…' : '这个 profile 没有配置同步目标。')
          : targets.map((target) =>
              h(
                'div',
                { key: target.provider, style: { marginTop: 10 } },
                h(
                  'div',
                  { style: { fontSize: 13, display: 'flex', gap: 10, alignItems: 'baseline', flexWrap: 'wrap' } },
                  h('strong', null, target.provider),
                  h('span', { className: 'mcs-meta', style: { margin: 0 } }, `本地已登记 ${target.local.length} 个`),
                ),
                target.local.length > 0
                  ? h(
                      'details',
                      { className: 'mcs-details' },
                      h('summary', null, '查看已登记模型'),
                      h('ul', { className: 'mcs-list' }, target.local.map((id) => h('li', { key: id }, id))),
                    )
                  : null,
              ),
            ),
        h(
          'div',
          { className: 'mcs-row' },
          h(
            'button',
            { className: 'mcs-btn', disabled: busy !== '', onClick: () => void run(false) },
            busy === 'preview' ? '检查中…' : '检查是否有新模型',
          ),
          h(
            'button',
            { className: 'mcs-btn mcs-btn-primary', disabled: busy !== '', onClick: () => void run(true) },
            busy === 'apply' ? '刷新中…' : '刷新模型目录',
          ),
          h('button', { className: 'mcs-btn', disabled: busy !== '', onClick: () => void loadStatus() }, '重新读取'),
        ),
        error !== '' ? h('p', { className: 'mcs-meta mcs-err' }, error) : null,
        result !== null ? h('pre', { className: 'mcs-pre' }, syncLines(result).join('\n')) : null,
      );
    }

    function RestartCard() {
      const [info, setInfo] = React.useState(null);
      const [busy, setBusy] = React.useState(false);
      const [error, setError] = React.useState('');
      const [confirming, setConfirming] = React.useState(false);
      const [phase, setPhase] = React.useState('idle');
      const timer = React.useRef(null);

      const load = React.useCallback(async () => {
        setBusy(true);
        setError('');
        try {
          const value = await call('/restart');
          if (value.ok !== true) setError(value.error ?? '读取重启状态失败');
          else setInfo(value);
        } catch (err) {
          setError(String(err?.message ?? err));
        } finally {
          setBusy(false);
        }
      }, []);

      React.useEffect(() => {
        void load();
        return () => {
          if (timer.current !== null) clearInterval(timer.current);
        };
      }, [load]);

      // 排程之后每 2 秒探一次：宿主回来时页面会自动重载，没回来就一直转。
      const watch = () => {
        if (timer.current !== null) clearInterval(timer.current);
        timer.current = setInterval(async () => {
          try {
            const value = await call('/status');
            if (value.ok === true) {
              clearInterval(timer.current);
              timer.current = null;
              setPhase('back');
              setTimeout(() => window.location.reload(), 1200);
            }
          } catch {
            /* 宿主正在停机，连接失败是正常的 */
          }
        }, 2000);
      };

      const schedule = async () => {
        setConfirming(false);
        setBusy(true);
        setError('');
        try {
          const value = await call('/restart/schedule', { method: 'POST', body: { delaySeconds: 3 } });
          if (value.ok !== true) setError(value.error ?? '排程失败');
          else {
            setPhase('scheduled');
            watch();
          }
        } catch (err) {
          setError(String(err?.message ?? err));
        } finally {
          setBusy(false);
        }
      };

      const cancel = async () => {
        setBusy(true);
        try {
          const value = await call('/restart/cancel', { method: 'POST', body: {} });
          if (value.ok === true) {
            setPhase('idle');
            if (timer.current !== null) clearInterval(timer.current);
            timer.current = null;
            await load();
          } else setError(value.error ?? '撤销失败');
        } catch (err) {
          setError(String(err?.message ?? err));
        } finally {
          setBusy(false);
        }
      };

      const pending = info?.pending ?? null;
      const scheduling = phase === 'scheduled' || phase === 'restarting' || pending?.state === 'running';
      return h(
        Card,
        {
          title: '宿主重启',
          aside: h('span', { className: 'mcs-pill' }, 'self_restart'),
        },
        h(
          'p',
          { className: 'mcs-meta' },
          '装/升级插件、改了宿主代码之后需要重启。点这里跟 agent 用 self_restart 是同一条路径：先排程，约 3 秒后由独立 helper 停进程，systemd 拉回来，页面自动重连。',
        ),
        info === null
          ? h('p', { className: 'mcs-meta' }, busy ? '读取中…' : '暂无状态')
          : h(
              'div',
              { className: 'mcs-meta' },
              h('div', null, `当前进程 pid ${info.self?.pid ?? '?'}，已运行 ${compact(info.self?.uptimeSeconds)}`),
              h('div', { className: 'mcs-code' }, info.self?.execPath ?? ''),
              info.plan
                ? h('div', null, `重启会结束 ${info.plan.killList?.length ?? 0} 个进程，用 systemd 拉回来`)
                : info.planError
                  ? h('div', { className: 'mcs-warn' }, `体检失败：${info.planError}`)
                  : null,
              info.last
                ? h('div', null, `上一次：${info.last.result ?? info.last.state ?? '未知'} · ${info.last.finishedAt ?? info.last.requestedAt ?? ''}`)
                : h('div', null, '还没有重启记录'),
            ),
        pending !== null && pending.state === 'running'
          ? h('p', { className: 'mcs-meta mcs-warn' }, `排程 ${pending.id} 待执行（延迟 ${pending.delaySeconds ?? '?'} 秒）`)
          : null,
        phase === 'scheduled'
          ? h('p', { className: 'mcs-meta mcs-ok' }, '已排程，约 3 秒后重启；页面会自动重新连上。')
          : null,
        phase === 'back'
          ? h('p', { className: 'mcs-meta mcs-ok' }, '宿主已回来，正在刷新页面…')
          : null,
        h(
          'div',
          { className: 'mcs-row' },
          h(
            'button',
            {
              className: `mcs-btn ${confirming ? 'mcs-btn-danger' : 'mcs-btn-primary'}`,
              disabled: busy || scheduling,
              onClick: () => {
                if (confirming) void schedule();
                else {
                  setConfirming(true);
                  setTimeout(() => setConfirming(false), 4000);
                }
              },
            },
            scheduling ? '重启中…' : confirming ? '确认重启？再点一次' : '重启宿主',
          ),
          pending !== null && pending.state === 'running'
            ? h('button', { className: 'mcs-btn', disabled: busy, onClick: () => void cancel() }, '撤销排程')
            : null,
          h('button', { className: 'mcs-btn', disabled: busy, onClick: () => void load() }, busy ? '读取中…' : '刷新状态'),
        ),
        error !== '' ? h('p', { className: 'mcs-meta mcs-err' }, error) : null,
      );
    }

    function Panel() {
      return h(
        'div',
        { className: 'mcs-root' },
        h('style', null, css),
        h('div', { className: 'mcs-head' }, h('h1', { className: 'mcs-title' }, '维护')),
        h('p', { className: 'mcs-sub' }, '模型目录刷新与宿主重启，点一下就好，不用再找 agent 代劳。'),
        h(CatalogCard, null),
        h(RestartCard, null),
      );
    }

    return {
      name: 'qwen-catalog-sync',
      inject: ['slots'],
      apply(ctx) {
        const offMain = ctx.slots.inject('main', () =>
          ctx.slots.register({ name: 'main', key: PANEL_ID }, Panel),
        );
        const offNav = ctx.slots.inject('sidebar.panellist', () =>
          ctx.slots.register(
            { name: 'sidebar.panellist', id: PANEL_ID, order: 20, label: () => '维护' },
            MaintenanceIcon,
          ),
        );
        // 卸载时把两条 slot 注册撤掉；老宿主没有 ctx.effect 就交给自动回收。
        if (typeof ctx.effect === 'function') {
          ctx.effect(() => () => {
            if (typeof offNav === 'function') offNav();
            if (typeof offMain === 'function') offMain();
          });
        }
      },
    };
  },
});