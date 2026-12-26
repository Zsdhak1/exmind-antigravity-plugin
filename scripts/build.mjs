import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = dirname(fileURLToPath(import.meta.url));
const pluginRoot = resolve(__dirname, '..');
const codex = process.argv.includes('--codex');
const distDir = join(pluginRoot, codex ? 'codex/dist' : 'dist');
const define = { __EXMIND_CODEX__: String(codex) };
const plugins = codex ? [{
  name: 'codex-titles',
  setup(build) {
    build.onResolve({ filter: /conversation-title[.]mjs$/ }, () => ({
      path: join(pluginRoot, 'src/codex-title.mjs'),
    }));
  },
}] : [];
const distUiDir = join(distDir, 'ui');

mkdirSync(distUiDir, { recursive: true });

if (codex) {
  await esbuild.build({
    entryPoints: [join(pluginRoot, 'hooks/exmind-hook.mjs')],
    outfile: join(distDir, 'hook.cjs'),
    platform: 'node', format: 'cjs', bundle: true, target: 'node20', define, plugins,
  });
}

// 1. Bundle Bridge MCP Server as standalone CommonJS file for reliable __dirname & Node runtime.
const bridgeOut = join(distDir, 'bridge.cjs');
await esbuild.build({
  entryPoints: [join(pluginRoot, 'src', 'bridge.mjs')],
  outfile: bridgeOut,
  define,
  plugins,
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node20',
  logLevel: 'info',
});

// 2. Bundle MCP App UI into one self-contained HTML document (CSP-compliant, zero external fetches).
const uiResult = await esbuild.build({
  entryPoints: [join(pluginRoot, 'ui', 'src', 'main.ts')],
  bundle: true,
  write: false,
  define,
  minifySyntax: codex,
  platform: 'browser',
  format: 'iife',
  target: 'es2022',
  minify: false,
  logLevel: 'info',
});

const jsBundle = uiResult.outputFiles[0].text;
const safeJsBundle = jsBundle.replace(/<\/script/gi, '<\\/script');
const cssBundle = readFileSync(join(pluginRoot, 'ui', 'src', 'styles.css'), 'utf8');
const template = readFileSync(join(pluginRoot, 'ui', 'index.template.html'), 'utf8');

const html = template
  .replace('/*__INLINED_STYLE__*/', () => cssBundle)
  .replace('/*__INLINED_SCRIPT__*/', () => safeJsBundle);

const htmlBytes = Buffer.byteLength(html, 'utf8');
const maxBytes = 10 * 1024 * 1024;
if (htmlBytes <= 0 || htmlBytes >= maxBytes) {
  throw new Error(`Invalid sidebar.html size: ${htmlBytes} bytes (must be < 10 MiB)`);
}

if (/<script[^>]+src=["']https?:\/\//i.test(html) || /<link[^>]+href=["']https?:\/\//i.test(html)) {
  throw new Error('sidebar.html must not contain external http(s) script or stylesheet references');
}

const uiOut = join(distUiDir, 'sidebar.html');
writeFileSync(uiOut, html, 'utf8');

console.log(`Build OK:`);
console.log(`  - ${bridgeOut}`);
console.log(`  - ${uiOut} (${(htmlBytes / 1024).toFixed(1)} KiB)`);
