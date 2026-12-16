// Adapted from Orca's bot-import-read-refusal and bot-text-scan. Filter locally before
// previewing a plan or serializing an export. These checks complement the owner's review.
const denied = /^(?:\.{1,2}|\.env.*|auth(?:-profiles.*|\.json)?|(?:openclaw|clawdbot|moltbot)\.json|config\.ya?ml|.*\.(?:pem|key|p12|keychain|keychain-db|sqlite|db|db-wal|db-shm)|.*(?:secret|token|credential|password|cookie).*|devices|identity|sessions?|vault|logs?|history|sandboxes|codex-home|\.git|node_modules)$/i;
const hidden = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u061c\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/gu;
const secretWord = /\b(?:passwords?|passwd|passcodes?|pins?|api ?keys?|secrets?|tokens?|private ?keys?|cookies?|credentials?|authorization)\b|(?:密钥|密码|令牌|口令)/i;
const secretShape = /\b(?:sk-[\w-]{8,}|xox[abprse]-[\w-]{8,}|xapp-[\w-]{8,}|gh[opsu]_\w{8,}|github_pat_\w{8,}|AKIA[0-9A-Z]{12,}|AIza[\w-]{20,}|tvly-[\w-]{8,}|eyJ[\w-]{10,}\.[\w-]{10,}\.[\w-]{5,}|bearer\s+\S+)/i;

export function importPath(file: Pick<File, 'name' | 'webkitRelativePath'>) {
  const parts = (file.webkitRelativePath || file.name).split(/[\\/]/);
  if (parts.some(part => !part || denied.test(part))) return;
  // A directory input includes its selected root in every path. Check it before dropping it.
  const path = (parts.length > 1 ? parts.slice(1) : parts).join('/');
  if (/^(?:(?:\.agents|\.claude)\/)?(?:skills|abilities)\/(?:[^./][^/]*\/){1,2}SKILL\.md$/i.test(path)) return path;
  if (/^(?:skills\/\.bundled_manifest|(?:cron\/)?jobs\.json|(?:automations|schedules|bot|(?:.*\.)?aork-bot)\.json)$/i.test(path)) return path;
  if (/^(?:(?:memories|memory)\/[^./][^/]*|soul|persona|identity|instructions|agents|claude|user|memory|skill|notes|heartbeat)\.(?:md|txt)$/i.test(path)) return path;
}

export function cleanBotText(value: string) {
  const lines: string[] = [];
  let omitted = 0;
  let block = false;
  for (const raw of value.replace(hidden, '').split(/\r\n?|\n/)) {
    if (block || /-----BEGIN [A-Z0-9 ]+-----/.test(raw)) {
      block = !/-----END [A-Z0-9 ]+-----/.test(raw);
      omitted++;
      continue;
    }
    const words = raw.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[_-]/g, ' ');
    const start = words.search(secretWord);
    if ((start >= 0 && /(?:[:：=]|\bis\b)\s*\S/i.test(words.slice(start))) || secretShape.test(raw)
      || /\b[a-z][a-z\d+.-]{0,40}:\/\/[^\s/@]+@/i.test(raw)) {
      omitted++;
      continue;
    }
    const line = raw.replace(/\b([a-z][a-z\d+.-]{0,40}:\/\/[^\s?#"'<>]*)\?[^\s#"'<>]*/gi, '$1');
    if (line !== raw) omitted++;
    lines.push(line);
  }
  return { text: lines.join('\n').trim(), omitted };
}
