#!/usr/bin/env node
import { main } from '../src/cli.mjs';

main(process.argv.slice(2)).then(
  (code) => { process.exitCode = code; },
  (err) => {
    console.error(`rea-crawl: ${err.message}`);
    process.exitCode = err.exitCode ?? 1;
  },
);
