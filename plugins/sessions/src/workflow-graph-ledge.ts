// Copyright 2026 Z.AI Co., Ltd
// SPDX-License-Identifier: Apache-2.0
// Adapted from ZCode's timeline-ledge.ts for Aork's native scroll viewport.
import { MARK_X, STATION_PITCH, STATION_WIDTH } from './workflow-graph-geometry.js';

const pitch = 16;
const counter = 26;

/** Reserve the middle of a narrow viewport for at least one station lamp. */
export function railLedges(count: number, leading: number, left: number, width: number) {
  const limit = Math.min(5, Math.max(1, Math.floor((width - 160) / (pitch * 2))));
  const sideWidth = (size: number) => size ? 10 + pitch * Math.min(size, limit) + (size > limit ? counter : 0) : 0;
  const centers = Array.from({ length: count }, (_, i) => leading + i * STATION_PITCH + MARK_X - left);
  // A ledge can cover another lamp. Grow until the nearest visible lamp clears its edge.
  let start = 0;
  let end = 0;
  if (width > 0) {
    while (start < count && centers[start]! < sideWidth(start) + 8) start++;
    while (end < count - start && centers[count - end - 1]! > width - sideWidth(end) - 8) end++;
  }
  return { start, end, limit, startWidth: sideWidth(start), endWidth: sideWidth(end) };
}

/** Center the station, leaving room for the previous stations' ledge on narrow screens. */
export function stationScrollLeft(index: number, leading: number, width: number) {
  const inset = Math.max((width - STATION_WIDTH) / 2, Math.min(width / 2 - MARK_X, 124));
  return Math.max(0, leading + index * STATION_PITCH - inset);
}
