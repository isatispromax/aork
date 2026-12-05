import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

/** Where the workbench window sits and how large it is, in screen coordinates. */
export interface WindowBounds { x: number; y: number; width: number; height: number }

/** The window's own state, kept between two starts of the application. */
export interface WindowState {
  bounds?: WindowBounds;
  maximized?: boolean;
  zoomFactor?: number;
}

export const DEFAULT_WINDOW_WIDTH = 1280;
export const DEFAULT_WINDOW_HEIGHT = 860;
export const MINIMUM_WINDOW_WIDTH = 480;
export const MINIMUM_WINDOW_HEIGHT = 360;
export const MINIMUM_ZOOM_FACTOR = 0.5;
export const MAXIMUM_ZOOM_FACTOR = 2;

/** The bounds the window takes: the ones it had, brought back onto a display that exists now.
 * A window whose display was unplugged would otherwise open out of sight. A window the shell
 * has never seen opens in the middle of the display. */
export function resolveWindowBounds(state: WindowState | undefined, workArea: { width: number; height: number }): WindowBounds {
  const width = clampDimension(state?.bounds?.width ?? DEFAULT_WINDOW_WIDTH, MINIMUM_WINDOW_WIDTH, workArea.width);
  const height = clampDimension(state?.bounds?.height ?? DEFAULT_WINDOW_HEIGHT, MINIMUM_WINDOW_HEIGHT, workArea.height);
  const x = clampCoordinate(state?.bounds?.x, 0, Math.max(0, workArea.width - width), Math.round((workArea.width - width) / 2));
  const y = clampCoordinate(state?.bounds?.y, 0, Math.max(0, workArea.height - height), Math.round((workArea.height - height) / 2));
  return { x, y, width, height };
}

/** The zoom the workbench keeps: the one the user left it at, inside the range the shell allows. */
export function resolveZoomFactor(state: WindowState | undefined): number {
  const factor = state?.zoomFactor;
  if (typeof factor !== 'number' || !Number.isFinite(factor)) return 1;
  return Math.min(MAXIMUM_ZOOM_FACTOR, Math.max(MINIMUM_ZOOM_FACTOR, factor));
}

/** The state a window reports about itself: its normal bounds, so a maximized window keeps the
 * size it returns to, and the zoom its content is shown at. */
export function windowStateOf(bounds: WindowBounds, maximized: boolean, zoomFactor: number): WindowState {
  return { bounds, maximized, zoomFactor };
}

/** Where the shell keeps the window's state: a file of its own in the application's data
 * directory, next to the local log. */
export interface WindowStateStore {
  read(): WindowState | undefined;
  write(state: WindowState): void;
}

export function createWindowStateStore(file: string): WindowStateStore {
  return {
    read() {
      let content: string;
      try { content = readFileSync(file, 'utf8'); } catch { return undefined; }
      try {
        const value = JSON.parse(content) as WindowState;
        return value && typeof value === 'object' ? value : undefined;
      } catch { return undefined; }
    },
    write(state) {
      // The state is written whole: a half-written file would lose the window's place.
      try {
        mkdirSync(dirname(file), { recursive: true });
        const temporary = `${file}.new`;
        writeFileSync(temporary, `${JSON.stringify(state)}\n`, 'utf8');
        renameSync(temporary, file);
      } catch { /* the window keeps its place for this session only */ }
    },
  };
}

function clampDimension(value: number, minimum: number, available: number): number {
  if (!Number.isFinite(value)) return minimum;
  return Math.max(minimum, Math.min(Math.floor(value), Math.max(minimum, available)));
}

function clampCoordinate(value: number | undefined, minimum: number, maximum: number, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return Math.max(minimum, Math.min(fallback, maximum));
  return Math.max(minimum, Math.min(Math.round(value), maximum));
}
