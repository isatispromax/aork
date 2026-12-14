import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { withWorkbenchSelection } from '@aork/contracts/workspace';
import type { ClientPluginContext, UiRuntime, ViewProps } from '@aork/sdk/client';
import { slowQueryTimeouts } from './command-timeouts.js';
import styles from './cc-switch.module.css';

const CHANNEL_MARKER = '__AORK_CC_SWITCH_CHANNEL__';
const PROXY_SECTION = 'agent-proxy:agent-proxy';
const EVENT_POLL_MS = 750;
const MAX_IN_FLIGHT_CALLS = 2;
const MAX_QUEUED_CALLS = 64;
const LOAD_TIMEOUT_MS = 12_000;
const COMMAND_TIMEOUT_MS = 15_000;

// The standalone renderer runs in an opaque sandbox. Reveal actions normally
// shown by mouse hover without granting the frame access to the parent.
const touchStyle = `<style>
  @media (pointer: coarse) {
    button[class~="group-hover:opacity-100"] { opacity: 1; }
    button.cursor-grab { touch-action: none; }
  }
</style>`;

interface SwitchStatus { state: 'unconfigured' | 'ready' | 'running' | 'error'; message?: string; installedConfigAvailable?: boolean }
interface InstalledConfigResult { read: number; added: number; updated: number; selected: number; skipped: number }
interface SwitchEvent { event: string; payload: unknown }
interface EventPage { cursor: number; events: SwitchEvent[] }
type CommandResult = { ok: true; value: unknown } | { ok: false; error: string };
interface InvokeRequest { id: number; command: string; args: Record<string, unknown> }
type Screen = { kind: 'loading' } | { kind: 'ready'; html: string; installedConfigAvailable: boolean } | { kind: 'notice'; message: string };
type InstalledConfigRead = { kind: 'reading' } | { kind: 'done'; result: InstalledConfigResult } | { kind: 'error'; message: string };

export function activate(context: ClientPluginContext): void {
  context.registerExtension('cc-switch', SwitchSettings);
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function ProxyAlternative({ runtime }: { runtime: UiRuntime }) {
  if (!runtime.listExtensions('aork.settings.sections@1').some(entry => entry.id === PROXY_SECTION)) return null;
  const href = `#${withWorkbenchSelection(location.hash, { settings: PROXY_SECTION })}`;
  return <p className={styles.sourceHint}>
    带「cc-switch」后缀的 Agent 由 CC Switch 管理。配置系统 Agent 的供应商和路由，请前往<a className={styles.proxyLink} href={href}>Aork 连接与代理</a>。两处配置独立保存。
  </p>;
}

function SwitchSettings({ runtime }: ViewProps) {
  const [attempt, setAttempt] = useState(0);
  const [frameRevision, setFrameRevision] = useState(0);
  const [screen, setScreen] = useState<Screen>({ kind: 'loading' });
  const [configRead, setConfigRead] = useState<InstalledConfigRead>();
  const configReadRequest = useRef<AbortController | undefined>(undefined);
  const importHintId = useId();
  const readingConfig = configRead?.kind === 'reading';

  useEffect(() => () => configReadRequest.current?.abort(), [runtime]);
  useEffect(() => {
    const lifetime = new AbortController();
    async function open() {
      try {
        const status = await runtime.query<SwitchStatus>('cc-switch.status', { cache: 'reload' });
        if (lifetime.signal.aborted) return;
        if (status.state === 'unconfigured') {
          setScreen({ kind: 'notice', message: status.message ?? 'CC Switch 当前不可用。' });
          return;
        }
        const [{ bytes }] = await Promise.all([
          runtime.resource('cc-switch.renderer', {}),
          runtime.command<{ ok: true }>('cc-switch.start', {}, crypto.randomUUID(), { signal: lifetime.signal }),
        ]);
        const html = new TextDecoder().decode(bytes);
        if (!html.includes(CHANNEL_MARKER)) throw new Error('CC Switch 界面缺少桥接入口。');
        if (!lifetime.signal.aborted) {
          setScreen({ kind: 'ready', html, installedConfigAvailable: status.installedConfigAvailable === true });
        }
      } catch (error) {
        if (!lifetime.signal.aborted) setScreen({ kind: 'notice', message: describeError(error) });
      }
    }
    void open();
    return () => lifetime.abort();
  }, [runtime, attempt]);

  function retry() {
    setScreen({ kind: 'loading' });
    setAttempt(current => current + 1);
  }

  async function readInstalledConfig() {
    if (configReadRequest.current) return;
    const request = new AbortController();
    configReadRequest.current = request;
    setConfigRead({ kind: 'reading' });
    try {
      const result = await runtime.command<InstalledConfigResult>('cc-switch.readInstalledConfig', {}, crypto.randomUUID(), { signal: request.signal });
      if (request.signal.aborted) return;
      setConfigRead({ kind: 'done', result });
      setFrameRevision(current => current + 1);
    } catch (error) {
      if (!request.signal.aborted) setConfigRead({ kind: 'error', message: describeError(error) });
    } finally {
      if (configReadRequest.current === request) configReadRequest.current = undefined;
    }
  }

  return (
    <section className={styles.root} data-settings-layout="wide" aria-label="CC Switch" aria-busy={screen.kind === 'loading'}>
      {screen.kind === 'loading' && <p className={styles.status} role="status">正在连接执行主机的 CC Switch…</p>}
      {screen.kind === 'notice' && (
        <div className={styles.notice}>
          <p className={styles.status} role="status">{screen.message}</p>
          <ProxyAlternative runtime={runtime} />
          <button className={styles.retry} type="button" onClick={retry}>重试</button>
        </div>
      )}
      {screen.kind === 'ready' && <>
        {screen.installedConfigAvailable && <div className={styles.source}>
          <div className={styles.sourceActions}>
            <button type="button" className={styles.retry} disabled={readingConfig} aria-describedby={importHintId}
              onClick={() => void readInstalledConfig()}>读取普通安装的配置</button>
            <p className={styles.sourceHint} id={importHintId}>读取执行主机上的普通版 CC Switch，将配置导入 Aork。可再次读取以刷新。</p>
          </div>
          {readingConfig && <p className={styles.sourceStatus} role="status">正在读取普通版 CC Switch 配置…</p>}
          {configRead?.kind === 'done' && <p className={styles.sourceStatus} role="status">
            已读取 {configRead.result.read} 个供应商，新增 {configRead.result.added} 个，更新 {configRead.result.updated} 个，应用 {configRead.result.selected} 项连接，跳过 {configRead.result.skipped} 个。
          </p>}
          {configRead?.kind === 'error' && <p className={styles.sourceStatus} role="alert">读取配置失败。{configRead.message}</p>}
        </div>}
        <SwitchFrame runtime={runtime} html={screen.html} retry={retry} retryDisabled={readingConfig} key={`${attempt}:${frameRevision}`} />
      </>}
    </section>
  );
}

function SwitchFrame({ runtime, html, retry, retryDisabled }: { runtime: UiRuntime; html: string; retry(): void; retryDisabled: boolean }) {
  const frame = useRef<HTMLIFrameElement>(null);
  const viewport = useRef<HTMLDivElement>(null);
  const position = useRef<HTMLInputElement>(null);
  const [nonce] = useState(() => crypto.randomUUID());
  const srcDoc = useMemo(() => html.replace(CHANNEL_MARKER, nonce).replace('</head>', touchStyle + '</head>'), [html, nonce]);
  const [loaded, setLoaded] = useState(false);
  const [loadError, setLoadError] = useState<string>();
  const [eventError, setEventError] = useState<string>();

  useLayoutEffect(() => {
    const lifetime = new AbortController();
    let port: MessagePort | undefined;
    let pollTimer: number | undefined;
    let cursor = 0;
    let failures = 0;
    let closed = false;
    let inFlight = 0;
    const queued: InvokeRequest[] = [];
    const loadTimer = window.setTimeout(() => {
      setLoadError(port ? 'CC Switch 未及时返回供应商数据。' : 'CC Switch 界面连接超时。');
    }, LOAD_TIMEOUT_MS);

    async function pollEvents() {
      try {
        const { snapshot } = await runtime.snapshot<EventPage>('cc-switch.events', { after: String(cursor) });
        if (closed) return;
        cursor = snapshot.cursor;
        for (const event of snapshot.events) port?.postMessage({ type: 'cc-switch.event', ...event });
        if (failures) setEventError(undefined);
        failures = 0;
      } catch (error) {
        failures += 1;
        if (!closed && failures === 3) setEventError(`CC Switch 状态同步失败。${describeError(error)}`);
      } finally {
        if (!closed) pollTimer = window.setTimeout(() => void pollEvents(), EVENT_POLL_MS);
      }
    }

    function reply(id: number, result: CommandResult) {
      if (!closed) port?.postMessage({ type: 'cc-switch.result', id, result });
    }

    function enqueue(event: MessageEvent) {
      const { data } = event;
      if (data?.type !== 'cc-switch.invoke' || !Number.isSafeInteger(data.id) || typeof data.command !== 'string'
        || !data.args || typeof data.args !== 'object' || Array.isArray(data.args)) return;
      if (queued.length >= MAX_QUEUED_CALLS) {
        reply(data.id, { ok: false, error: 'CC Switch 正在处理其他请求。' });
        return;
      }
      queued.push({ id: data.id, command: data.command, args: data.args });
      drain();
    }

    function drain() {
      // The Host's HTTP/1.1 connections also carry events and the rest of the Workbench.
      while (!closed && inFlight < MAX_IN_FLIGHT_CALLS) {
        const next = queued.shift();
        if (!next) return;
        inFlight += 1;
        void invoke(next);
      }
    }

    async function invoke({ id, command, args }: InvokeRequest) {
      const timeout = slowQueryTimeouts(command, args)?.clientMs ?? COMMAND_TIMEOUT_MS;
      const deadline = command === 'run_tool_lifecycle_action' ? undefined : AbortSignal.timeout(timeout);
      const signal = deadline ? AbortSignal.any([lifetime.signal, deadline]) : lifetime.signal;
      try {
        const result = await runtime.command<CommandResult>('cc-switch.invoke', { command, args }, crypto.randomUUID(), { signal });
        if (!closed && command === 'get_providers' && result.ok) {
          window.clearTimeout(loadTimer);
          setLoaded(true);
          setLoadError(undefined);
        }
        reply(id, result);
      } catch (error) {
        reply(id, { ok: false, error: deadline?.aborted ? 'CC Switch 请求超时，请检查当前状态后重试。' : describeError(error) });
      } finally {
        inFlight -= 1;
        drain();
      }
    }

    function connect(event: MessageEvent) {
      const target = frame.current?.contentWindow;
      if (!target || port || event.source !== target || event.origin !== 'null'
        || event.data?.type !== 'cc-switch.ready' || event.data.nonce !== nonce) return;
      window.removeEventListener('message', connect);
      const channel = new MessageChannel();
      port = channel.port1;
      port.onmessage = enqueue;
      target.postMessage({ type: 'cc-switch.connect', nonce }, '*', [channel.port2]);
      void pollEvents();
    }

    window.addEventListener('message', connect);
    return () => {
      closed = true;
      lifetime.abort();
      window.removeEventListener('message', connect);
      window.clearTimeout(loadTimer);
      window.clearTimeout(pollTimer);
      port?.close();
    };
  }, [runtime, nonce]);

  const message = loadError ?? eventError;
  // The frame consumes gestures for its own lists and dialogs. Keep a second
  // way to pan its outer viewport while an editor is open or a field has focus.
  function pan(direction: number) {
    const view = viewport.current;
    if (view) view.scrollBy({ left: direction * view.clientWidth * 0.8 });
  }
  function syncPosition() {
    const view = viewport.current;
    if (!view || !position.current) return;
    position.current.max = String(Math.max(0, view.scrollWidth - view.clientWidth));
    position.current.value = String(view.scrollLeft);
  }
  useLayoutEffect(() => {
    const observer = new ResizeObserver(syncPosition);
    observer.observe(viewport.current!);
    return () => observer.disconnect();
  }, []);
  return (
    <>
      {message && <div className={styles.notice}>
        <p className={styles.status} role="alert">{message}</p>
        {loadError && <ProxyAlternative runtime={runtime} />}
        <button className={styles.retry} type="button" disabled={retryDisabled} onClick={retry}>重试连接</button>
      </div>}
      <div className={styles.pan} role="group" aria-label="移动 CC Switch 视窗">
        <button type="button" className={styles.retry} onClick={() => pan(-1)}>向左</button>
        <input ref={position} type="range" min="0" defaultValue="0" aria-label="CC Switch 横向位置"
          onChange={event => { if (viewport.current) viewport.current.scrollLeft = event.currentTarget.valueAsNumber; }} />
        <button type="button" className={styles.retry} onClick={() => pan(1)}>向右</button>
      </div>
      <div ref={viewport} className={styles.viewport} onScroll={syncPosition}>
        <iframe ref={frame} className={styles.frame} title="CC Switch" srcDoc={srcDoc}
          sandbox="allow-scripts" referrerPolicy="no-referrer" aria-busy={!loaded} />
      </div>
    </>
  );
}
