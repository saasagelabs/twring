// Bundles the gateway into dist/main.js, the daily report (src/report/cli.ts) into
// dist/daily-report.js, the reachability echo (src/probe-echo.ts) into dist/probe-echo.js, the
// self-host admin command line into dist/admin-cli.js and the installer's speech key check into
// dist/check-speech-key.js, and the sign-up counts (scripts/places-export.ts) into dist/places-export.js.
// Workspace packages (@twring/*) ship TypeScript source, so they are bundled in; third-party dependencies stay external and load from node_modules.
import { copyFile, access } from 'node:fs/promises';

import { build } from 'esbuild';

await build({
  entryPoints: {
    main: 'src/main.ts',
    'daily-report': 'src/report/cli.ts',
    'probe-echo': 'src/probe-echo.ts',
    'admin-cli': 'src/admin-cli.ts',
    'check-speech-key': 'src/check-speech-key.ts',
    'places-export': 'scripts/places-export.ts',
  },
  outdir: 'dist',
  bundle: true,
  platform: 'node',
  target: 'node24',
  format: 'esm',
  sourcemap: true,
  plugins: [
    {
      name: 'externalize-third-party',
      setup(pluginBuild) {
        pluginBuild.onResolve({ filter: /^[^./]/ }, (args) =>
          args.path.startsWith('@twring/') ? undefined : { path: args.path, external: true },
        );
      },
    },
  ],
});

// The Silero VAD model (voice pause speech gate, ADR-015) ships next to main.js when the repo has
// it; without it the gateway runs the level-only rule.
const sileroModel = 'assets/silero_vad.onnx';
if (
  await access(sileroModel).then(
    () => true,
    () => false,
  )
) {
  await copyFile(sileroModel, 'dist/silero_vad.onnx');
}
