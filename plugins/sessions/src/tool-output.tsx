import { Fragment, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import type { ToolDisplay, ToolOutputBlock } from '@aork/contracts/session';
import { EditIcon, ReadIcon, TerminalIcon } from './kit/icons.js';
import css from './tool-output.module.css';

type Diff = Extract<ToolOutputBlock, { type: 'diff' }>;
type OutputReference = Exclude<ToolOutputBlock, Diff>;

const referenceLabels: Record<OutputReference['type'], string> = {
  terminal: '终端',
  image: '图片',
  audio: '音频',
  resource: '资源',
  unsupported: '未知输出类型',
};

const lineMarks: Record<Diff['lines'][number]['kind'], string> = {
  context: '',
  add: '+',
  remove: '−',
};

export function ToolDiffPreview({ diff }: { diff: Diff }) {
  return <>
    {diff.lines.length > 0 && <div className={css.code} role="region" aria-label="文件差异片段" tabIndex={0}>
      {diff.lines.map((line, index) => {
        const previous = diff.lines[index - 1];
        const gap = previous && (
          (line.oldLine !== undefined && previous.oldLine !== undefined && line.oldLine > previous.oldLine + 1) ||
          (line.newLine !== undefined && previous.newLine !== undefined && line.newLine > previous.newLine + 1)
        );
        return <Fragment key={index}>
          {gap && <div className={css.gap} aria-label="省略未改动的行">⋯</div>}
          <div className={css.line} data-change={line.kind}>
            <span className={css.lineNumber} title="修改前片段行号" aria-hidden="true">{line.oldLine}</span>
            <span className={css.lineNumber} title="修改后片段行号" aria-hidden="true">{line.newLine}</span>
            <span className={css.lineMark}>{lineMarks[line.kind]}</span>
            <code>
              {line.text}
              {line.ending && <span className={css.lineEnding}>{line.ending === 'crlf' ? 'CRLF' : '末尾无换行'}</span>}
            </code>
          </div>
        </Fragment>;
      })}
    </div>}
    {diff.truncated && <p className={css.note}>{diff.lines.length ? '仅显示部分差异' : '无法预览此片段'}</p>}
  </>;
}

function FileDiff({ path, diffs }: { path: string; diffs: Diff[] }) {
  const additions = diffs.reduce((total, diff) => total + diff.additions, 0);
  const deletions = diffs.reduce((total, diff) => total + diff.deletions, 0);
  const hasPreview = diffs.some(diff => diff.lines.length > 0 || diff.truncated);
  return <section className={css.file}>
    <header className={css.fileHeader}>
      <EditIcon size={16} />
      <code className={css.path} title={path}>{path}</code>
      {(additions > 0 || deletions > 0) && <span className={css.counts}>
        {additions > 0 && <span className={css.added} title={`新增 ${additions} 行`}>+{additions}</span>}
        {deletions > 0 && <span className={css.removed} title={`删除 ${deletions} 行`}>−{deletions}</span>}
      </span>}
    </header>
    {!hasPreview && <p className={css.note}>没有文本变化</p>}
    {hasPreview && diffs.map((diff, index) => <ToolDiffPreview key={index} diff={diff} />)}
  </section>;
}

function ToolStructuredOutput({ output }: Pick<ToolDisplay, 'output'>) {
  const files = new Map<string, Diff[]>();
  const references: OutputReference[] = [];
  for (const block of output ?? []) {
    if (block.type !== 'diff') {
      references.push(block);
      continue;
    }
    const diffs = files.get(block.path);
    if (diffs) diffs.push(block);
    else files.set(block.path, [block]);
  }
  return <>
    {files.size > 0 && <section className={css.section}>
      <h4>文件变更</h4>
      {[...files].map(([path, diffs]) => <FileDiff key={path} path={path} diffs={diffs} />)}
    </section>}
    {references.length > 0 && <section className={css.section}>
      <h4>其他输出</h4>
      <ul className={css.references}>
        {references.map((reference, index) => <li key={index}>
          {reference.type === 'terminal' ? <TerminalIcon size={16} /> : <ReadIcon size={16} />}
          <span>{referenceLabels[reference.type]}</span>
          {reference.type === 'resource' && reference.name && <span className={css.referenceName}>{reference.name}</span>}
        </li>)}
      </ul>
    </section>}
  </>;
}

/** A five-line viewport that follows live output until the reader scrolls back. */
function CommandResult({ text, active }: { text: string; active: boolean }) {
  const viewport = useRef<HTMLDivElement>(null);
  const previousTop = useRef(0);
  const streamed = useRef(false);
  const [snapshot, setSnapshot] = useState<string>();
  const display = snapshot ?? text;

  useLayoutEffect(() => {
    const element = viewport.current;
    if (active) streamed.current = true;
    if (!element || !streamed.current || snapshot !== undefined) return;
    element.scrollTop = element.scrollHeight;
    previousTop.current = element.scrollTop;
  }, [text, active, snapshot]);

  return <div ref={viewport} className={`${css.viewport} ${css.commandResult}`} role="region" aria-label="命令输出" tabIndex={0}
    data-following={snapshot === undefined}
    onScroll={event => {
      const element = event.currentTarget;
      const atBottom = element.scrollHeight - element.scrollTop - element.clientHeight <= 8;
      if (snapshot !== undefined && atBottom) setSnapshot(undefined);
      else if (snapshot === undefined && streamed.current && !atBottom && element.scrollTop < previousTop.current) setSnapshot(display);
      previousTop.current = element.scrollTop;
    }}>
    <pre className={css.text} data-monospace>{display}</pre>
  </div>;
}

export function ToolOutputContent({ tool, active = false, renderCopy }: {
  tool: ToolDisplay;
  active?: boolean | undefined;
  renderCopy?: (value: string, label: string) => ReactNode;
}) {
  const execution = tool.kind === 'execute';
  const failed = tool.status === 'failed';
  if (!tool.input && !tool.text && !tool.output?.length && !tool.outputTruncated) return null;

  return <div className={css.details} data-tool-details data-execution={execution || undefined}>
    {tool.input && <section className={css.section}>
      <header className={css.sectionHeader}><h4>输入</h4>{renderCopy?.(tool.input, '复制输入')}</header>
      <pre className={`${css.viewport} ${css.text}`} data-monospace tabIndex={0}>{tool.input}</pre>
    </section>}
    <ToolStructuredOutput output={tool.output} />
    {tool.text && <section className={css.section} data-error={failed || undefined}>
      <header className={css.sectionHeader}><h4>{failed ? '错误' : '输出'}</h4>{renderCopy?.(tool.text, '复制输出')}</header>
      {execution ? <CommandResult text={tool.text} active={active} /> :
        <pre className={`${css.viewport} ${css.text}`} tabIndex={0} data-monospace={tool.kind === 'read' || undefined}>{tool.text}</pre>}
    </section>}
    {tool.outputTruncated && <p className={css.note}>仅显示部分工具输出</p>}
  </div>;
}
