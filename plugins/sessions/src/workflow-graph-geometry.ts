// Copyright 2026 Z.AI Co., Ltd
// SPDX-License-Identifier: Apache-2.0
// Adapted for Aork from ZCode's timeline-bands.ts, timeline-geometry.ts,
// WorkflowTimelineTracks.tsx and WorkflowTimelineArcs.tsx. Uses Aork's reported
// phase order, concurrent phase indexes and dependencies as graph input.

export const STATION_WIDTH = 168;
export const STATION_PITCH = STATION_WIDTH + 24;
export const MARK_X = 17;
export const RAIL_ROW = 24;
export const PILL_HEIGHT = 32;
export const PILL_GAP = 6;
export const ARC_LANE = 14;
export const ARC_BASE = 26;
const TERMINAL_PITCH = 10;

export interface PhaseBand {
  from: number;
  to: number;
  tracks: number[][];
}

/** Group explicitly overlapping phases and place each on the first compatible track. */
export function foldPhaseBands(alongside: readonly (readonly number[])[]): PhaseBand[] {
  const near = alongside.map(() => new Set<number>());
  for (const [i, members] of alongside.entries()) {
    for (const j of members) {
      if (!Number.isInteger(j) || j < 0 || j >= near.length || j === i) continue;
      near[i]!.add(j);
      near[j]!.add(i);
    }
  }

  const seen = new Set<number>();
  const spans: { from: number; to: number }[] = [];
  for (let root = 0; root < near.length; root++) {
    if (seen.has(root) || near[root]!.size === 0) continue;
    let from = root;
    let to = root;
    const stack = [root];
    seen.add(root);
    while (stack.length > 0) {
      const i = stack.pop()!;
      from = Math.min(from, i);
      to = Math.max(to, i);
      for (const j of near[i]!) {
        if (seen.has(j)) continue;
        seen.add(j);
        stack.push(j);
      }
    }
    spans.push({ from, to });
  }

  spans.sort((left, right) => left.from - right.from);
  const merged: typeof spans = [];
  for (const span of spans) {
    const last = merged.at(-1);
    if (last && span.from <= last.to) last.to = Math.max(last.to, span.to);
    else merged.push(span);
  }

  return merged.map(span => {
    const tracks: number[][] = [];
    for (let i = span.from; i <= span.to; i++) {
      const free = tracks.find(members => !members.some(member => near[i]!.has(member)));
      if (free) free.push(i);
      else tracks.push([i]);
    }
    return { ...span, tracks };
  });
}

interface Endpoints { from: number; to: number }
interface Arc extends Endpoints { lane: number }

/** Occupied intervals are closed: arcs sharing a station need different lanes. */
export function assignArcLanes<T extends Endpoints>(pairs: readonly T[]): (T & Arc)[] {
  const placed: { lo: number; hi: number; lane: number }[] = [];
  return [...pairs].sort((a, b) => Math.abs(a.from - a.to) - Math.abs(b.from - b.to)).map(pair => {
    const lo = Math.min(pair.from, pair.to);
    const hi = Math.max(pair.from, pair.to);
    const taken = new Set(placed.filter(other => Math.max(lo, other.lo) <= Math.min(hi, other.hi)).map(other => other.lane));
    let lane = 0;
    while (taken.has(lane)) lane++;
    placed.push({ hi, lane, lo });
    return { ...pair, lane };
  });
}

/** Reserve independent slots for incoming and outgoing arcs at the same lamp. */
export function arcTerminalOffsets(arcs: readonly Arc[]) {
  const takeoff = arcs.map(() => 0);
  const landing = arcs.map(() => 0);
  interface Terminal { arc: number; end: 'takeoff' | 'landing'; side: -1 | 1; lane: number }
  const byStation = new Map<number, Terminal[]>();
  const add = (station: number, terminal: Terminal) => {
    const list = byStation.get(station) ?? [];
    list.push(terminal);
    byStation.set(station, list);
  };
  arcs.forEach((arc, j) => {
    add(arc.from, { arc: j, end: 'takeoff', lane: arc.lane, side: arc.to > arc.from ? 1 : -1 });
    add(arc.to, { arc: j, end: 'landing', lane: arc.lane, side: arc.from > arc.to ? 1 : -1 });
  });
  for (const list of byStation.values()) {
    list.sort((left, right) => left.side - right.side || (left.side < 0 ? left.lane - right.lane : right.lane - left.lane));
    list.forEach((terminal, k) => {
      const offset = (k - (list.length - 1) / 2) * TERMINAL_PITCH;
      (terminal.end === 'takeoff' ? takeoff : landing)[terminal.arc] = offset;
    });
  }
  return { landing, takeoff };
}

export function arcPath(xa: number, ya: number, xb: number, yb: number, ly: number) {
  const sign = xb < xa ? -1 : 1;
  const bend = Math.min(8, Math.abs(xb - xa) / 2);
  return `M${xa},${ya} V${ly + bend} Q${xa},${ly} ${xa + bend * sign},${ly} H${xb - bend * sign} Q${xb},${ly} ${xb},${ly + bend} V${yb}`;
}

export function forkPath(xf: number, y0: number, xt: number, yt: number) {
  return `M${xf},${y0} Q${xf + 8},${y0} ${xf + 8},${y0 - 8} V${yt + 8} Q${xf + 8},${yt} ${xf + 16},${yt} H${xt}`;
}

export function mergePath(xm: number, y0: number, xt: number, yt: number) {
  return `M${xt},${yt} H${xm - 8} Q${xm},${yt} ${xm},${yt + 8} V${y0 - 8} Q${xm},${y0} ${xm + 8},${y0}`;
}
