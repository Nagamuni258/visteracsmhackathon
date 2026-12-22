// Icon names used anywhere in src/, checked against the official Material Symbols list.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const files = dir => readdirSync(dir).flatMap(f => {
  const p = join(dir, f);
  return statSync(p).isDirectory() ? files(p) : /\.jsx?$/.test(f) ? [p] : [];
});

// Names written where only an icon can stand; a typo or an unknown icon shows up here
export function unknownIcons() {
  const official = readFileSync(join(root, 'node_modules/material-symbols/index.d.ts'), 'utf8');
  const names = files(join(root, 'src')).flatMap(f => [...readFileSync(f, 'utf8').matchAll(/<Icon name="([a-z0-9_]+)"|\bicon="([a-z0-9_]+)"|material-symbols-outlined[^>]*>\s*([a-z0-9_]+)\s*</g)].map(m => m[1] || m[2] || m[3]));
  // name={open ? 'one' : 'two'} and >{open ? 'one' : 'two'}<
  for (const f of files(join(root, 'src'))) for (const m of readFileSync(f, 'utf8').matchAll(/(?:<Icon name=|material-symbols-outlined[^>]*>)\{([^{}]*)\}/g)) {
    names.push(...[...m[1].matchAll(/[?:|]\s*'([a-z0-9_]+)'/g)].map(x => x[1]));
  }
  return [...new Set(names)].filter(n => !official.includes(`"${n}"`));
}

export function usedIcons() {
  const official = new Set([...readFileSync(join(root, 'node_modules/material-symbols/index.d.ts'), 'utf8').matchAll(/"([a-z0-9_]+)"/g)].map(m => m[1]));
  const names = new Set();
  for (const f of files(join(root, 'src'))) {
    // 'name' or "name" or >name<
    for (const m of readFileSync(f, 'utf8').matchAll(/['">]\s*([a-z][a-z0-9_]+)\s*['"<]/g)) if (official.has(m[1])) names.add(m[1]);
  }
  return [...names].sort();
}

if (process.argv[1] === fileURLToPath(import.meta.url)) console.log(usedIcons().join('\n'));
