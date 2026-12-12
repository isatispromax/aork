import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { gzipSync } from 'node:zlib';

const MAX_RENDERER_BYTES = 8 * 1024 * 1024;
const csp = "default-src 'none'; script-src 'unsafe-inline' blob: data:; style-src 'unsafe-inline'; img-src data: blob:; font-src data: blob:; base-uri 'none'; form-action 'none'";

/** Package the upstream renderer for an opaque-origin iframe using the upstream build dependencies. */
export async function buildRenderer(upstreamRoot, outputFile) {
  const project = resolve(upstreamRoot);
  const source = resolve(project, 'src');
  const requireUpstream = createRequire(resolve(project, 'package.json'));
  const vitePath = requireUpstream.resolve('vite/package.json');
  const { build } = await import(pathToFileURL(resolve(dirname(vitePath), 'dist/node/index.js')));
  const { default: react } = await import(pathToFileURL(requireUpstream.resolve('@vitejs/plugin-react')));
  const tailwindcss = requireUpstream('tailwindcss');
  const autoprefixer = requireUpstream('autoprefixer');
  const tailwindConfig = requireUpstream('./tailwind.config.cjs');
  const bridge = await readFile(new URL('../browser/tauri-bridge.js', import.meta.url), 'utf8');
  const { version } = JSON.parse(await readFile(resolve(project, 'package.json'), 'utf8'));
  if (typeof version !== 'string' || !/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/.test(version)) throw new Error('Invalid CC Switch version');
  const built = await build({
    configFile: false,
    root: source,
    base: './',
    plugins: [react()],
    resolve: { alias: { '@': source } },
    css: { postcss: { plugins: [tailwindcss({ ...tailwindConfig, content: tailwindConfig.content.map(file => resolve(project, file)) }), autoprefixer()] } },
    envPrefix: ['VITE_', 'TAURI_'],
    build: {
      write: false,
      modulePreload: false,
      assetsInlineLimit: 2 * 1024 * 1024,
      cssCodeSplit: false,
      rollupOptions: {
        input: resolve(source, 'index.html'),
        output: { inlineDynamicImports: true },
      },
    },
  });
  const files = new Map((Array.isArray(built) ? built : [built]).flatMap(result => result.output).map(file => [file.fileName, file]));
  const entry = files.get('index.html');
  if (entry?.type !== 'asset' || typeof entry.source !== 'string') throw new Error('CC Switch build did not return index.html');
  let scriptCount = 0;
  const html = entry.source
    .replace(/<script\b[^>]*\bsrc="\.\/([^"?]+)"[^>]*>\s*<\/script>/g, (_tag, path) => {
      const file = files.get(path);
      if (file?.type !== 'chunk') throw new Error(`Missing CC Switch script ${path}`);
      scriptCount += 1;
      const code = gzipSync(file.code).toString('base64');
      return `<script type="module">
const bytes = Uint8Array.from(atob('${code}'), character => character.charCodeAt(0));
const body = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
const script = document.createElement('script');
script.type = 'module';
script.textContent = await new Response(body).text();
document.head.appendChild(script);
</script>`;
    })
    .replace(/<link\b[^>]*\brel="stylesheet"[^>]*\bhref="\.\/([^"?]+)"[^>]*>/g, (_tag, path) => {
      const file = files.get(path);
      if (file?.type !== 'asset' || typeof file.source !== 'string') throw new Error(`Missing CC Switch stylesheet ${path}`);
      return `<style>${escapeClosingTag(file.source, 'style')}</style>`;
    })
    .replace(/<head>/i, () => `<head>\n<meta http-equiv="Content-Security-Policy" content="${csp}">\n<meta name="aork-cc-switch-channel" content="__AORK_CC_SWITCH_CHANNEL__">\n<meta name="aork-cc-switch-version" content="${version}">\n<script>${escapeClosingTag(bridge, 'script')}</script>`);

  if (scriptCount !== 1 || /<(?:script|link)\b[^>]*\b(?:src|href)="\.\//.test(html)) throw new Error('CC Switch build has unresolved entry assets');
  if (Buffer.byteLength(html) > MAX_RENDERER_BYTES) throw new Error('CC Switch renderer exceeds the 8 MiB resource limit');
  await mkdir(dirname(resolve(outputFile)), { recursive: true });
  await writeFile(outputFile, html);
}

function escapeClosingTag(code, tag) {
  return code.replace(new RegExp(`</${tag}`, 'gi'), match => `<\\/${match.slice(2)}`);
}
