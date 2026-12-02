#!/usr/bin/env node
// Thin launcher. Everything lives in dist/, built by `npm run build` (and by `prepare`,
// so a fresh `npm install` of this package has a working binary).
import { main } from '../dist/cli.js';

main(process.argv).catch((err) => {
  process.stderr.write(`baton: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
