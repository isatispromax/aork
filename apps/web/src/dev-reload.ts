export function watchDevelopmentHost(): void {
  const epoch = document.querySelector<HTMLMetaElement>('meta[name="aork-dev-epoch"]')?.content;
  if (!epoch) return;

  let stopped = false;
  let timer: ReturnType<typeof setTimeout>;
  function schedule() { timer = setTimeout(() => { void check(); }, 750); }
  async function check() {
    try {
      const response = await fetch('/api/diagnostics', { credentials: 'omit', cache: 'no-store', signal: AbortSignal.timeout(2000) });
      if (response.ok) {
        const { hostEpoch } = await response.json() as { hostEpoch?: unknown };
        if (!stopped && typeof hostEpoch === 'string' && hostEpoch !== epoch) {
          location.reload();
          return;
        }
      }
    } catch { /* The development Host can be between processes during a rebuild. */ }
    if (!stopped) schedule();
  }
  window.addEventListener('pagehide', () => { stopped = true; clearTimeout(timer); }, { once: true });
  // The UI runtime disposes on pagehide, including when a page enters the back-forward cache.
  window.addEventListener('pageshow', event => { if (event.persisted) location.reload(); });
  schedule();
}
