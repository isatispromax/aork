/** The window's platform chrome. The window carries no title bar of its own; where the platform
 * has its own window controls, they stay on the window. */
export interface WindowChrome {
  /** Whether the window keeps the platform's frame. */
  frame: boolean;
  titleBarStyle?: 'default' | 'hidden' | 'hiddenInset';
  trafficLightPosition?: { x: number; y: number };
  titleBarOverlay?: boolean;
}

/** The chrome the window takes on a platform. macOS hides the title bar and keeps the system's
 * traffic lights; Windows draws the system's controls over the content; Linux has no such
 * overlay, so the window carries no frame at all. */
export function windowChrome(platform: NodeJS.Platform): WindowChrome {
  if (platform === 'darwin') return { frame: true, titleBarStyle: 'hiddenInset', trafficLightPosition: { x: 16, y: 18 } };
  if (platform === 'win32') return { frame: false, titleBarStyle: 'hidden', titleBarOverlay: true };
  return { frame: false };
}
