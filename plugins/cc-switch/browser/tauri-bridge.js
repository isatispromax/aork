(() => {
  const nonce = document.querySelector('meta[name="aork-cc-switch-channel"]').content;
  const version = document.querySelector('meta[name="aork-cc-switch-version"]').content;
  const callbacks = new Map();
  const listeners = new Map();
  const pending = new Map();
  let nextId = 0;
  let connect;
  const connection = new Promise(resolve => { connect = resolve; });

  // The iframe has an opaque origin. The upstream theme and navigation still need Storage.
  for (const name of ['localStorage', 'sessionStorage']) {
    const items = new Map();
    Object.defineProperty(window, name, { value: {
      get length() { return items.size; },
      key(index) { return [...items.keys()][index] ?? null; },
      getItem(key) { return items.get(String(key)) ?? null; },
      setItem(key, value) { items.set(String(key), String(value)); },
      removeItem(key) { items.delete(String(key)); },
      clear() { items.clear(); },
    } });
  }

  function unregisterListener(event, id) {
    const entries = listeners.get(event);
    const callback = entries?.get(id);
    if (callback !== undefined) callbacks.delete(callback);
    entries?.delete(id);
    if (entries?.size === 0) listeners.delete(event);
  }

  function emit(event, payload) {
    for (const [id, callbackId] of listeners.get(event) ?? []) {
      const callback = callbacks.get(callbackId);
      try { callback?.({ event, id, payload }); }
      catch (error) { console.error(error); }
    }
  }

  function acceptBridge(event) {
    if (event.source !== parent || event.data?.type !== 'cc-switch.connect' || event.data.nonce !== nonce || event.ports.length !== 1) return;
    window.removeEventListener('message', acceptBridge);
    clearInterval(announceTimer);
    clearTimeout(announceTimeout);
    const port = event.ports[0];
    port.onmessage = ({ data }) => {
      if (data?.type === 'cc-switch.event') {
        emit(data.event, data.payload);
        return;
      }
      if (data?.type !== 'cc-switch.result') return;
      const call = pending.get(data.id);
      if (!call) return;
      pending.delete(data.id);
      clearTimeout(call.timer);
      if (data.result.ok) call.resolve(data.result.value);
      else call.reject(data.result.error);
    };
    connect(port);
  }
  window.addEventListener('message', acceptBridge);
  const announce = () => parent.postMessage({ type: 'cc-switch.ready', nonce }, '*');
  const announceTimer = setInterval(announce, 200);
  const announceTimeout = setTimeout(() => clearInterval(announceTimer), 10000);
  announce();

  async function invoke(command, args) {
    switch (command) {
      case 'plugin:event|listen': {
        const id = ++nextId;
        const entries = listeners.get(args.event) ?? new Map();
        entries.set(id, args.handler);
        listeners.set(args.event, entries);
        return id;
      }
      case 'plugin:event|unlisten': unregisterListener(args.event, args.eventId); return;
      case 'plugin:event|emit':
      case 'plugin:event|emit_to': emit(args.event, args.payload); return;
      case 'plugin:app|version': return version;
      case 'plugin:app|name': return 'CC Switch';
      case 'plugin:app|identifier': return 'com.ccswitch.desktop';
      case 'plugin:window|get_all_windows': return ['main'];
      case 'plugin:window|is_focused': return document.hasFocus();
      case 'plugin:window|is_visible': return !document.hidden;
      case 'plugin:window|is_fullscreen':
      case 'plugin:window|is_maximized':
      case 'plugin:window|is_minimized': return false;
      case 'plugin:window|scale_factor': return devicePixelRatio;
      case 'plugin:window|theme': return matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
      case 'plugin:window|inner_size':
      case 'plugin:window|outer_size': return { width: innerWidth, height: innerHeight };
      case 'plugin:window|inner_position':
      case 'plugin:window|outer_position': return { x: 0, y: 0 };
      case 'plugin:window|start_dragging':
      case 'plugin:window|start_resize_dragging':
      case 'plugin:window|set_focus':
      case 'plugin:window|set_decorations':
      case 'plugin:window|show':
      case 'set_window_theme':
      case 'plugin:log|log': return;
    }
    const port = await connection;
    const id = ++nextId;
    const payload = JSON.parse(JSON.stringify(args ?? {}));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject('CC Switch 请求超时');
      }, 660000);
      pending.set(id, { resolve, reject, timer });
      port.postMessage({ type: 'cc-switch.invoke', id, command, args: payload });
    });
  }

  Object.defineProperties(window, {
    isTauri: { value: true },
    __TAURI_INTERNALS__: { value: {
      invoke,
      metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main' } },
      plugins: { path: { sep: '/', delimiter: ':' } },
      transformCallback(callback, once = false) {
        const id = ++nextId;
        callbacks.set(id, (...args) => {
          if (once) callbacks.delete(id);
          callback?.(...args);
        });
        return id;
      },
      unregisterCallback(id) { callbacks.delete(id); },
      // The Host's local filesystem is reachable only through specific registered commands.
      convertFileSrc() { return ''; },
    } },
    __TAURI_EVENT_PLUGIN_INTERNALS__: { value: { unregisterListener } },
  });
})();
