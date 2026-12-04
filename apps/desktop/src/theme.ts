/** The shell's own colours. They follow the system's light and dark scheme: the workbench inside
 * the window paints itself from the same scheme, and the shell's own surfaces must not fight it. */
export interface ShellTheme {
  /** The system is in its dark scheme. */
  dark: boolean;
  /** The colour the window shows before the workbench has painted. */
  background: string;
  /** The colour the shell's own marks use. */
  foreground: string;
}

export function shellTheme(dark: boolean): ShellTheme {
  return dark
    ? { dark: true, background: '#111114', foreground: '#f5f5f7' }
    : { dark: false, background: '#f5f5f7', foreground: '#17171a' };
}
