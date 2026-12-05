// The Desktop Shell's own build outputs.
//
// They are generated, not source. Two places need to know about them, and they must not drift
// apart: the Host's build fingerprint must not depend on them — otherwise the Host's recorded
// fingerprint changes whenever somebody packages the desktop — and the boundary check must not
// read them as project source, or a packaged copy of the Host trips rules meant for the
// Host's own code.
//
// One list, used by both.
export const DESKTOP_OUTPUT_DIRECTORIES = [
  // The shell's own bundle.
  'apps/desktop/dist',
  // The applications the packaging produced, and the staging tree it produced them from.
  'apps/desktop/release',
  'apps/desktop/.package',
  // The runtime the packaging staged for a target platform.
  'apps/desktop/resources/runtime',
];

/** Whether a path is inside one of the output directories. */
export function isDesktopOutput(path) {
  return DESKTOP_OUTPUT_DIRECTORIES.some(directory => path === directory || path.startsWith(`${directory}/`));
}
