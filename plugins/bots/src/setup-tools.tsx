import { useEffect, useState } from 'react';
import { TOOL_LIMITS, type ToolCatalogEntry, type ToolRef } from '@aork/contracts/tools';
import type { UiRuntime } from '@aork/sdk/client';
import { botTools } from './bot-tool-refs.js';
import css from './setup-tools.module.css';

export const workspaceToolLimit = (toolsEnabled: boolean, appsEnabled: boolean) =>
  TOOL_LIMITS.selection - (toolsEnabled ? botTools.length : 0) - Number(appsEnabled);

export function WorkspaceTools({ runtime, workspace, value, toolsEnabled, appsEnabled, onChange }: {
  runtime: UiRuntime; workspace: string | undefined; value: ToolRef[]; toolsEnabled: boolean; appsEnabled: boolean; onChange(next: ToolRef[]): void;
}) {
  const [catalog, setCatalog] = useState<ToolCatalogEntry[]>();
  const [loading, setLoading] = useState(true);
  const [revision, retry] = useState(0);
  const [filter, setFilter] = useState('');
  useEffect(() => {
    let active = true;
    setLoading(true);
    void runtime.query<{ tools: ToolCatalogEntry[] }>('tools.catalog', { cache: 'reload' }).then(result => {
      if (active) setCatalog(result.tools.filter(tool => tool.ownerPluginId !== 'bots' && !tool.id.startsWith('bots.')));
    }).catch(() => { if (active) setCatalog(undefined); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [runtime, revision]);

  const limit = workspaceToolLimit(toolsEnabled, appsEnabled);
  const matching = (a: ToolRef, b: ToolRef) => a.id === b.id && a.definitionVersion === b.definitionVersion;
  const stale = value.filter(ref => !catalog?.some(item => matching(item, ref)));
  const needle = filter.trim().toLowerCase();
  const shown = catalog?.filter(tool => [tool.title, tool.description, tool.id].some(text => text.toLowerCase().includes(needle)));
  const remove = (id: string) => value.filter(tool => tool.id !== id);
  return <details className={css.tools}>
    <summary>工作台工具 · {value.length} / {limit}{!loading && stale.length > 0 && ' · 需检查'}</summary>
    <p>仅授予「{workspace ?? '尚未选择工作区'}」内新建的主会话、普通会话和自动化会话。群聊、Worker 和外部请求不使用这些工具。切换工作区会清空选择。</p>
    <p>需要 Agent 支持 MCP。最多 {TOOL_LIMITS.selection} 项{toolsEnabled && `，Bot 工具占用 ${botTools.length} 项`}{appsEnabled && '，应用工具占用 1 项'}。勾选可写工具后，自动化也能使用它。</p>
    {loading ? <p role="status">正在加载工作台工具…</p> : <>
      {!catalog && <p role="alert">无法读取工作台工具。<button type="button" onClick={() => retry(revision + 1)}>重试</button></p>}
      {stale.map(ref => <div className={css.unavailable} key={ref.id}>
        <span>{ref.id} · {ref.definitionVersion} · {catalog ? '此版本不可用' : '未能验证'}</span>
        <button type="button" aria-label={'移除 ' + ref.id} onClick={() => onChange(remove(ref.id))}>移除</button>
      </div>)}
      {catalog && catalog.length > 5 && <input type="search" aria-label="搜索工作台工具" placeholder="名称、插件或用途" value={filter}
        onKeyDown={event => { if (event.key === 'Enter') event.preventDefault(); }} onChange={event => setFilter(event.target.value)} />}
      {shown && !shown.length && <p>{catalog?.length ? '没有匹配的工具。' : '当前工作台没有其他可用工具。'}</p>}
      <div className={css.options}>
        {shown?.map(tool => {
          const selected = value.some(entry => matching(entry, tool));
          const other = remove(tool.id);
          return <label key={tool.id}>
            <input type="checkbox" checked={selected} aria-label={tool.title} disabled={!selected && (!workspace || other.length >= limit)}
              onChange={event => onChange(event.target.checked ? [...other, { id: tool.id, definitionVersion: tool.definitionVersion }] : other)} />
            <span>{tool.title}<small>{tool.id} · {tool.definitionVersion}</small><small>{tool.description}</small></span>
            <strong data-access={tool.access}>{tool.access === 'write' ? '可写' : '只读'}</strong>
          </label>;
        })}
      </div>
      {value.length > 0 && <button type="button" onClick={() => onChange([])}>清空工具选择</button>}
    </>}
  </details>;
}
