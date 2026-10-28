import { defineConfig } from 'tsdown';

export default defineConfig({
  // The PTC vessels are standalone spawn-only entries: keyed entries pin the
  // output names (dist/index.mjs, dist/worker.mjs, dist/child-worker.mjs) that
  // the runtimes' `new URL('./worker.mjs', import.meta.url)` resolution depends
  // on — one bundle per vessel, each self-contained.
  entry: { index: 'src/index.ts', worker: 'src/worker.ts', 'child-worker': 'src/child-worker.ts' },
  format: 'esm',
  dts: true,
  clean: true,
  fixedExtension: true,
});
