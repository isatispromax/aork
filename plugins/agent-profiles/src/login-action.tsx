import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { WORKBENCH_INSPECTOR_TABS } from '@aork/contracts/workbench';
import type { OfficialLoginTerminalContext } from '@aork/contracts/workbench';
import type { UiRuntime } from '@aork/sdk/client';
import styles from './login-action.module.css';

const TERMINAL = 'terminal:terminal';
const LOGIN_SHELLS = ['/bin/zsh', '/bin/bash', '/bin/sh'];

interface LoginActionProps {
  runtime: UiRuntime;
  command: string;
  label: string;
  buttonLabel?: string;
  reauthenticate?: '/login';
  onClose?(): void;
}

interface LoginTerminal {
  id: string;
  controller: AbortController;
  shell?: string;
  command: string;
  reauthenticate?: '/login';
}

export function AgentLoginAction({ runtime, command, label, buttonLabel = '登录', reauthenticate, onClose }: LoginActionProps) {
  const [shell, setShell] = useState<string | null>();
  const [terminal, setTerminal] = useState<LoginTerminal>();
  const terminalRef = useRef<LoginTerminal | undefined>(undefined);
  const hasTerminal = runtime.listExtensions(WORKBENCH_INSPECTOR_TABS).some(extension => extension.id === TERMINAL);

  useEffect(() => {
    if (!hasTerminal) return;
    let active = true;
    void runtime.query<{ default: string; shells: { path: string }[] }>('terminal.shells').then(offered => {
      if (!active) return;
      const available = offered.shells.map(entry => entry.path);
      setShell([offered.default, ...LOGIN_SHELLS].find(path => LOGIN_SHELLS.includes(path) && available.includes(path)) ?? null);
    }).catch(() => { if (active) setShell(null); });
    return () => { active = false; };
  }, [hasTerminal, runtime]);

  useEffect(() => () => terminalRef.current?.controller.abort(), []);

  function openLogin() {
    if (terminalRef.current) return;
    // The formatter supplies a quoted shell line. PTY control characters and oversized lines
    // remain available for manual use without being written into an interactive terminal.
    const canRunInTerminal = hasTerminal && shell && !/[\x00-\x1f\x7f-\x9f]/.test(command)
      && new TextEncoder().encode(`exec ${command}\r`).byteLength <= 32 * 1024;
    const next = { id: crypto.randomUUID(), controller: new AbortController(), command,
      ...(canRunInTerminal ? { shell } : {}), ...(reauthenticate ? { reauthenticate } : {}) };
    terminalRef.current = next;
    setTerminal(next);
  }

  function closeTerminal() {
    terminalRef.current?.controller.abort();
    terminalRef.current = undefined;
    setTerminal(undefined);
    onClose?.();
  }

  return <>
    <button type="button" disabled={hasTerminal && shell === undefined} onClick={openLogin}>{buttonLabel}</button>
    {terminal && <LoginDialog runtime={runtime} label={label} terminal={terminal} close={closeTerminal} />}
  </>;
}

function LoginDialog({ runtime, label, terminal, close }: {
  runtime: UiRuntime;
  label: string;
  terminal: LoginTerminal;
  close(): void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const context: OfficialLoginTerminalContext | undefined = terminal.shell ? {
    kind: 'official-agent-login',
    terminalId: terminal.id,
    command: terminal.command,
    ...(terminal.reauthenticate ? { reauthenticate: terminal.reauthenticate } : {}),
    shell: terminal.shell,
    signal: terminal.controller.signal,
  } : undefined;
  useLayoutEffect(() => { dialog.current?.showModal(); }, []);

  return <dialog ref={dialog} className={styles.dialog} aria-labelledby={titleId} onClose={close}>
    <header className={styles.heading}>
      <h3 id={titleId}>{terminal.reauthenticate ? '重新登录' : '登录'} {label} 官方账号</h3>
      <button type="button" onClick={() => dialog.current?.close()}>关闭</button>
    </header>
    {context ? <>
      <p>{terminal.reauthenticate
        ? <>等 {label} 的输入框出现后，点击「运行 /login」。完成授权后关闭窗口以刷新登录状态。</>
        : '在终端完成授权。如果终端给出授权链接，请在浏览器打开。'}</p>
      <div className={styles.terminal}>
        {runtime.renderExtension(WORKBENCH_INSPECTOR_TABS, TERMINAL, context)}
      </div>
      <details className={styles.manual}>
        <summary>在执行主机手动登录</summary>
        <ManualLogin command={terminal.command} reauthenticate={terminal.reauthenticate} />
      </details>
    </> : <ManualLogin command={terminal.command} reauthenticate={terminal.reauthenticate} />}
  </dialog>;
}

function ManualLogin({ command, reauthenticate }: { command: string; reauthenticate?: '/login' | undefined }) {
  const [copyStatus, setCopyStatus] = useState('');
  return <div className={styles.manual}>
    <p>请在执行主机上运行以下命令。{reauthenticate && <>程序打开后，在它的输入框中运行 <code>{reauthenticate}</code>。</>}完成授权后返回此页。</p>
    <code className={styles.command}>{command}</code>
    <button type="button" onClick={() => {
      void (async () => {
        try {
          await navigator.clipboard.writeText(command);
          setCopyStatus('已复制登录命令');
        } catch { setCopyStatus('无法自动复制，请选中命令手动复制'); }
      })();
    }}>复制登录命令</button>
    {copyStatus && <p role="status">{copyStatus}</p>}
  </div>;
}
