import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// Run the actual TypeScript source in isolated VM modules, with explicit fake
// implementations for every imported service. No test DB/queue/provider is used.
const runner = fileURLToPath(new URL('./helpers/publication-outcome-vm.mjs', import.meta.url));
for (const name of [
  'confirmed success before stale observer remains PUBLISHED',
  'same-attempt confirmed success after observer ambiguity is accepted',
  'true stale and thrown handoff remain permanent ambiguous without retry',
  'late TEMPORARY after ambiguity cannot requeue',
  'late AUTH after ambiguity does not mutate observed or owner connection',
  'valid current AUTH and TEMPORARY preserve existing failure policy',
  'late outcome cannot overwrite a newer active attempt or different terminal state',
  'already observed historical PUBLISHING receipts retain exact values and receive legacy permanent ambiguity diagnosis',
  'claimed late success or failure cannot replace any newly attached receipt marker',
  'observer CAS protects every changed nullable receipt and sub-millisecond timestamp',
  'blocked before claim and after claim cannot call sender or retry',
  'stale observer cannot touch a separately advanced attempt',
]) test(name, () => {
  const child = spawnSync(process.execPath, ['--experimental-vm-modules', runner, name], {
    env: process.platform === 'win32' && process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {},
    encoding:'utf8', timeout:10_000, maxBuffer:1024*1024,
  });
  assert.ifError(child.error);
  assert.equal(child.status, 0, child.stderr);
  assert.match(child.stdout, /^PASS /);
});
