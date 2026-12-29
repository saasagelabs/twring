// Writes src/settings/licences.json: every package the app ships (its production dependency tree),
// as [{ name, version, license }], sorted by name. It reads the installed package.json files only,
// so it runs offline. Run it after changing dependencies: node scripts/generate-licences.mjs
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'));

/** Finds `name` the way Node does: in node_modules folders from `from` upwards. */
function locate(name, from) {
  let dir = from;
  for (;;) {
    const file = join(dir, 'node_modules', name, 'package.json');
    if (existsSync(file)) return realpathSync(dirname(file));
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

/** The licence as one SPDX-style string, from whichever field the package uses. */
export function licenceOf(pkg) {
  const { license, licenses } = pkg;
  if (typeof license === 'string' && license.trim() !== '') return license.trim();
  if (license && typeof license.type === 'string') return license.type;
  if (Array.isArray(licenses) && licenses.length > 0) {
    const types = licenses.map((entry) => (typeof entry === 'string' ? entry : entry?.type));
    if (types.every((type) => typeof type === 'string')) return `(${types.join(' OR ')})`;
  }
  return undefined;
}

/** The licence a LICENSE file names, for the few packages that leave the field out. */
function licenceFromFile(dir) {
  for (const name of ['LICENSE', 'LICENSE.md', 'LICENSE.txt', 'LICENCE', 'license']) {
    const file = join(dir, name);
    if (!existsSync(file)) continue;
    const text = readFileSync(file, 'utf8').slice(0, 2000);
    if (/Apache License/i.test(text)) return 'Apache-2.0';
    if (/Permission is hereby granted, free of charge/i.test(text)) return 'MIT';
    if (/Redistribution and use in source and binary forms/i.test(text)) return 'BSD-3-Clause';
    if (/Permission to use, copy, modify, and\/or distribute/i.test(text)) return 'ISC';
  }
  return undefined;
}

/** Code taken into our own source, not installed as a package. Its full notice is in that file. */
const COPIED = [{ name: 'thinking-orbs', version: '1.1.0', license: 'MIT' }]; // src/theme/orb.ts

const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

export function collect(appDir = root) {
  const app = readJson(join(appDir, 'package.json'));
  const found = new Map();
  const queue = Object.keys({ ...app.dependencies }).map((name) => [name, appDir]);
  while (queue.length > 0) {
    const [name, from] = queue.pop();
    const dir = locate(name, from);
    // Optional packages for other platforms are not installed: nothing of theirs ships.
    if (dir === undefined) continue;
    const pkg = readJson(join(dir, 'package.json'));
    const key = `${pkg.name}@${pkg.version}`;
    if (found.has(key)) continue;
    found.set(key, {
      name: pkg.name,
      version: pkg.version,
      license: licenceOf(pkg) ?? licenceFromFile(dir),
    });
    // Optional packages are native builds for one platform: which are installed depends on the
    // machine, so leaving them out keeps the list the same everywhere.
    for (const dep of Object.keys({ ...pkg.dependencies })) {
      queue.push([dep, dir]);
    }
  }
  return (
    [...found.values(), ...COPIED]
      // Our own workspace packages are not third-party software.
      .filter((entry) => !entry.name.startsWith('@twring/'))
      .sort((a, b) => compare(a.name, b.name) || compare(a.version, b.version))
  );
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const list = collect();
  const missing = list.filter((entry) => entry.license === undefined);
  if (missing.length > 0) {
    console.error(
      `No licence found for: ${missing.map((m) => `${m.name}@${m.version}`).join(', ')}`,
    );
    process.exit(1);
  }
  writeFileSync(join(root, 'src/settings/licences.json'), `${JSON.stringify(list, null, 2)}\n`);
  console.log(`Wrote ${list.length} packages to src/settings/licences.json`);
}
