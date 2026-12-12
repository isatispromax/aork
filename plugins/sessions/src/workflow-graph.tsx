// Copyright 2026 Z.AI Co., Ltd
// SPDX-License-Identifier: Apache-2.0
// Adapted for Aork from ZCode's WorkflowTimelineStation, WorkflowTimelineArcs,
// WorkflowAgentPill, WorkflowAgentFace and roster-model. Aork supplies its own phase
// and Agent state, and opens additional Agents inline if the inspector is unavailable.

import { useEffect, useId, useRef, useState } from 'react';
import type { WorkflowDetail } from '@aork/contracts/session';
import { ChevronDownIcon, StateDot, type StateDotState } from './kit/index.js';
import { ARC_BASE, ARC_LANE, MARK_X, PILL_GAP, PILL_HEIGHT, RAIL_ROW, STATION_PITCH, STATION_WIDTH,
  arcPath, arcTerminalOffsets, assignArcLanes, foldPhaseBands, forkPath, mergePath } from './workflow-graph-geometry.js';
import { railLedges, stationScrollLeft } from './workflow-graph-ledge.js';
import css from './workflow.module.css';

interface GraphNode {
  id: string | undefined;
  index: number;
  label: string;
  state: string;
  tone: StateDotState;
  settled: boolean;
}

interface GraphPhase {
  index: number;
  title: string;
  nodes: readonly GraphNode[];
  alongside?: readonly number[] | undefined;
}

const FACE_COLORS = ['#54B9A6', '#F19D38', '#6464EF', '#885CF5', '#3C82F6', '#ED712E', '#EB4699', '#5BC67A', '#EA4045'];
const toneLabels: Record<StateDotState, string> = { idle: '等待中', ongoing: '运行中', done: '已完成', error: '有失败步骤', warning: '有暂停或取消的步骤' };

function AgentEyes({ tone }: { tone: StateDotState }) {
  if (tone === 'idle' || tone === 'warning') return [5, 10, 15].map(cx => <circle key={cx} cx={cx} cy="10" r="1.5" />);
  return [7, 13].map((x, i) => {
    if (tone === 'done') return <path key={x} transform={`translate(${x} 0)`} d="M0 11 V8 A2 2 0 0 1 4 8 V11 Z" />;
    if (tone === 'error') {
      const shape = i === 0 ? 'M0 8 L4 6 V10 A2 2 0 0 1 0 10 Z' : 'M0 6 L4 8 V10 A2 2 0 0 1 0 10 Z';
      return <path key={x} transform={`translate(${x} 0)`} d={shape} />;
    }
    return <rect key={x} x={x} y="6" width="4" height="6" rx="2" />;
  });
}

function AgentFace({ node, color }: { node: GraphNode; color: string }) {
  const { tone } = node;
  return <svg className={css.graphAvatar} data-tone={tone} width="16" height="16" viewBox="0 0 20 20" aria-hidden="true">
    <rect fill={color} height={20} rx={7} width={20} />
    <g className={css.graphEyes} fill="white"><AgentEyes tone={tone} /></g>
    {tone === 'done' && <g data-subagent-completion-badge>
      <circle cx="3" cy="17" r="5.5" fill="var(--aork-success)" stroke="var(--aork-surface)" strokeWidth="1.5" />
      <path d="m0.5 17 1.7 1.7 3.3-3.4"
        fill="none" stroke="white" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
    </g>}
  </svg>;
}

function FailureMark() {
  return <svg className={css.graphFailure} width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" aria-hidden="true">
    <circle cx="8" cy="8" r="6.5" /><path d="m6 6 4 4m0-4-4 4" />
  </svg>;
}

function OpenIcon({ className }: { className?: string | undefined }) {
  return <svg className={className} aria-hidden="true" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
    <path d="M4 12 12 4m-6 0h6v6" />
  </svg>;
}

export function AgentPill({ node, reveal }: { node: GraphNode; reveal(index: number): void }) {
  const { tone } = node;
  return <button type="button" className={css.graphNode} data-state={tone} data-workflow-agent-pill style={{ height: PILL_HEIGHT }}
    onClick={() => reveal(node.index)} aria-label={`查看 ${node.label}，${node.state}`} title={`${node.label} · ${node.state}`}>
    <AgentFace node={node} color={colorOf(node)} />
    <span className={css.graphName}>{node.label}</span>
    <span className={css.graphPillTail} aria-hidden="true">
      {tone !== 'done' && tone !== 'idle' && <span key={tone} className={css.graphPillStatus}>
        {tone === 'error' ? <FailureMark /> : <StateDot state={tone} size={14} />}
      </span>}
      <OpenIcon className={css.graphPillOpen} />
    </span>
  </button>;
}

// Six rows fit the card. Keep active and failed Agents in view when a seventh arrives.
const pinnedCount = 5;
function stationRoster(nodes: readonly GraphNode[]) {
  if (nodes.length <= pinnedCount + 1) return { pinned: nodes, rest: [] };
  const rank = (node: GraphNode) => node.tone === 'ongoing' ? 0 : node.tone === 'error' ? 1 : 2;
  const pinned = [...nodes].sort((a, b) => rank(a) - rank(b)).slice(0, pinnedCount);
  const rest = nodes.filter(node => !pinned.includes(node));
  return { pinned, rest };
}

function colorOf(node: GraphNode) { return FACE_COLORS[node.index % FACE_COLORS.length]!; }

function MoreAgents({ nodes, open, toggle }: {
  nodes: readonly GraphNode[];
  open: boolean | undefined;
  toggle(): void;
}) {
  const order: StateDotState[] = ['error', 'ongoing', 'warning', 'idle', 'done'];
  const deck = [...nodes].sort((a, b) => order.indexOf(a.tone) - order.indexOf(b.tone)).slice(0, 3);
  const failed = nodes.filter(node => node.tone === 'error').length;
  return <button type="button" className={css.graphNode} data-workflow-more={nodes.length}
    aria-expanded={open} style={{ height: PILL_HEIGHT }} onClick={toggle}>
    <span className={css.graphDeck}>
      {deck.map(node => <AgentFace key={node.index} node={node} color={colorOf(node)} />)}
    </span>
    <span className={css.graphName}>{open ? '收起' : '还有'} {nodes.length} 个</span>
    {!open && failed > 0 && <span className={css.graphFailedCount}><FailureMark />{failed}<span className={css.srOnly}> 个失败</span></span>}
    {open === undefined ? <OpenIcon /> : <ChevronDownIcon size={14} className={css.graphMoreIcon} />}
  </button>;
}

function stationTone(nodes: readonly GraphNode[]): StateDotState {
  if (nodes.some(node => node.tone === 'ongoing')) return 'ongoing';
  if (nodes.some(node => node.tone === 'error')) return 'error';
  if (nodes.some(node => node.tone === 'warning')) return 'warning';
  return nodes.length > 0 && nodes.every(node => node.tone === 'done') ? 'done' : 'idle';
}

function railInk(source: StateDotState, target: StateDotState) {
  if (source !== 'done' || target === 'idle') return 'faint';
  return target === 'ongoing' ? 'march' : 'strong';
}

export function WorkflowGraph({ phases, edges, expanded, reveal, openPhase }: {
  phases: readonly GraphPhase[];
  edges: WorkflowDetail['edges'];
  expanded: boolean;
  reveal(index: number): void;
  openPhase?: ((index: number) => boolean) | undefined;
}) {
  const marker = useId();
  const viewport = useRef<HTMLDivElement>(null);
  const [ledges, setLedges] = useState(() => railLedges(0, 0, 0, 0));
  const [openRosters, setOpenRosters] = useState<ReadonlySet<number>>(new Set());
  function toggleRoster(index: number) {
    if (!openRosters.has(index) && openPhase?.(index)) return;
    setOpenRosters(previous => {
      const next = new Set(previous);
      if (next.has(index)) next.delete(index);
      else next.add(index);
      return next;
    });
  }
  const columns = new Map(phases.map((phase, column) => [phase.index, column]));
  const alongside = phases.map(phase => (phase.alongside ?? []).flatMap(index => {
    const column = columns.get(index);
    return column === undefined ? [] : [column];
  }));
  const bands = foldPhaseBands(alongside);
  const trackCount = Math.max(1, ...bands.map(band => band.tracks.length));
  const trackByColumn = new Map<number, number>();
  for (const band of bands) band.tracks.forEach((members, track) => members.forEach(column => trackByColumn.set(column, track)));
  const trackOf = (column: number) => trackByColumn.get(column) ?? 0;
  const tones = phases.map(phase => stationTone(phase.nodes));
  const activeColumn = tones.lastIndexOf('ongoing');

  // Keep every dependency in the phase graph. In-column links use the visible row order.
  const rosters = phases.map(phase => {
    const { pinned, rest } = stationRoster(phase.nodes);
    const open = openRosters.has(phase.index);
    const rows = rest.length ? [...pinned, 'more' as const, ...(open ? rest : [])] : pinned;
    return { rows, rest, open };
  });
  const knownNodes = new Map<string, { column: number; row: number; node: GraphNode }>();
  phases.forEach((phase, column) => phase.nodes.forEach(node => {
    if (node.id) knownNodes.set(node.id, { column, row: rosters[column]!.rows.indexOf(node), node });
  }));
  const links = (edges ?? []).flatMap(edge => {
    const from = knownNodes.get(edge.from);
    const to = knownNodes.get(edge.to);
    return from && to && from !== to ? [{ from, to, key: `${edge.from}>${edge.to}` }] : [];
  });

  const phaseLinks = new Map<string, { from: number; to: number }>();
  for (const { from, to } of links) {
    if (from.column !== to.column) phaseLinks.set(`${from.column}>${to.column}`, { from: from.column, to: to.column });
  }
  const ordinaryRail = ({ from, to }: { from: number; to: number }) => to === from + 1 && trackOf(from) === trackOf(to);
  const arcs = assignArcLanes([...phaseLinks.values()].filter(link => !ordinaryRail(link)));
  const offsets = arcTerminalOffsets(arcs);
  const leading = Math.max(14 + (trackCount - 1) * 8, 8 - MARK_X - Math.min(0, ...offsets.takeoff, ...offsets.landing));
  const stationX = (column: number) => leading + column * STATION_PITCH;
  const lampX = (column: number) => stationX(column) + MARK_X;
  const arcFloor = arcs.length === 0 ? 6 + RAIL_ROW / 2 : 8 + ARC_BASE + ARC_LANE * Math.max(...arcs.map(arc => arc.lane));
  const mainY = arcFloor + (trackCount - 1) * RAIL_ROW;
  const stationY = (column: number) => mainY - trackOf(column) * RAIL_ROW;
  const captionY = bands.length > 0 ? mainY + RAIL_ROW : mainY;
  const pillsTop = captionY + RAIL_ROW / 2 + 8;
  const width = stationX(phases.length - 1) + Math.max(STATION_WIDTH, MARK_X + Math.max(0, ...offsets.takeoff, ...offsets.landing)) + 14;
  const rows = expanded ? Math.max(0, ...rosters.map(roster => roster.rows.length)) : 0;
  const height = pillsTop + (rows ? rows * (PILL_HEIGHT + PILL_GAP) - PILL_GAP : 0) + 8;

  useEffect(() => {
    const element = viewport.current;
    if (!element) return;
    const update = () => {
      const { scrollLeft, clientWidth, scrollWidth } = element;
      const next = railLedges(phases.length, leading, scrollLeft, clientWidth);
      // Move the mask with the scroll position without rendering the whole graph for every pixel.
      element.style.setProperty('--view-left', `${scrollLeft}px`);
      element.style.setProperty('--view-width', `${clientWidth}px`);
      element.style.setProperty('--fade-start', scrollLeft > 2 ? '40px' : '0px');
      element.style.setProperty('--fade-end', scrollLeft + clientWidth < scrollWidth - 2 ? '40px' : '0px');
      element.style.setProperty('--ledge-start', `${next.startWidth}px`);
      element.style.setProperty('--ledge-end', `${next.endWidth}px`);
      setLedges(previous => previous.start === next.start && previous.end === next.end && previous.limit === next.limit ? previous : next);
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(element);
    element.addEventListener('scroll', update, { passive: true });
    return () => {
      observer.disconnect();
      element.removeEventListener('scroll', update);
    };
  }, [width, leading, phases.length]);

  useEffect(() => {
    const element = viewport.current;
    if (!element || activeColumn < 0 || element.scrollWidth <= element.clientWidth) return;
    element.scrollTo({ left: stationScrollLeft(activeColumn, leading, element.clientWidth),
      behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth' });
  }, [activeColumn, leading]);

  if (!phases.length) return null;

  function ledge(side: 'start' | 'end') {
    const size = Math.min(ledges[side], phases.length);
    if (!size) return null;
    const more = Math.max(0, size - ledges.limit);
    const first = side === 'start' ? more : phases.length - size;
    const count = more > 0 && <span className={css.ledgeCount}>+{more}</span>;
    return <div className={css.ledge} data-workflow-ledge={side} role="group" style={{ top: mainY }}
      aria-label={`${side === 'start' ? '前面' : '后面'}的 ${size} 个阶段`} onClick={event => event.stopPropagation()}>
      {side === 'start' && count}
      {Array.from({ length: size - more }, (_, k) => {
        const index = first + k;
        const phase = phases[index]!;
        const tone = tones[index]!;
        const label = `${phase.title} · ${phase.nodes.length ? toneLabels[tone] : '暂无执行记录'}`;
        return <button key={phase.index} type="button" aria-label={label} title={label} data-station-index={index}
          onClick={() => {
            const element = viewport.current!;
            element.focus({ preventScroll: true });
            element.scrollTo({ left: stationScrollLeft(index, leading, element.clientWidth),
              behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth' });
          }}>
          <span className={css.graphLamp} data-state={tone} aria-hidden="true" />
        </button>;
      })}
      {side === 'end' && count}
    </div>;
  }

  let ordinal = 0;
  // The neutral timeline rail records phase order. Only reported dependencies carry arrowheads.
  return <>
    <div ref={viewport} className={css.graphViewport} role="region" aria-label="工作流关系图" tabIndex={0}
      onKeyDown={event => {
        if (event.target !== event.currentTarget || (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight')) return;
        const element = event.currentTarget;
        if (element.scrollWidth <= element.clientWidth) return;
        event.preventDefault();
        element.scrollBy({ left: event.key === 'ArrowLeft' ? -STATION_PITCH : STATION_PITCH,
          behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth' });
      }}
      data-expanded={expanded}>
      <div className={css.ledges}>{ledge('start')}{ledge('end')}</div>
      <div className={css.graphCanvas} style={{ width, height, '--rail-height': `${pillsTop - 8}px` } as React.CSSProperties}>
        <svg className={css.graphEdges} width={width} height={height} viewBox={`0 0 ${width} ${height}`} aria-hidden="true">
          <defs>
            <marker id={marker} viewBox="0 0 8 8" refX="7" refY="4" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
              <path d="M0,0.5 L7,4 L0,7.5 Z" fill="context-stroke" />
            </marker>
          </defs>
          {phases.slice(1).map((phase, from) => {
            const to = from + 1;
            const link = phaseLinks.get(`${from}>${to}`);
            const linked = link !== undefined && ordinaryRail(link);
            if (!linked && !bands.length) return null;
            if (trackOf(from) !== trackOf(to)) return <path key={phase.index} data-workflow-rail="order" d={`M${lampX(from) + 8},${mainY} H${lampX(to) - 8}`} />;
            const start = bands.length > 0 ? lampX(from) + 8 : stationX(from) + STATION_WIDTH - 8;
            return <path key={phase.index} data-workflow-rail={linked ? 'dependency' : 'order'}
              data-workflow-link={linked ? 'next' : undefined} data-ink={linked ? railInk(tones[from]!, tones[to]!) : undefined}
              markerEnd={linked ? `url(#${marker})` : undefined} d={`M${start},${stationY(from)} H${lampX(to) - 8}`} />;
          })}
          {bands.map(band => {
            const main = band.tracks[0]!;
            const start = stationX(band.from) - 8 * Math.max(0, band.tracks.length - 2) - 4;
            const end = stationX(band.to) + STATION_WIDTH + 12;
            return <g key={band.from} data-workflow-rail="parallel">
              <path d={`M${start},${mainY} H${lampX(main[0]!) - 8}`} />
              <path d={`M${lampX(main.at(-1)!) + 8},${mainY} H${end}`} />
            </g>;
          })}
          {bands.flatMap(band => band.tracks.slice(1).map((members, index) => {
            const track = index + 1;
            const head = members[0]!;
            const last = members.at(-1)!;
            const y = stationY(head);
            const fork = stationX(band.from) - 8 * index;
            const merge = stationX(band.to) + STATION_WIDTH - 8 * (band.tracks.length - 1 - track);
            return <g key={`${band.from}:${track}`} data-workflow-rail="parallel">
              <path data-workflow-junction="fork" d={forkPath(fork, mainY, lampX(head) - 7, y)} />
              {members.slice(1).map((column, i) => <path key={column} d={`M${lampX(members[i]!) + 8},${y} H${lampX(column) - 8}`} />)}
              <path data-workflow-junction="merge" d={mergePath(merge, mainY, lampX(last) + 8, y)} />
            </g>;
          }))}
          {bands.length > 0 && phases.map((phase, column) => trackOf(column) > 0 && <path key={phase.index} data-workflow-rail="guide"
            d={`M${lampX(column)},${stationY(column) + 7} V${captionY - RAIL_ROW / 2}`} />)}
          {arcs.map(({ from, to, lane }, index) => <path key={`${from}>${to}`} data-workflow-link={from > to ? 'back' : 'skip'}
            data-ink={railInk(tones[from]!, tones[to]!)} markerEnd={`url(#${marker})`}
            d={arcPath(lampX(from) + offsets.takeoff[index]!, stationY(from) - 7, lampX(to) + offsets.landing[index]!, stationY(to) - 9, arcFloor - ARC_BASE - ARC_LANE * lane)} />)}
          {expanded && links.filter(({ from, to }) => from.column === to.column && from.row >= 0 && to.row >= 0).map(({ from, to, key }, index) => {
            const x = stationX(from.column);
            const y = (row: number) => pillsTop + row * (PILL_HEIGHT + PILL_GAP) + PILL_HEIGHT / 2;
            return <path key={key} data-workflow-link="agent" data-ink={railInk(from.node.tone, to.node.tone)} markerEnd={`url(#${marker})`}
              d={`M${x},${y(from.row)} H${x - 5 - index % 3 * 3} V${y(to.row)} H${x - 1}`} />;
          })}
        </svg>
        {phases.map((phase, column) => {
          const showOrder = bands.length === 0 && column + 1 < phases.length && !phaseLinks.has(`${column}>${column + 1}`);
          const captionLeft = bands.length > 0 ? 12 : 34;
          const captionWidth = showOrder ? STATION_PITCH + MARK_X - 9 : STATION_WIDTH - 5;
          const settled = phase.nodes.filter(node => node.settled).length;
          const caption = phase.nodes.length ? toneLabels[tones[column]!] : '暂无执行记录';
          const roster = rosters[column]!;
          const folded = column < ledges.start || column >= phases.length - ledges.end;
          return <section key={phase.index} className={css.graphColumn} data-station-folded={folded || undefined} style={{ left: stationX(column), width: STATION_WIDTH }}>
            <span className={css.graphLamp} data-state={tones[column]} style={{ left: MARK_X, top: stationY(column) }} aria-hidden="true" />
            <h4 className={css.graphStation} aria-hidden={folded || undefined} data-workflow-station data-workflow-track={trackOf(column)} data-workflow-station-state={tones[column]}
              style={{ top: captionY - RAIL_ROW / 2, left: captionLeft, width: captionWidth - captionLeft, height: RAIL_ROW }}
              title={`${phase.title} · ${caption}`}>
              <span className={css.graphStationName}>{phase.title}</span>
              {phase.nodes.length > 0 && <span className={css.graphFraction} data-workflow-station-fraction>{settled}/{phase.nodes.length}</span>}
              {showOrder && <span className={css.graphOrder} data-workflow-rail="order" aria-hidden="true" />}
              <span className={css.srOnly}>{caption}</span>
            </h4>
            {expanded && roster.rows.length > 0 && <ul className={css.graphNodes} style={{ top: pillsTop, gap: PILL_GAP }}>
              {roster.rows.map(node => <li key={node === 'more' ? 'more' : node.id === undefined ? `legacy:${node.index}` : `agent:${node.id}`}
                style={{ animationDelay: `${ordinal++ * 30}ms` }}>
                {node === 'more'
                  ? <MoreAgents nodes={roster.rest} open={openPhase && !roster.open ? undefined : roster.open} toggle={() => toggleRoster(phase.index)} />
                  : <AgentPill node={node} reveal={reveal} />}
              </li>)}
            </ul>}
          </section>;
        })}
      </div>
    </div>
    {expanded && links.length > 0 && <ul className={css.srOnly} aria-label="执行依赖">
      {links.map(({ from, to, key }) => <li key={key}>{from.node.label} → {to.node.label}</li>)}
    </ul>}
  </>;
}
