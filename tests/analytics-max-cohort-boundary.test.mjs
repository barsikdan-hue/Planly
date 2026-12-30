import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import * as analytics from '../lib/analytics.ts';
const now = new Date('2026-12-29T12:00:00Z');
// Actual repository against a tiny in-memory query projection; native fixture
// separately asserts the same corrupted persisted FK outcome when CI is authorized.
function repository(kind) {
    const publication = { id: 'p-a', userId: 'agent-a', postId: 'a', postTargetId: 't-a', provider: 'MAX', status: 'PUBLISHED', publishedAt: new Date(now.getTime() - 1000), providerRemoteId: 'mid.owned', analyticsDestinationId: '-123', providerUrl: null };
    const account = { id: 'account-a', userId: 'agent-a', provider: kind === 'wrong-provider' ? 'VK' : 'MAX' };
    const target = { postId: kind === 'foreign-target' ? 'foreign-post' : 'a' };
    const metric = { remoteMessageId: 'mid.owned', destinationId: '-123', metric: 'views', source: kind === 'wrong-source' ? 'VK_WALL_POST' : 'MAX_MESSAGE', value: 0, observedAt: now, coverage: 'AVAILABLE', collectionError: null };
    const row = { publication, account, metric, text: kind === 'foreign-target' ? 'foreign-text-override' : 'own text' };
    const column = (name) => new Proxy({}, { get: (_target, key) => name + '.' + String(key) });
    const schema = { publications: column('publications'), posts: column('posts'), postTargets: column('postTargets'), socialAccounts: column('socialAccounts'), publicationMetrics: column('publicationMetrics') };
    const op = (kind) => (...args) => ({ kind, args });
    const flatten = (w) => w?.kind === 'and' ? w.args.flatMap(flatten) : [w];
    const q = { from() { return q; }, innerJoin() { return q; }, leftJoin() { return q; }, where(where) { const eqs = flatten(where).filter(x => x?.kind === 'eq'); const linked = eqs.some(x => x.args[0] === 'postTargets.postId' && x.args[1] === 'publications.postId'); const sameProvider = eqs.some(x => x.args[0] === 'socialAccounts.provider' && x.args[1] === 'MAX'); return Promise.resolve(linked && target.postId !== publication.postId || sameProvider && account.provider !== 'MAX' ? [] : [row]); } };
    const db = { select: () => q };
    const source = readFileSync(new URL('../lib/server/analytics/repository.ts', import.meta.url), 'utf8'), exports = {};
    runInNewContext(ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText, { exports, Date, require(name) { if (name === 'drizzle-orm')
            return { and: op('and'), eq: op('eq'), gte: op('gte'), lte: op('lte'), sql: op('sql') }; if (name.endsWith('/db/index.ts'))
            return { getDb: () => db }; if (name.endsWith('/db/schema.ts'))
            return schema; if (name === '../../analytics.ts')
            return analytics; throw Error(name); } });
    return exports;
}
const query = { provider: 'max', period: 7, page: 0 };
test('MAX stored metric list must never use a foreign post target or non-MAX account even with matching publication user', async () => { for (const kind of ['foreign-target', 'wrong-provider']) {
    const r = await repository(kind).listAnalytics('agent-a', query, now);
    assert.equal(r.eligibleCount, 0);
    assert.doesNotMatch(JSON.stringify(r), /foreign-text-override/);
} });
test('MAX historical metrics require MAX provenance while measured zero remains available', async () => { const wrong = await repository('wrong-source').listAnalytics('agent-a', query, now); assert.equal(wrong.total, null); assert.equal(wrong.observedCount, 0); assert.equal(wrong.rows[0].metric.value, null); const valid = await repository('valid').listAnalytics('agent-a', query, now); assert.equal(valid.total, 0); assert.equal(valid.observedCount, 1); });
