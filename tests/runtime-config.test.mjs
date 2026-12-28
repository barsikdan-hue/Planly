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
  const nodeBases = [...dockerfile.matchAll(/^FROM (node:[^\s]+) AS (?:package-manager|runtime)\s*$/gm)].map((match) => match[1]);
  assert.equal(nodeBases.length, 2);
  assert.equal(nodeBases[0], nodeBases[1]);
  assert.match(dockerfile, /^FROM package-manager AS dependencies$/m);
  assert.match(dockerfile, /^FROM package-manager AS production-dependencies$/m);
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

test('runtime dependency install is independent, frozen and keeps migration tooling', async () => {
  const dockerfile = await readFile(new URL('../Dockerfile', import.meta.url), 'utf8');
  const sections = dockerfile.split(/^FROM /m);
  const production = sections.find((part) => part.startsWith('package-manager AS production-dependencies\n'));
  const build = sections.find((part) => part.startsWith('dependencies AS build\n'));
  const runtime = sections.find((part) => / AS runtime\n/.test(part));
  assert.ok(production && build && runtime);
  assert.match(production, /^RUN pnpm fetch --prod --frozen-lockfile --ignore-scripts$/m);
  assert.match(production, /^RUN --network=none pnpm install --prod --offline --frozen-lockfile$/m);
  assert.doesNotMatch(production, /COPY --from=(?:dependencies|build)/);
  assert.match(build, /^RUN pnpm build$/m);
  assert.match(runtime, /^COPY --from=production-dependencies --chown=node:node \/app\/node_modules \.\/node_modules$/m);
  assert.doesNotMatch(runtime, /COPY --from=build[^\n]*node_modules/);
  assert.match(runtime, /^RUN --network=none --mount=type=bind,from=build,source=\/app\/scripts\/verify-runtime-dependencies\.mjs,target=\/tmp\/verify-runtime-dependencies\.mjs,ro node \/tmp\/verify-runtime-dependencies\.mjs$/m);
  const verifier = await readFile(new URL('../scripts/verify-runtime-dependencies.mjs', import.meta.url), 'utf8');
  for (const [binding, module] of [['fs','fs'], ['path','path'], ['crypto','crypto']]) {
    assert.ok(verifier.includes(`import ${binding} from 'node:${module}';`));
  }
  assert.ok(verifier.includes("import { createRequire } from 'node:module';"));
  assert.doesNotMatch(verifier, /\brequire\s*\(/);
  for (const [name, version] of [['drizzle-kit', '0.31.10'], ['typescript', '5.9.3']]) {
    assert.equal(pkg.dependencies[name], version);
    assert.equal(pkg.devDependencies[name], undefined);
  }
  assert.equal(pkg.dependencies.bullmq, '5.81.5');
  const policy = await readFile(new URL('../pnpm-workspace.yaml', import.meta.url), 'utf8');
  assert.match(policy, /^minimumReleaseAge: 10080$/m);
  assert.match(policy, /^minimumReleaseAgeIgnoreMissingTime: false$/m);
  assert.match(policy, /^trustLockfile: false$/m);
  assert.match(policy, /^strictDepBuilds: true$/m);
  assert.match(policy, /^  'recharts@3\.8\.0>es-toolkit': 1\.53\.1$/m);
  assert.match(policy, /^  '@babel\/core@7\.29\.6>semver': 6\.3\.2$/m);
  assert.match(policy, /^  '@babel\/helper-compilation-targets@7\.28\.6>semver': 6\.3\.2$/m);
});

test('unused server image optimizer is disabled; static image sources remain direct', async () => {
  const config = await readFile(new URL('../next.config.ts', import.meta.url), 'utf8');
  assert.match(config, /images:\s*\{\s*unoptimized:\s*true\s*\}/);
  const dockerfile = await readFile(new URL('../Dockerfile', import.meta.url), 'utf8');
  assert.match(dockerfile, /^COPY --from=build --chown=node:node .* \/app\/next\.config\.ts \.\/$/m);
});

test('terminal runtime removes only pinned unused global package managers and verifies merged absence', async () => {
  const dockerfile = await readFile(new URL('../Dockerfile', import.meta.url), 'utf8');
  const [beforeRuntime, runtime] = dockerfile.split(/^FROM node:[^\n]+ AS runtime\n/m);
  assert.ok(beforeRuntime && runtime);
  const start = runtime.indexOf('# Omit unused global package managers from the merged terminal filesystem.');
  const end = runtime.indexOf('\nUSER node', start);
  assert.ok(start >= 0 && end > start);
  const removal = runtime.slice(start, end);
  assert.match(removal, /RUN --network=none set -eu;/);
  const tools = ['npm', 'npx', 'corepack', 'yarn', 'yarnpkg'];
  const directories = ['/usr/local/lib/node_modules/npm', '/usr/local/lib/node_modules/corepack', '/opt/yarn-v1.22.22'];
  const links = tools.map(name => '/usr/local/bin/' + name);
  assert.ok(removal.includes('rm -- ' + links.join(' ') + ';'));
  assert.ok(removal.includes('rm -rf -- ' + directories.join(' ') + ';'));
  assert.equal((removal.match(/\brm\s/g) ?? []).length, 2);
  assert.doesNotMatch(beforeRuntime, /rm -rf -- \/usr\/local\/lib\/node_modules\/npm/);
  for (const [file, link] of [['npm','../lib/node_modules/npm/bin/npm-cli.js'], ['npx','../lib/node_modules/npm/bin/npx-cli.js'], ['corepack','../lib/node_modules/corepack/dist/corepack.js'], ['yarn','/opt/yarn-v1.22.22/bin/yarn'], ['yarnpkg','/opt/yarn-v1.22.22/bin/yarnpkg']]) {
    assert.ok(removal.includes(`test "$(readlink /usr/local/bin/${file})" = ${link};`));
  }
  for (const hash of ['7c04bf69824d17a1db64defd3a9a86d538781bf2d6ca2764e3f1143fa5b71166','75263c04afcfc2acecfab8baab4e03a11f6f396cff3e83fb375936123fb57dcd','9533b84eaaeea708ab99bcf92772bc81c7389f90a04f8b0188c163f9b3b621c3']) {
    assert.ok(removal.includes(hash));
  }
  assert.match(removal, /test ! -e "\$removed"; test ! -L "\$removed";/);
  assert.match(removal, /for manager in npm npx corepack yarn yarnpkg pnpm pnpx;/);
  assert.match(removal, /test "\$\(node --version\)" = v22\.24\.0/);
  const verifier = await readFile(new URL('../scripts/verify-runtime-dependencies.mjs', import.meta.url), 'utf8');
  const smoke = await readFile(new URL('./self-host-smoke.mjs', import.meta.url), 'utf8');
  for (const file of [...links, ...directories, '/usr/local/bin/pnpm', '/usr/local/bin/pnpx']) {
    assert.ok(verifier.includes(file));
    assert.ok(smoke.includes(file));
  }
  assert.ok(verifier.includes('fs.lstatSync(managerPath)') && verifier.includes('RUNTIME_GLOBAL_MANAGER_PRESENT'));
  assert.ok(smoke.includes('MERGED_GLOBAL_PACKAGE_MANAGERS_ABSENT'));
});
