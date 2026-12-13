const MAX_PROBE_MS = 10 * 60_000;

/** Leave time for the relay's result or error to reach the client before it aborts. */
export function slowQueryTimeouts(command: string, args: Record<string, unknown> = {}) {
  let relayMs = 70_000;
  switch (command) {
    case 'fetch_models_dev':
    case 'get_tool_versions':
    case 'list_tool_installations':
    case 'prepare_tool_uninstall':
      break;
    case 'probe_tool_installations':
      // Native diagnostics run serially. Allow three 10s installation probes per tool.
      // An omitted list requests all tools. Stay below the iframe's 11-minute deadline.
      relayMs = Array.isArray(args.tools)
        ? Math.min(MAX_PROBE_MS, Math.max(relayMs, args.tools.length * 30_000))
        : MAX_PROBE_MS;
      break;
    default:
      return;
  }
  return { relayMs, clientMs: relayMs + 5_000 };
}
