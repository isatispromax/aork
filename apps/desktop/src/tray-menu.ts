/** What a tray menu item does when the user chooses it. */
export type TrayAction = 'show' | 'switchHost' | 'quit';

/** One row of the tray menu. */
export interface TrayMenuItem {
  id: 'show' | 'switchHost' | 'runStatus' | 'separator' | 'quit';
  label: string;
  /** A greyed row tells the user what the shell sees without offering an action. */
  enabled: boolean;
  separator: boolean;
  action?: TrayAction;
}

/** What the tray menu shows about the Runs that are going. */
export interface TrayMenuState { running: number; total: number }

/** The tray menu: the workbench, the Hosts to switch between, the Runs that are going and a real
 * exit. */
export function trayMenuItems(state: TrayMenuState): TrayMenuItem[] {
  return [
    { id: 'show', label: '显示工作台', enabled: true, separator: false, action: 'show' },
    { id: 'switchHost', label: '切换宿主…', enabled: true, separator: false, action: 'switchHost' },
    {
      id: 'runStatus',
      label: state.running > 0 ? `正在运行：${state.running} 个运行实例` : '没有正在运行的运行',
      enabled: false,
      separator: false,
    },
    { id: 'separator', label: '', enabled: false, separator: true },
    { id: 'quit', label: '退出 Aork', enabled: true, separator: false, action: 'quit' },
  ];
}

/** The tooltip the tray icon carries. */
export function trayTooltip(state: TrayMenuState): string {
  return state.running > 0 ? `Aork · 正在运行：${state.running} 个运行实例` : 'Aork';
}
