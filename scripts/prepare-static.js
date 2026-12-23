const fs = require('node:fs');
const path = require('node:path');

const root = process.cwd();
const output = path.join(root, 'public');
const allowed = new Set(['.html', '.json', '.svg', '.png', '.webp', '.jpg', '.jpeg', '.ico', '.css', '.js', '.woff', '.woff2', '.txt']);
const excluded = new Set(['package.json', 'package-lock.json', 'vercel.json']);

fs.mkdirSync(output, { recursive: true });

for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
  if (!entry.isFile() || excluded.has(entry.name)) continue;
  const ext = path.extname(entry.name).toLowerCase();
  if (!allowed.has(ext)) continue;
  fs.copyFileSync(path.join(root, entry.name), path.join(output, entry.name));
}

if (!fs.existsSync(path.join(output, 'index.html'))) {
  throw new Error('index.html não foi copiado para a pasta de publicação.');
}

console.log('Arquivos estáticos preparados em public/.');
