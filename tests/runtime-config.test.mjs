import { readFile } from 'node:fs/promises';
import test from 'node:test';
import assert from 'node:assert/strict';

const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));

test('production runtime uses standard Next.js commands', () => {
  assert.equal(pkg.scripts.dev, 'next dev');
  assert.equal(pkg.scripts.build, 'next build && node scripts/verify-analytics-build.mjs');
  assert.equal(pkg.scripts.start, 'next start');
  assert.equal(pkg.scripts.typecheck, 'tsc --noEmit');
  assert.ok(typeof pkg.scripts.test === 'string' && pkg.scripts.test.includes('node --test'));
  assert.equal(pkg.packageManager, 'pnpm@11.25.0');
  assert.equal(pkg.engines.node, '>=22.24.0');
  assert.equal(pkg.dependencies.next, '16.5.2');
  assert.equal(pkg.devDependencies['eslint-config-next'], pkg.dependencies.next);
});

test('Node security baseline and immutable base stay aligned for build and runtime', async () => {
  const nodeVersion = pkg.engines.node.slice(2);
  assert.match(nodeVersion, /^22\.\d+\.\d+$/);
  const dockerfile = await readFile(new URL('../Dockerfile', import.meta.url), 'utf8');
  const nodeBases = [...dockerfile.matchAll(/^FROM (node:[^\s]+) AS (?:dependencies|runtime)\s*$/gm)].map((match) => match[1]);
  assert.equal(nodeBases.length, 2);
  assert.equal(nodeBases[0], nodeBases[1]);
  assert.ok(nodeBases[0].startsWith(`node:${nodeVersion}-bookworm-slim@sha256:`));
  assert.match(nodeBases[0], /@sha256:[0-9a-f]{64}$/);
  for (const [workflow, expectedCount] of [
    ['ci.yml', 1], ['self-host.yml', 2], ['max-live-media.yml', 1],
    ['max-live-text.yml', 1], ['max-preflight.yml', 1],
  ]) {
    const source = await readFile(new URL(`../.github/workflows/${workflow}`, import.meta.url), 'utf8');
    const versions = [...source.matchAll(/^\s*node-version:\s*(\d+\.\d+\.\d+)\s*$/gm)].map((match) => match[1]);
    assert.deepEqual(versions, Array(expectedCount).fill(nodeVersion), workflow);
  }
});
