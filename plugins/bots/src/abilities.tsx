import { useState } from 'react';
import { Icon } from './panel-parts.js';
import { catalog } from './abilities-catalog.js';
import type { Ability } from './import-plan.js';
import css from './setup.module.css';

export function Abilities({ entries, onChange }: { entries: Ability[]; onChange(entries: Ability[]): void }) {
  const [picked, setPicked] = useState('');
  function add() {
    onChange([...entries, { name: picked, text: picked && Object.hasOwn(catalog, picked) ? catalog[picked as keyof typeof catalog] : '' }]);
    setPicked('');
  }
  return <details className={css.abilities}>
    <summary>能力{entries.length > 0 && ' · ' + entries.length}</summary>
    <p className={css.hint}>每次对话都会附带这些说明，包括自动化任务。最多 8 项，总计 12000 个字符。</p>
    {entries.map((item, index) => <div key={index}>
      <div>
        <input aria-label={`能力 ${index + 1} 名称`} placeholder="能力名称" maxLength={60} value={item.name}
          onChange={event => onChange(entries.with(index, { ...item, name: event.target.value }))} />
        <button type="button" className={css.icon} aria-label={'移除能力 ' + (item.name || index + 1)}
          onClick={() => onChange(entries.filter((_, n) => n !== index))}><Icon name="bin" /></button>
      </div>
      <textarea aria-label={`能力 ${index + 1} 说明`} placeholder="说明这项能力适用的任务、工作步骤和输出要求。"
        maxLength={4000} value={item.text} onChange={event => onChange(entries.with(index, { ...item, text: event.target.value }))} />
    </div>)}
    {entries.length < 8 && <div>
      <select aria-label="能力模板" value={picked} onChange={event => setPicked(event.target.value)}>
        <option value="">自定义能力</option>
        {Object.keys(catalog).map(name => <option key={name} disabled={entries.some(entry => entry.name === name)}>{name}</option>)}
      </select>
      <button type="button" disabled={!!picked && entries.some(entry => entry.name === picked)} onClick={add}><Icon name="plus" />添加能力</button>
    </div>}
  </details>;
}
