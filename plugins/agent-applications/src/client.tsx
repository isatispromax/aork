import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { createPortal } from 'react-dom';
import type { ClientPluginContext, UiRuntime, ViewProps } from '@aork/sdk/client';
import type { AgentAppAction, AgentApplication, AgentApplicationsOverview, AgentAppInstallation, AgentAppPlan, AgentAppRequest } from '@aork/contracts/agent-apps';
import styles from './applications.module.css';

// Lifecycle interactions follow cc-switch's AppsPage, ToolUninstallConfirmDialog and useToolManagement.
// Paths and actions refer to the Aork execution host and its ACP programs.
const ACTION_LABEL: Record<AgentAppAction, string> = { install: '安装', upgrade: '升级', uninstall: '卸载' };
const SOURCE_LABEL: Record<AgentAppInstallation['source'], string> = {
  managed: 'Aork 托管', npm: 'npm', configured: '显式配置', external: '外部安装',
};
const overviewQuery = 'agentApplications.overview';
const actionPlan = 'agentApplications.plan';
const actionApply = 'agentApplications.apply';

type Guide = 'install' | 'upgrade' | 'uninstall';
type Modal = { type: 'guide'; action: Guide; application?: AgentApplication }
  | { type: 'uninstall'; application: AgentApplication }
  | { type: 'upgrade'; plans: AgentAppPlan[] };
type Progress = { action: AgentAppAction; startedAt?: number };
interface ApplicationsContext {
  renderApplicationIcon?(id: string, label: string): ReactNode;
}

const GLYPHS = {
  apps: 'M4 4h6v6H4zm10 0h6v6h-6zM4 14h6v6H4zm10 0h6v6h-6z',
  refresh: 'M20 5v5h-5M4 19v-5h5m-4.4-4a8 8 0 0 1 13.2-4.8L20 10M4 14l2.2 4.8A8 8 0 0 0 19.4 14',
  install: 'M12 3v12m-4-4 4 4 4-4M5 16v4h14v-4',
  upgrade: 'M12 16V4m-5 5 5-5 5 5M5 20h14',
  uninstall: 'M4 7h16M9 7V4h6v3m3 0-1 13H7L6 7m4 4v5m4-5v5',
  chevron: 'm7 10 5 5 5-5',
  terminal: 'M3 5h18v14H3zm4 4 3 3-3 3m6 0h4',
  copy: 'M8 8h12v12H8zM16 8V4H4v12h4',
} as const;

function Glyph({ name }: { name: keyof typeof GLYPHS | 'more' }) {
  return <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">
    {name === 'more'
      ? <path d="M5 12h.01M12 12h.01M19 12h.01" stroke="currentColor" strokeWidth="3" strokeLinecap="round" />
      : <path d={GLYPHS[name]} fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />}
  </svg>;
}

function Spinner() { return <span className={styles.spinner} aria-hidden="true" />; }

function installed(application: AgentApplication): boolean {
  return application.installations.length > 0 || Boolean(application.installedVersion);
}

function failureMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
}

function lastCheck(value: string | null | undefined): string {
  if (!value) return '尚未检查更新';
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return '尚未检查更新';
  return `上次检查 ${new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }).format(date)}`;
}

function requestPlan(runtime: UiRuntime, request: AgentAppRequest): Promise<AgentAppPlan> {
  return runtime.command<AgentAppPlan>(actionPlan, request, crypto.randomUUID());
}

function ActionsMenu({ label, busy, children }: { label: string; busy?: boolean; children: (close: () => void) => ReactNode }) {
  const [open, setOpen] = useState(false);
  const wrapper = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const menuId = useId();
  function close() {
    setOpen(false);
    trigger.current?.focus();
  }
  useEffect(() => {
    if (!open) return;
    panel.current?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus();
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Node && !wrapper.current?.contains(event.target)) setOpen(false);
    };
    document.addEventListener('pointerdown', outside);
    return () => document.removeEventListener('pointerdown', outside);
  }, [open]);
  return <div ref={wrapper} className={styles.menu} onBlur={event => {
    if (event.relatedTarget instanceof Node && !event.currentTarget.contains(event.relatedTarget)) setOpen(false);
  }} onKeyDownCapture={event => {
    if (!open) return;
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(); return; }
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    const items = [...(panel.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)') ?? [])];
    if (!items.length) return;
    const position = items.findIndex(item => item === document.activeElement);
    const direction = event.key === 'ArrowDown' ? 1 : -1;
    const next = event.key === 'Home' ? 0
      : event.key === 'End' ? items.length - 1
      : (Math.max(0, position) + direction + items.length) % items.length;
    event.preventDefault();
    items[next]?.focus();
  }}>
    <button ref={trigger} type="button" className={styles.iconButton} aria-label={label} title={label} aria-haspopup="menu" aria-expanded={open} aria-controls={open ? menuId : undefined}
      disabled={busy} onClick={() => setOpen(current => !current)}><Glyph name="more" /></button>
    {open && <div ref={panel} id={menuId} role="menu" aria-label={label} className={styles.menuPanel}>{children(close)}</div>}
  </div>;
}

function Dialog({ title, children, actions, close }: { title: string; children: ReactNode; actions: ReactNode; close(): void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useLayoutEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    const previous = document.activeElement;
    dialog.showModal();
    return () => {
      dialog.close();
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus({ preventScroll: true });
    };
  }, []);
  return createPortal(<dialog ref={ref} className={styles.dialog} aria-labelledby={titleId} onCancel={event => {
    event.preventDefault();
    close();
  }}>
    <header className={styles.dialogHeader}>
      <h2 id={titleId}>{title}</h2>
    </header>
    <div className={styles.dialogContent}>{children}</div>
    <footer className={styles.dialogActions}>{actions}</footer>
  </dialog>, document.body);
}

function UninstallDialog({ application, runtime, onConfirm, close, onManual }: {
  application: AgentApplication;
  runtime: UiRuntime;
  onConfirm(plan: AgentAppPlan): void;
  close(): void;
  onManual(): void;
}) {
  const [selection, setSelection] = useState(() => {
    const only = application.installations[0];
    return application.installations.length === 1 && only?.canUninstall ? only.id : '';
  });
  const [result, setResult] = useState<{ requestedId: string; plan?: AgentAppPlan; error?: string }>();
  const radioName = useId();
  const selected = result?.requestedId === selection ? result : undefined;
  const plan = selected?.plan;
  useEffect(() => {
    if (!selection) return;
    let active = true;
    void requestPlan(runtime, { id: application.id, action: 'uninstall', installationId: selection }).then(
      value => { if (active) setResult({ requestedId: selection, plan: value }); },
      error => { if (active) setResult({ requestedId: selection, error: failureMessage(error, '无法确认卸载方式') }); },
    );
    return () => { active = false; };
  }, [application.id, runtime, selection]);
  return <Dialog title={`卸载 ${application.label}`} close={close} actions={<>
    <button type="button" className={styles.button} onClick={close}>取消</button>
    {(!application.canUninstall || application.installations.some(item => !item.canUninstall) || selected?.error) &&
      <button type="button" className={styles.button} onClick={onManual}>手动卸载命令</button>}
    {application.canUninstall && <button type="button" className={`${styles.button} ${styles.dangerButton}`} disabled={!plan}
      onClick={() => { if (plan) onConfirm(plan); }}>卸载</button>}
  </>}>
    <p>选择要从 Aork 服务器移除的安装位置，确认后会移除该处程序。</p>
    <fieldset className={styles.candidates}>
      <legend>安装位置</legend>
      {application.installations.map(item => <label key={item.id} className={styles.candidate}>
        <input type="radio" name={radioName} checked={selection === item.id} disabled={!item.canUninstall}
          aria-label={item.path} onChange={() => { setResult(undefined); setSelection(item.id); }} />
        <span className={styles.candidateInfo}>
          <strong>{SOURCE_LABEL[item.source]} {item.version ?? ''}</strong>
          {item.active && <span className={styles.tag}>当前使用</span>}
          <code>{item.path}</code>
          {!item.canUninstall && <span>请使用原安装方式卸载</span>}
        </span>
      </label>)}
    </fieldset>
    {selection && !selected && <p className={styles.pending} role="status"><Spinner />正在核验卸载路径…</p>}
    {selected?.error && <p className={styles.error} role="alert">{selected.error}</p>}
    {plan && <div className={styles.plan}>
      {plan.path && <div>将移除 <code>{plan.path}</code></div>}
      {plan.command && <pre><code>{plan.command}</code></pre>}
    </div>}
  </Dialog>;
}

function GuideDialog({ action, application, applications, close }: {
  action: Guide;
  application?: AgentApplication;
  applications: AgentApplication[];
  close(): void;
}) {
  const [notice, setNotice] = useState('');
  const entries = (application ? [application] : applications).flatMap<{ id: string; label: string; command: string; path?: string }>(app => {
    if (action !== 'install') {
      const byPath = app.installations.flatMap(item => {
        const command = item.manualCommands?.[action];
        return command ? [{ id: `${app.id}:${item.id}`, label: app.label, command, path: item.path }] : [];
      });
      if (byPath.length) return byPath;
    }
    const command = app.manualCommands[action];
    return command ? [{ id: app.id, label: app.label, command }] : [];
  });
  async function copy(command: string) {
    try { await navigator.clipboard.writeText(command); setNotice('已复制命令'); }
    catch { setNotice('无法读取剪贴板权限，请选中命令并复制。'); }
  }
  const title = `手动${ACTION_LABEL[action]}命令`;
  return <Dialog title={title} close={close} actions={<>
    <button type="button" className={styles.button} onClick={close}>关闭</button>
    {entries.length === 1 && <button type="button" className={`${styles.button} ${styles.solidButton}`} onClick={() => void copy(entries[0]!.command)}><Glyph name="copy" />复制</button>}
  </>}>
    <p>在运行 Aork 的服务器上执行命令。{action === 'uninstall' && '先核对当前安装路径和所用的安装方式。'}</p>
    {entries.length
      ? <dl className={styles.guide}>{entries.map(({ id, label, command, path }) => <div key={id}>
        <dt>
          {label}{path && <> · <code>{path}</code></>}
          {entries.length > 1 && <button type="button" className={styles.iconButton} aria-label={`复制 ${path ?? label} 的命令`} onClick={() => void copy(command)}>
            <Glyph name="copy" />
          </button>}
        </dt><dd><pre><code>{command}</code></pre></dd>
      </div>)}</dl>
      : <p>{application?.label} 请按原安装方式处理。</p>}
    {notice && <p role="status">{notice}</p>}
  </Dialog>;
}

function UpgradeDialog({ plans, close, onConfirm }: { plans: AgentAppPlan[]; close(): void; onConfirm(): void }) {
  return <Dialog title={plans.length > 1 ? `升级 ${plans.length} 个应用` : `升级 ${plans[0]?.label ?? '应用'}`} close={close} actions={<>
    <button type="button" className={styles.button} onClick={close}>取消</button>
    <button type="button" className={`${styles.button} ${styles.solidButton}`} onClick={onConfirm}>确认升级</button>
  </>}>
    <ul className={styles.upgradePlans}>{plans.map(plan => <li key={plan.id} className={styles.plan}>
      <strong>{plan.label}</strong>
      <span className={styles.versionChange}>{plan.currentVersion ?? '当前版本'} → {plan.targetVersion ?? '最新版本'}</span>
      {plan.path && <code>{plan.path}</code>}
      {plan.command && <pre><code>{plan.command}</code></pre>}
    </li>)}</ul>
  </Dialog>;
}

function ProgressLine({ progress }: { progress: Progress }) {
  const { action, startedAt } = progress;
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (startedAt === undefined) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [startedAt]);
  const seconds = startedAt === undefined ? 0 : Math.max(0, Math.floor((now - startedAt) / 1000));
  return <span className={styles.pending} role="status">
    <Spinner />{startedAt === undefined ? '等待执行' : `正在${ACTION_LABEL[action]}`}
    {startedAt !== undefined && <span aria-hidden="true">· {Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, '0')}</span>}
  </span>;
}

function ApplicationRow({ application, icon, progress, error, disabled, expanded, toggleExpanded, onApply, onManual, onUninstall }: {
  application: AgentApplication;
  icon?: ReactNode;
  progress?: Progress | undefined;
  error?: string | undefined;
  disabled: boolean;
  expanded: boolean;
  toggleExpanded(): void;
  onApply(action: 'install' | 'upgrade', installationId?: string): void;
  onManual(action: Guide): void;
  onUninstall(): void;
}) {
  const present = installed(application);
  const active = application.installations.find(item => item.active) ?? application.installations[0];
  const duplicates = application.installations.length - 1;
  const showInstallations = expanded && duplicates > 0;
  const action = application.canUpgrade ? 'upgrade' : application.canInstall ? 'install' : undefined;
  const manual = !present ? 'install' : 'upgrade';
  const isPending = progress !== undefined;
  const rowId = useId();
  return <li className={styles.row} data-agent-app={application.id} aria-busy={isPending}>
    <div className={styles.rowGrid}>
      <div className={styles.appIdentity}>
        <span className={styles.appGlyph} aria-hidden="true">{icon ?? <Glyph name="terminal" />}</span>
        <div className={styles.appContent}>
          <div className={styles.appTitle}>
            <strong>{application.label}</strong>
            {active && <span className={styles.tag}>{SOURCE_LABEL[active.source]}</span>}
          </div>
          {isPending ? <ProgressLine progress={progress} /> : <div className={styles.appMeta}>
            <code title={active?.path ?? application.packageName ?? application.program}>{active?.path ?? application.packageName ?? application.program}</code>
            {duplicates > 0 && <button type="button" className={styles.conflictButton}
              aria-expanded={showInstallations} aria-controls={showInstallations ? rowId : undefined} onClick={toggleExpanded}>
              另有 {duplicates} 处安装 <Glyph name="chevron" />
            </button>}
          </div>}
        </div>
      </div>
      <div className={styles.version}>
        {application.installedVersion ? <code>{application.installedVersion}</code> : !present && <span>未安装</span>}
        {(application.probeFailed || (present && !application.installedVersion)) && <span className={styles.warning}>程序检测失败</span>}
        {application.latestVersion && application.latestVersion !== application.installedVersion &&
          <span className={`${styles.newVersion} ${application.canUpgrade ? styles.updatable : ''}`}>最新 {application.latestVersion}</span>}
      </div>
      <div className={styles.rowAction}>
        {action ? <button type="button" className={styles.button} disabled={disabled || isPending}
          aria-label={`${ACTION_LABEL[action]} ${application.label}`} onClick={() => onApply(action)}>
          {isPending ? <Spinner /> : <Glyph name={action} />}{ACTION_LABEL[action]}
        </button> : !present && application.manualCommands.install &&
          <button type="button" className={styles.button} disabled={disabled} onClick={() => onManual('install')}>手动安装</button>}
      </div>
      <div className={styles.rowMenu}>
        {(present || application.manualCommands[manual]) && <ActionsMenu label={`${application.label} 更多操作`} busy={disabled || isPending}>{close => <>
          {application.manualCommands[manual] && <button type="button" role="menuitem" onClick={() => { close(); onManual(manual); }}>手动{ACTION_LABEL[manual]}命令</button>}
          {present && <button type="button" role="menuitem" className={styles.menuDanger} onClick={() => { close(); onUninstall(); }}>
            <Glyph name="uninstall" />卸载
          </button>}
        </>}</ActionsMenu>}
      </div>
    </div>
    {(showInstallations || application.latestError || error) && <div className={styles.rowNotes}>
      {showInstallations && <ul id={rowId} className={styles.installations} aria-label={`${application.label} 安装位置`}>
        {application.installations.map(item => <li key={item.id}>
          <code>{item.path}</code>
          <span className={styles.tag}>{SOURCE_LABEL[item.source]}</span>
          {item.version && <code>{item.version}</code>}
          {item.probeFailed && <span className={styles.warning}>程序检测失败</span>}
          {item.active && <span>当前使用</span>}
          {!item.active && item.canUpgrade && <button type="button" className={styles.button} disabled={disabled}
            aria-label={`升级 ${item.path}`} onClick={() => onApply('upgrade', item.id)}>升级</button>}
        </li>)}
      </ul>}
      {application.latestError && <p className={styles.warning}>{application.latestError}</p>}
      {error && <p className={styles.error} role="alert">{error}</p>}
    </div>}
  </li>;
}

function Applications({ runtime, context }: ViewProps) {
  const { renderApplicationIcon } = (context ?? {}) as ApplicationsContext;
  const titleId = useId();
  const [overview, setOverview] = useState<AgentApplicationsOverview>();
  const [pending, setPending] = useState<'load' | 'check' | 'diagnose' | 'plan' | 'apply' | undefined>('load');
  const [rowProgress, setRowProgress] = useState<Record<string, Progress>>({});
  const [rowErrors, setRowErrors] = useState<Record<string, string>>({});
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [expanded, setExpanded] = useState(new Set<string>());
  const [modal, setModal] = useState<Modal>();
  const [batchCount, setBatchCount] = useState<number>();
  const operation = useRef(true);

  useEffect(() => {
    let active = true;
    void runtime.query<AgentApplicationsOverview>(overviewQuery, { cache: 'reload' }).then(
      value => { if (active) setOverview(value); },
      reason => { if (active) setError(failureMessage(reason, '无法读取服务器的应用列表')); },
    ).finally(() => { if (active) { operation.current = false; setPending(undefined); } });
    return () => { active = false; };
  }, [runtime]);

  function begin(next: NonNullable<typeof pending>) {
    if (operation.current) return false;
    operation.current = true;
    setPending(next);
    setMessage('');
    setError('');
    return true;
  }

  function finish() { operation.current = false; setPending(undefined); }

  async function check() {
    if (!begin('check')) return;
    try {
      const value = await runtime.command<AgentApplicationsOverview>('agentApplications.check', {}, crypto.randomUUID());
      setOverview(value);
      setMessage(value.applications.some(app => app.latestError) ? '更新检查结束，部分应用未能获取最新版本。' : '更新检查完成。');
    } catch (reason) { setError(failureMessage(reason, '更新检查失败')); }
    finally { finish(); }
  }

  async function refresh(diagnose: boolean) {
    if (!begin(diagnose ? 'diagnose' : 'load')) return;
    try {
      const value = await runtime.query<AgentApplicationsOverview>(overviewQuery, { cache: 'reload' });
      setOverview(value);
      if (diagnose) {
        const duplicates = value.applications.filter(app => app.installations.length > 1);
        setExpanded(new Set(duplicates.map(app => app.id)));
        setMessage(duplicates.length ? `发现 ${duplicates.length} 个应用安装了多次。` : '未发现重复安装。');
      }
    } catch (reason) { setError(failureMessage(reason, '无法读取服务器的应用列表')); }
    finally { finish(); }
  }

  async function apply(plans: AgentAppPlan[]) {
    if (!plans.length || !begin('apply')) return;
    setModal(undefined);
    setRowProgress(Object.fromEntries(plans.map(plan => [plan.id, { action: plan.action }])));
    setRowErrors(previous => Object.fromEntries(Object.entries(previous).filter(([id]) => !plans.some(plan => plan.id === id))));
    let completed = 0;
    try {
      for (const { id, action, installationId, targetVersion } of plans) {
        setRowProgress(previous => ({ ...previous, [id]: { action, startedAt: Date.now() } }));
        try {
          const application = await runtime.command<AgentApplication>(actionApply, {
            id, action, ...(installationId ? { installationId } : {}), ...(targetVersion ? { targetVersion } : {}),
          }, crypto.randomUUID());
          setOverview(previous => previous && {
            ...previous,
            applications: previous.applications.map(item => item.id === application.id ? application : item),
          });
          completed += 1;
        } catch (reason) {
          setRowErrors(previous => ({ ...previous, [id]: failureMessage(reason, `${ACTION_LABEL[action]}失败`) }));
        } finally {
          setRowProgress(previous => {
            const next = { ...previous };
            delete next[id];
            return next;
          });
        }
      }
      if (completed) {
        const first = plans[0]!;
        setMessage(plans.length === 1 ? `已${ACTION_LABEL[first.action]} ${first.label}。` : `已升级 ${completed} 个应用，${plans.length - completed} 个失败。`);
      }
      if (completed !== plans.length) {
        // A package manager can partially change its files before returning an error.
        try { setOverview(await runtime.query<AgentApplicationsOverview>(overviewQuery, { cache: 'reload' })); }
        catch { setError('无法重新读取安装状态，请重新检测。'); }
      }
    } finally { setRowProgress({}); setBatchCount(undefined); finish(); }
  }

  async function prepare(applications: AgentApplication[], action: 'install' | 'upgrade', options?: { batch?: boolean; installationId?: string }) {
    if (!begin('plan')) return;
    if (options?.batch) setBatchCount(applications.length);
    const results = await Promise.allSettled(applications.map(app => requestPlan(runtime, {
      id: app.id,
      action,
      ...(options?.installationId ? { installationId: options.installationId } : {}),
    })));
    const plans: AgentAppPlan[] = [];
    const errors: Record<string, string> = {};
    for (const [index, result] of results.entries()) {
      if (result.status === 'fulfilled') plans.push(result.value);
      else errors[applications[index]!.id] = failureMessage(result.reason, `无法准备${ACTION_LABEL[action]}`);
    }
    setRowErrors(previous => ({ ...previous, ...errors }));
    finish();
    if (action === 'install') void apply(plans);
    else if (plans.length) setModal({ type: 'upgrade', plans });
    else setBatchCount(undefined);
  }

  const applications = overview?.applications ?? [];
  const installedApps = applications.filter(installed);
  const pendingApps = applications.filter(app => !installed(app));
  const upgrades = applications.filter(app => app.canUpgrade);
  const busy = pending !== undefined;
  const groups = [{ title: '已安装', apps: installedApps }, { title: '未安装', apps: pendingApps }];
  const closeModal = () => { setModal(undefined); setBatchCount(undefined); };

  return <section className={styles.page} aria-labelledby={titleId} data-agent-applications="">
    <header className={styles.toolbar}>
      <div className={styles.pageTitle}>
        <span className={styles.titleGlyph}><Glyph name="apps" /></span>
        <h2 id={titleId}>应用管理</h2>
      </div>
      <div className={styles.toolbarActions}>
        <span className={styles.lastCheck}>{lastCheck(overview?.checkedAt)}</span>
        {(upgrades.length > 0 || batchCount !== undefined) && <button type="button" className={styles.button} disabled={busy} onClick={() => void prepare(upgrades, 'upgrade', { batch: true })}>
          {busy && batchCount !== undefined ? <Spinner /> : <Glyph name="upgrade" />}全部升级 ({batchCount ?? upgrades.length})
        </button>}
        <button type="button" className={styles.button} disabled={busy} onClick={() => void check()}>
          {pending === 'check' ? <Spinner /> : <Glyph name="refresh" />}{pending === 'check' ? '检查中…' : '检查更新'}
        </button>
        <ActionsMenu label="应用管理更多操作" busy={busy}>{close => <>
          <button type="button" role="menuitem" onClick={() => { close(); void refresh(true); }}>诊断安装冲突</button>
          <button type="button" role="menuitem" onClick={() => { close(); setModal({ type: 'guide', action: 'install' }); }}>手动安装命令</button>
          <button type="button" role="menuitem" className={styles.menuDanger} onClick={() => { close(); setModal({ type: 'guide', action: 'uninstall' }); }}>手动卸载命令</button>
        </>}</ActionsMenu>
      </div>
    </header>
    <div className={styles.body}>
      {error && <div className={styles.errorBox}>
        <p role="alert">{error}</p>
        <button type="button" className={styles.button} disabled={busy} onClick={() => void refresh(false)}>重新检测</button>
      </div>}
      {message && <p className={styles.status} role="status">{message}</p>}
      {!overview && pending === 'load' && <p className={styles.pending} role="status"><Spinner />正在检测服务器应用…</p>}
      {pending === 'plan' && <p className={styles.pending} role="status"><Spinner />正在核验安装位置和版本…</p>}
      {pending === 'diagnose' && <p className={styles.pending} role="status"><Spinner />正在检查安装位置…</p>}
      {overview && applications.length === 0 && <p className={styles.empty}>当前没有可管理的 Agent 应用。</p>}
      {groups.filter(group => group.apps.length > 0).map(({ title, apps }, index) => <section key={title} className={styles.group} aria-label={title}>
        <div className={styles.columnHeading}>
          <h3>{title} <span>{apps.length}</span></h3>
          {index === 0 && <span>版本</span>}
        </div>
        <ul className={styles.list}>{apps.map(application => <ApplicationRow key={application.id} application={application}
          icon={renderApplicationIcon?.(application.id, application.label)}
          disabled={busy} progress={rowProgress[application.id]} error={rowErrors[application.id]} expanded={expanded.has(application.id)}
          toggleExpanded={() => setExpanded(current => {
            const next = new Set(current);
            if (next.has(application.id)) next.delete(application.id);
            else next.add(application.id);
            return next;
          })}
          onApply={(action, installationId) => void prepare([application], action, installationId ? { installationId } : undefined)}
          onManual={action => setModal({ type: 'guide', application, action })}
          onUninstall={() => setModal({ type: 'uninstall', application })}
        />)}</ul>
      </section>)}
    </div>
    {modal?.type === 'guide' && <GuideDialog action={modal.action} applications={applications} close={closeModal} {...(modal.application ? { application: modal.application } : {})} />}
    {modal?.type === 'upgrade' && <UpgradeDialog plans={modal.plans} close={closeModal} onConfirm={() => void apply(modal.plans)} />}
    {modal?.type === 'uninstall' && <UninstallDialog application={modal.application} runtime={runtime} close={closeModal}
      onConfirm={plan => void apply([plan])} onManual={() => setModal({ type: 'guide', application: modal.application, action: 'uninstall' })} />}
  </section>;
}

export function activate(context: ClientPluginContext) { context.registerExtension('applications', Applications); }
