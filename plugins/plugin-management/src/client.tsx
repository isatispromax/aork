import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import type { ClientPluginContext, UiRuntime, ViewProps } from '@aork/sdk/client';
import type { DistributionProfile } from '@aork/sdk';
import type { PluginManagementSnapshot } from '@aork/sdk/server';
import styles from './management.module.css';

type Composition = DistributionProfile['ui'];
type Snapshot = PluginManagementSnapshot;
type Plugin = Snapshot['plugins'][number];
type FailedIn = { scope: 'plugin'; plugin: Plugin } | { scope: 'composition' };
type Failure = FailedIn & { message: string };
type Tab = 'plugins' | 'providers' | 'extensions';
interface Choice<T extends string = string> { value: T; label: string; icon?: ReactNode; name?: string; disabled?: boolean; on?: boolean }
interface Rect { x: number; y: number; width: number; height: number }

const TABS: readonly { id: Tab; label: string }[] = [
  { id: 'plugins', label: '插件' }, { id: 'providers', label: '界面提供者' }, { id: 'extensions', label: '扩展' },
];
/** Which table was last open is this browser's own trace: a save reloads the page, and it should land back there. */
const TAB_STORE = 'aork.plugins.management.tab.v1';
function readTab(): Tab {
  try { return TABS.find(item => item.id === localStorage.getItem(TAB_STORE))?.id ?? 'plugins'; } catch { return 'plugins'; }
}

const CANDIDATE = '已安装候选';
const keyOf = (plugin: Plugin) => `${plugin.id}@${plugin.version}`;
/** An installed candidate is named with its exact version, because enabling it selects that version. */
const toggleTarget = (plugin: Plugin) => plugin.selected ? plugin.id : keyOf(plugin);
const requirements = (plugin: Plugin) => [...plugin.requires, ...plugin.dependencies.map(item => `${item.id} ${item.range}`)].join('、') || '无';
const described = (cause: unknown, fallback: string) => cause instanceof Error && cause.message ? cause.message : fallback;
const sameRect = (left: Rect | undefined, right: Rect | undefined) => left !== undefined && right !== undefined
  && left.x === right.x && left.y === right.y && left.width === right.width && left.height === right.height;

/** Records and arrays keep the order they were read or edited in; only their content counts as a change. */
function sameComposition(left: Composition, right: Composition) {
  const entries = (value: Record<string, string>) => JSON.stringify(Object.entries(value).sort());
  const preferences = (items: Composition['extensions']) => JSON.stringify([...items].sort((a, b) => a.id.localeCompare(b.id)));
  return entries(left.providers) === entries(right.providers)
    && entries(left.fallbacks ?? {}) === entries(right.fallbacks ?? {})
    && entries(left.renderers ?? {}) === entries(right.renderers ?? {})
    && preferences(left.extensions) === preferences(right.extensions);
}

/** Measures where the chosen segment sits on its track, so a thumb can be raised under it. The track
 * needs position: relative. It is measured again whenever the track or a segment changes size. */
function useIndicator(chosen: string | undefined) {
  const track = useRef<HTMLDivElement>(null);
  const segments = useRef(new Map<string, HTMLButtonElement>());
  const [rect, setRect] = useState<Rect>();
  // Nothing slides until the first position is known, so the thumb never flies in from the corner.
  const [sliding, setSliding] = useState(false);
  const segment = (value: string) => (node: HTMLButtonElement | null) => { if (node) segments.current.set(value, node); else segments.current.delete(value); };
  useLayoutEffect(() => {
    const container = track.current;
    if (!container) return;
    const measure = () => {
      const node = chosen === undefined ? undefined : segments.current.get(chosen);
      const next: Rect | undefined = node ? { x: node.offsetLeft, y: node.offsetTop, width: node.offsetWidth, height: node.offsetHeight } : undefined;
      setRect(previous => sameRect(previous, next) ? previous : next);
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(container);
    for (const child of Array.from(container.children)) observer.observe(child);
    return () => observer.disconnect();
  }, [chosen]);
  useEffect(() => {
    if (!rect || sliding) return;
    const frame = requestAnimationFrame(() => setSliding(true));
    return () => cancelAnimationFrame(frame);
  }, [rect, sliding]);
  return { track, segment, rect, sliding };
}

/** Exclusive choices as buttons on one track: the chosen one is pressed and raised on a thumb that
 * slides to it, the way the Agent pages switch their mode. Without a `value` nothing is pressed. */
function Segmented<T extends string>({ label, value, choices, size = 'md', mono, pick }: {
  label: string; value: T | undefined; choices: Choice<T>[]; size?: 'md' | 'sm'; mono?: boolean; pick(value: T): void;
}) {
  const { track, segment, rect, sliding } = useIndicator(value);
  return <div ref={track} role="group" aria-label={label} className={[styles.segmented, size === 'sm' && styles.small, mono && styles.mono].filter(Boolean).join(' ')}>
    {rect && <span aria-hidden="true" className={sliding ? `${styles.thumb} ${styles.sliding}` : styles.thumb} style={{ left: rect.x, top: rect.y, width: rect.width, height: rect.height }} />}
    {choices.map(choice => <button key={choice.value} ref={segment(choice.value)} type="button" aria-pressed={choice.value === value} aria-label={choice.name} disabled={choice.disabled}
      className={choice.on ? `${styles.segment} ${styles.on}` : styles.segment} onClick={() => pick(choice.value)}>
      {choice.icon && <span className={styles.segmentIcon} aria-hidden="true">{choice.icon}</span>}{choice.label}
    </button>)}
  </div>;
}

function Management({ runtime }: ViewProps) {
  const title = useId();
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let alive = true;
    void runtime.query<Snapshot>('plugins.management', { cache: 'reload' }).then(
      value => { if (alive) { setSnapshot(value); setError(''); } },
      () => { if (alive) setError('插件管理不可用，请使用服务器本地 profile 维护。'); });
    return () => { alive = false; };
  }, [runtime, attempt]);
  const loading = !snapshot && !error;
  function reload() { setSnapshot(undefined); setError(''); setAttempt(count => count + 1); }
  return <section className={styles.panel} aria-labelledby={title}>
    <header className={styles.header}>
      <h2 id={title}>插件管理</h2>
      <button type="button" className={styles.button} disabled={loading} onClick={reload}>重新读取</button>
    </header>
    <p className={styles.intro}>配置、启停和界面组合保存后将重新加载页面。</p>
    {error && <p role="alert" className={styles.alert}>{error}</p>}
    {loading && <p role="status" className={styles.intro}>正在读取插件配置…</p>}
    {snapshot && <ManagementView key={attempt} runtime={runtime} snapshot={snapshot} />}
  </section>;
}

/** One table per kind of thing managed, behind a segmented switch. Provider choices and extension
 * preferences are a draft until 保存界面组合; enabling, disabling and configuring a plugin save at once. */
function ManagementView({ runtime, snapshot }: { runtime: UiRuntime; snapshot: Snapshot }) {
  const pluginsTitle = useId();
  const providersTitle = useId();
  const extensionsTitle = useId();
  const [tab, setTab] = useState<Tab>(readTab);
  const [composition, setComposition] = useState<Composition>(() => structuredClone(snapshot.profile.ui));
  const [editor, setEditor] = useState<{ plugin: Plugin; text: string }>();
  const [switching, setSwitching] = useState<{ plugin: Plugin; enabled: boolean }>();
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<Failure>();

  /** Every accepted change moves the plugin graph on, so the page that sent it is stale and reloads.
   *  Resolves false when the Host refused, which leaves the page as it was. */
  async function run(name: string, payload: unknown, fallback: string, failed: FailedIn): Promise<boolean> {
    if (pending) return false;
    setPending(true); setFailure(undefined);
    try { await runtime.command(name, payload, crypto.randomUUID()); location.reload(); return true; }
    catch (cause) { setFailure({ ...failed, message: described(cause, fallback) }); setPending(false); return false; }
  }
  /** The thumb travels to the segment that was pressed first; a refusal brings it back. */
  async function toggle(plugin: Plugin, enabled: boolean) {
    if (enabled === plugin.enabled) return;
    setSwitching({ plugin, enabled });
    const accepted = await run('plugins.setEnabled', { pluginId: plugin.id, enabled, version: plugin.version }, '无法更新插件状态', { scope: 'plugin', plugin });
    if (!accepted) setSwitching(undefined);
  }
  function edit(plugin: Plugin) {
    setFailure(undefined);
    setEditor(current => current?.plugin === plugin ? undefined : { plugin, text: JSON.stringify(plugin.config ?? {}, null, 2) });
  }
  function configure() {
    if (!editor) return;
    let config: unknown;
    try { config = JSON.parse(editor.text); } catch { /* reported as invalid below */ }
    if (!config || typeof config !== 'object' || Array.isArray(config)) { setFailure({ scope: 'plugin', plugin: editor.plugin, message: '请输入有效 JSON 对象' }); return; }
    void run('plugins.configure', { pluginId: editor.plugin.id, version: editor.plugin.version, config }, '无法保存插件配置', { scope: 'plugin', plugin: editor.plugin });
  }
  function showTab(id: string) {
    const next = TABS.find(item => item.id === id)?.id;
    if (!next) return;
    setTab(next);
    try { localStorage.setItem(TAB_STORE, next); } catch { /* it stays in memory */ }
  }
  function choose(contract: string, provider: string) {
    setFailure(undefined);
    setComposition(current => ({ ...current, providers: { ...current.providers, [contract]: provider } }));
  }
  function preference(id: string, patch: { order?: number; hidden?: boolean }) {
    setFailure(undefined);
    setComposition(current => {
      const declared = extensions.find(item => item.id === id)!;
      const existing = current.extensions.find(item => item.id === id) ?? { id, order: declared.order, hidden: false };
      return { ...current, extensions: [...current.extensions.filter(item => item.id !== id), { ...existing, ...patch }] };
    });
  }

  const providers = snapshot.plugins.filter(plugin => plugin.enabled).flatMap(plugin => plugin.ui.providers.map(provider => ({ contract: provider.contract, key: `${plugin.id}:${provider.id}` })));
  const extensions = snapshot.plugins.filter(plugin => plugin.enabled).flatMap(plugin => plugin.ui.extensions.map(extension => ({ ...extension, id: `${plugin.id}:${extension.id}` })));
  const dirty = !sameComposition(composition, snapshot.profile.ui);

  return <>
    <div className={styles.tabs}>
      <Segmented label="分区" value={tab} choices={TABS.map(item => ({
        value: item.id, label: item.label, icon: runtime.renderIcon?.(item.id),
      }))} pick={showTab} />
    </div>

    {tab === 'plugins' && <section className={styles.block} aria-labelledby={pluginsTitle}>
      <h3 id={pluginsTitle} className={styles.blockTitle}>插件 <span className={styles.count}>{snapshot.plugins.length}</span></h3>
      <p className={styles.hint}>停用会校验受影响的依赖与活动状态；历史数据保留。</p>
      <div className={`${styles.columnHeading} ${styles.pluginColumns}`} aria-hidden="true"><span>插件</span><span className={styles.version}>版本</span><span>启用状态</span><span className={styles.end}>配置</span></div>
      <ul className={styles.list}>
        {snapshot.plugins.map(plugin => {
          const editing = editor?.plugin === plugin;
          const failed = failure?.scope === 'plugin' && failure.plugin === plugin;
          const name = toggleTarget(plugin);
          const enabled = switching?.plugin === plugin ? switching.enabled : plugin.enabled;
          return <li key={keyOf(plugin)} className={styles.row} data-plugin={keyOf(plugin)}>
            <div className={`${styles.grid} ${styles.pluginColumns}`}>
              <div className={styles.identity}>
                <div className={styles.title}>
                  <strong>{plugin.id}</strong>
                  {/* Narrow widths fold the version column into the title. */}
                  <code className={`${styles.code} ${styles.folded}`}>{plugin.version}</code>
                  {!plugin.selected && <span className={styles.tag} data-status="available">{CANDIDATE}</span>}
                </div>
                <p className={styles.meta}>依赖：{requirements(plugin)} · 申请能力：{plugin.capabilities.join('、') || '无'}</p>
              </div>
              <code className={`${styles.code} ${styles.version}`}>{plugin.version}</code>
              <div className={styles.controls}>
                <Segmented size="sm" label={`${name} 启用状态`} value={plugin.selected ? enabled ? 'on' : 'off' : undefined} pick={value => void toggle(plugin, value === 'on')} choices={[
                  { value: 'on', label: '启用', name: `启用 ${name}`, on: true, disabled: dirty || pending },
                  { value: 'off', label: '停用', name: `停用 ${name}`, disabled: dirty || pending || !plugin.selected },
                ]} />
                {plugin.configSchema !== undefined && <button type="button" className={styles.button} aria-label={`配置 ${keyOf(plugin)}`} aria-expanded={editing} onClick={() => edit(plugin)}>配置</button>}
              </div>
            </div>
            {(editing || failed) && <div className={styles.detail}>
              {failed && <p role="alert" className={styles.alert}>{failure.message}</p>}
              {editing && <form className={styles.editor} onSubmit={event => { event.preventDefault(); configure(); }}>
                <label className={styles.field}>JSON 配置<textarea aria-label="JSON 配置" value={editor.text} spellCheck={false} onChange={event => setEditor({ plugin, text: event.target.value })} /></label>
                <div className={styles.editorActions}>
                  <button type="submit" className={`${styles.button} ${styles.primary}`} disabled={pending || dirty}>保存插件配置</button>
                  <details className={styles.schema}><summary>配置约束</summary><pre>{JSON.stringify(plugin.configSchema ?? { type: 'object', additionalProperties: false }, null, 2)}</pre></details>
                </div>
              </form>}
            </div>}
          </li>;
        })}
      </ul>
    </section>}

    {tab === 'providers' && <section className={styles.block} aria-labelledby={providersTitle}>
      <h3 id={providersTitle} className={styles.blockTitle}>界面提供者</h3>
      <p className={styles.hint}>有多个候选提供者时才出现切换按钮；更改在保存后生效。</p>
      <div className={`${styles.columnHeading} ${styles.pairColumns}`} aria-hidden="true"><span>契约</span><span>提供者</span></div>
      <ul className={styles.list}>
        {Object.entries(composition.providers).map(([contract, current]) => {
          // A selection no enabled plugin offers stays listed rather than silently dropping out of the draft.
          const choices = providers.filter(item => item.contract === contract).map(item => item.key);
          if (!choices.includes(current)) choices.unshift(current);
          return <li key={contract} className={styles.row}>
            <div className={`${styles.grid} ${styles.pairColumns}`}>
              <code className={`${styles.code} ${styles.subject}`}>{contract}</code>
              {choices.length === 1
                // Nothing to pick from, so no control to click: the only provider is shown as it stands.
                ? <span className={styles.value}>{current}</span>
                : <Segmented mono label={contract} value={current} choices={choices.map(choice => ({ value: choice, label: choice }))} pick={choice => choose(contract, choice)} />}
            </div>
          </li>;
        })}
      </ul>
    </section>}

    {tab === 'extensions' && <section className={styles.block} aria-labelledby={extensionsTitle}>
      <h3 id={extensionsTitle} className={styles.blockTitle}>扩展顺序与显示</h3>
      <p className={styles.hint}>同一目标下的扩展按顺序排列；更改在保存后生效。</p>
      <div className={`${styles.columnHeading} ${styles.controlColumns}`} aria-hidden="true"><span>扩展</span><span className={styles.end}>顺序与显示</span></div>
      <ul className={styles.list}>
        {extensions.map(extension => {
          const value = composition.extensions.find(item => item.id === extension.id) ?? { order: extension.order, hidden: false };
          return <li key={extension.id} className={styles.row} data-extension={extension.id}>
            <div className={`${styles.grid} ${styles.controlColumns}`}>
              <div className={styles.identity}>
                <div className={styles.title}><strong>{extension.label ?? extension.id}</strong></div>
                <p className={styles.meta}>{extension.label ? `${extension.id} · ` : ''}{extension.target}</p>
              </div>
              <div className={styles.controls}>
                <input className={styles.order} type="number" aria-label={`${extension.id} 顺序`} value={value.order} onChange={event => preference(extension.id, { order: Number(event.target.value) })} />
                <Segmented size="sm" label={`${extension.id} 显示状态`} value={value.hidden ? 'hidden' : 'shown'} pick={next => preference(extension.id, { hidden: next === 'hidden' })} choices={[
                  { value: 'shown', label: '显示', name: `显示 ${extension.id}` },
                  { value: 'hidden', label: '隐藏', name: `隐藏 ${extension.id}` },
                ]} />
              </div>
            </div>
          </li>;
        })}
      </ul>
    </section>}

    {/* The draft follows the reader: it can be saved from any table, and never gets lost behind one. */}
    {(tab !== 'plugins' || dirty) && <footer className={styles.saveBar}>
      <p className={styles.note}>仅界面选择不会停止服务器运行。<span className={styles.repair}>本地修复：<code>pnpm aork profile apply &lt;file&gt; --data-dir &lt;directory&gt;</code></span></p>
      {failure?.scope === 'composition' && <p role="alert" className={styles.alert}>{failure.message}</p>}
      <div className={styles.saveActions}>
        {/* Both keep their space while clean, so the bar does not change height the moment a choice does. */}
        <span className={styles.unsaved} role="status">{dirty ? tab === 'plugins' ? '有未保存的界面组合，保存或撤销后才能更改插件' : '有未保存的更改' : ''}</span>
        <button type="button" className={dirty ? styles.button : `${styles.button} ${styles.hidden}`} disabled={pending || !dirty} onClick={() => { setComposition(structuredClone(snapshot.profile.ui)); setFailure(undefined); }}>撤销更改</button>
        <button type="button" className={`${styles.button} ${styles.primary}`} disabled={pending || !dirty} onClick={() => void run('plugins.compose', { ui: composition }, '无法保存界面组合', { scope: 'composition' })}>保存界面组合</button>
      </div>
    </footer>}
  </>;
}

export function activate(context: ClientPluginContext) {
  context.registerView('management', Management);
  context.registerExtension('section', ({ runtime }) => runtime.renderView('aork.plugins.management@1'));
}
