#!/usr/bin/env node
// og — ObjectGraph (.og) converter, resolver and validator (CLI entry point).
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runCli } from '../og/cli.js';

const io = {
  readFile: (p) => readFileSync(p, 'utf8'),
  readFileBuffer: (p) => readFileSync(p),
  writeFile: (p, t) => { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, t, 'utf8'); },
  stdout: (t) => process.stdout.write(t),
  stderr: (t) => process.stderr.write(t),
};

if (process.argv[2] === 'mcp' || process.argv[2] === 'hook') {
  const args = process.argv.slice(3);
  const self = new URL(import.meta.url);
  const target = process.argv[2] === 'mcp'
    ? new URL('./og-mcp.js', self)
    : new URL('../hooks/read-interceptor.js', self);
  const { spawnSync } = await import('node:child_process');
  const r = spawnSync(process.execPath, [fileURLToPath(target), ...args], { stdio: 'inherit' });
  process.exit(r.status ?? 1);
} else {
  process.exitCode = await runCli(process.argv.slice(2), io);
}
