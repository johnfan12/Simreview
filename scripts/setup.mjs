// Cross-platform setup: node scripts/setup.mjs [local|cloudflare|vercel|set-repo owner/name]
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import readline from 'node:readline/promises';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(fileURLToPath(import.meta.url), '../..');
const run = (cmd, args) => {
  const r = spawnSync(cmd, args, { cwd: ROOT, stdio: 'inherit', shell: process.platform === 'win32' });
  if (r.error) console.error(r.error.message);
  process.exitCode = r.status ?? 1;
};

const actions = {
  local: () => run('node', ['scripts/server.mjs', '--open']),
  cloudflare: () => run('npx', ['--yes', 'wrangler@4', 'deploy']),
  vercel: () => run('npx', ['--yes', 'vercel@latest', 'deploy', '--prod']),
  'set-repo': (repo) => {
    if (!/^[\w.-]+\/[\w.-]+$/.test(repo || '')) {
      console.error('Usage: node scripts/setup.mjs set-repo <github-user>/<repo>');
      process.exitCode = 1;
      return;
    }
    const current = readFileSync(path.join(ROOT, 'install.sh'), 'utf8').match(/SIMREVIEW_REPO:-([^}]+)}/)[1];
    for (const f of ['README.md', 'install.sh']) {
      const p = path.join(ROOT, f);
      writeFileSync(p, readFileSync(p, 'utf8').replaceAll(current, repo));
    }
    console.log(`README.md / install.sh -> ${repo}`);
  },
};

let [action, arg] = process.argv.slice(2);
if (!action) {
  if (!process.stdin.isTTY) action = 'local';
  else {
    console.log('\n  SimReview\n\n  1) 本地运行 / Run locally (default)\n  2) 部署到 Cloudflare Workers / Deploy to Cloudflare\n  3) 部署到 Vercel / Deploy to Vercel\n');
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    const n = (await rl.question('  > ')).trim();
    rl.close();
    action = { '': 'local', 1: 'local', 2: 'cloudflare', 3: 'vercel' }[n];
  }
}
if (Object.hasOwn(actions, action ?? '')) actions[action](arg);
else { console.error('Usage: node scripts/setup.mjs [local|cloudflare|vercel]'); process.exitCode = 1; }
