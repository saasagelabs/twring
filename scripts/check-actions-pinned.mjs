// Every GitHub Action a workflow uses is pinned to a full commit, with its version beside it: a tag
// can be moved to other code, and some jobs hold the signing and store keys.
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

const dir = '.github/workflows';
const PINNED = /^(?:\.\/\S+|[\w.-]+\/[\w./-]+@[0-9a-f]{40} # v\d+\.\d+\.\d+)$/;
let checked = 0;

for (const file of readdirSync(dir).filter((name) => /\.ya?ml$/.test(name))) {
  const lines = readFileSync(path.join(dir, file), 'utf8').split(/\r?\n/);
  for (const [index, line] of lines.entries()) {
    const used = /^\s*(?:-\s+)?["']?uses["']?\s*:\s*(.*?)\s*$/.exec(line)?.[1];
    if (used === undefined) continue;
    checked += 1;
    if (PINNED.test(used)) continue;
    console.error(
      `${dir}/${file}:${index + 1}: pin "${used}" to a full commit: owner/name@<40 hex> # v1.2.3`,
    );
    process.exitCode = 1;
  }
}
console.log(`check-actions-pinned: ${checked} use(s) of an action checked.`);
