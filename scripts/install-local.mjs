import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const pluginRoot = resolve(__dirname, '..');
const targetRoot = join(homedir(), '.gemini', 'config', 'plugins', 'exmind');

const runtimeFiles = [
  'plugin.json',
  'mcp_config.json',
  'hooks.json',
  'rules/AGENTS.md',
  'skills/exmind-sync/SKILL.md',
  'src/shared-fs.mjs',
  'src/conversation-title.mjs',
  'hooks/exmind-hook.mjs',
  'dist/bridge.cjs',
  'dist/ui/sidebar.html',
];

for (const rel of runtimeFiles) {
  const src = join(pluginRoot, rel);
  if (!existsSync(src)) {
    throw new Error(`Missing runtime artifact: ${src}. Run "npm run build" first.`);
  }
}

const copied = [];
for (const rel of runtimeFiles) {
  const src = join(pluginRoot, rel);
  const dst = join(targetRoot, rel);
  mkdirSync(dirname(dst), { recursive: true });
  copyFileSync(src, dst);
  copied.push(rel);
}

console.log(`Installed ExMind plugin to: ${targetRoot}`);
for (const rel of copied) {
  console.log(`  - ${rel}`);
}
