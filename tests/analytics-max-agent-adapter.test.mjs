import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import * as crypto from 'node:crypto';
import * as guards from '../lib/server/analytics/max-agent-guard.ts';
import * as pageCollector from '../lib/server/analytics/max-agent-page.ts';
import * as max from '../lib/server/analytics/max.ts';
import * as body from '../lib/server/analytics/body.ts';
import * as analytics from '../lib/analytics.ts';
import * as connector from '../lib/server/connectors/max.ts';
// Exact production adapter is evaluated against disposable JS doubles, not a
// database/Redis/network. The policy/fence/page collector and provider parsers
// are real. Assert actual SQL ownership predicates and IO admission order.
function fixture(options = {}) {
    const now = Date.now(), user = { id: 'agent-a', email: 'agent-a@example.invalid', role: 'USER', authInitialized: true, accessState: 'ACTIVE', sessionVersion: 3, accessExpiresAt: new Date(now + 600000) }, identity = { id: user.id, email: user.email };
    const account = { id: 'account-a', userId: user.id, provider: 'MAX', providerAccountId: '-123', enabled: true, connectionStatus: 'CONNECTED', connectionGeneration: 4, bindingRevision: 9 };
    const actor = { userId: user.id, sessionId: 'session-a', sessionVersion: 3, sessionExpiresAt: now + 600000 };
    const binding = { accountId: account.id, userId: user.id, provider: 'MAX', destinationId: '-123', humanId: '12', botId: '23', configRevision: 'a'.repeat(64), sessionVersion: 3, revision: 9 };
    const publication = { id: 'pub-a', userId: user.id, postId: 'post-a', postTargetId: 'target-a', provider: 'MAX', status: 'PUBLISHED', publishedAt: new Date(now - 3000), updatedAt: new Date(now - 2000), providerRemoteId: 'mid.owned', analyticsDestinationId: '-123', socialBindingRevision: 9, socialBindingDestinationId: '-123', attemptCount: 1, idempotencyKey: 'receipt-a' };
    const row = { publication, post: { id: 'post-a', userId: user.id, updatedAt: new Date(now - 1000) }, target: { id: 'target-a', postId: 'post-a', socialAccountId: account.id, updatedAt: new Date(now - 1000) }, nextAttemptAt: null };
    const token = 'synthetic-server-token-never-returned', calls = [], saved = [], conditions = [], locks = [];
    let txActive = false, chatReads = 0, currentLockOrder = [];
    let txCount = 0;
    function tbl(name, fields) { return Object.fromEntries([['name', name], ...fields.map(f => [f, name + '.' + f])]); }
    const schema = { accountEmailVerifications: tbl('accountEmailVerifications', ['userId']), postTargets: tbl('postTargets', ['id', 'postId', 'socialAccountId', 'updatedAt']), posts: tbl('posts', ['id', 'userId', 'updatedAt']), publications: tbl('publications', ['id', 'userId', 'postId', 'postTargetId', 'provider', 'status', 'providerRemoteId', 'publishedAt']), publicationMetrics: tbl('publicationMetrics', ['publicationId', 'nextAttemptAt']), socialAccounts: tbl('socialAccounts', ['id', 'userId', 'provider']), socialBindings: tbl('socialBindings', ['accountId']), users: tbl('users', ['id']) };
    const op = (kind) => (...args) => ({ kind, args });
    const flatten = (condition) => condition?.kind === 'and' ? condition.args.flatMap(flatten) : [condition];
    const check = (where, kind, column, value) => assert.ok(flatten(where).some(c => c?.kind === kind && c.args[0] === column && c.args[1] === value), `missing ${kind} ${column}`);
    function select(selection) { let table, where, locked = false; const q = { from(t) { table = t; return q; }, innerJoin() { return q; }, leftJoin() { return q; }, where(w) { where = w; return q; }, orderBy() { return q; }, limit() { return q; }, offset() { return q; }, for() { locked = true; return q; }, then(resolve, reject) { try {
            let result = [];
            if (table === schema.socialAccounts)
                result = [{ id: account.id }];
            else if (table === schema.users)
                result = [user];
            else if (table === schema.socialBindings)
                result = [binding];
            else if (table === schema.accountEmailVerifications)
                result = [{ id: user.id }];
            else if (table === schema.publications && selection.publication) {
                assert.ok(txActive);
                check(where, 'eq', 'publications.userId', user.id);
                check(where, 'eq', 'posts.userId', user.id);
                check(where, 'eq', 'postTargets.postId', 'publications.postId');
                check(where, 'eq', 'postTargets.socialAccountId', account.id);
                check(where, 'eq', 'publications.provider', 'MAX');
                check(where, 'eq', 'publications.status', 'PUBLISHED');
                if (locked)
                    check(where, 'eq', 'publications.id', publication.id);
                conditions.push({ kind: locked ? 'recheck' : 'page', where });
                result = [row];
            }
            else if (table === schema.publications) {
                assert.ok(txActive);
                check(where, 'ne', 'publications.userId', user.id);
                check(where, 'eq', 'publications.providerRemoteId', publication.providerRemoteId);
                result = options.foreignReceipt ? [{ id: 'foreign-pub' }] : [];
            }
            else
                throw Error('unhandled select');
            return Promise.resolve(result).then(resolve, reject);
        }
        catch (error) {
            return Promise.reject(error).then(resolve, reject);
        } } }; return q; }
    const tx = { select, execute: async () => { assert.equal(txActive, true); } };
    const db = { select, transaction: async (fn) => { assert.equal(txActive, false); txActive = true; txCount++; currentLockOrder = []; try {
            return await fn(tx);
        }
        finally {
            locks.push(currentLockOrder.join('/'));
            txActive = false;
        } } };
    class ForbiddenError extends Error {
    }
    class SocialConnectionError extends Error {
    }
    ;
    const lockState = { SocialConnectionError, lockConnectionActor: async (t, h) => { assert.equal(t, tx); assert.equal(h, 'hash:request-only'); currentLockOrder.push('user'); return { ...actor }; }, lockOwnedConnectionAccount: async (t, a, id) => { assert.equal(t, tx); assert.equal(a.userId, user.id); assert.equal(id, account.id); currentLockOrder.push('account/session'); return { ...account }; }, lockProviderDestinations: async (t, provider) => { assert.equal(t, tx); assert.equal(provider, 'MAX'); currentLockOrder.push('provider'); }, assertDestinationAvailable: async (t, id, provider, destination) => { assert.equal(t, tx); assert.equal(id, account.id); assert.equal(provider, 'MAX'); assert.equal(destination, '-123'); if (options.foreignDestination)
            throw new SocialConnectionError(); } };
    const fetcher = async (input, init) => { assert.equal(txActive, true, 'network start must be inside fresh local admission'); assert.equal(init?.method, 'GET'); assert.equal(init.redirect, 'error'); assert.equal(new Headers(init.headers).get('authorization'), token); const url = String(input), path = new URL(url).pathname + new URL(url).search; calls.push(path); let payload; if (path === '/me')
        payload = { is_bot: true, user_id: 23 };
    else if (path === '/chats/-123') {
        chatReads++;
        payload = { chat_id: -123, type: 'channel', status: 'active' };
        if (chatReads === 2 && options.revokeOnChat)
            account.connectionGeneration++;
    }
    else if (path === '/chats/-123/members/me')
        payload = { user_id: 23, is_bot: true, is_owner: true, is_admin: true };
    else if (path === '/chats/-123/members?user_ids=12')
        payload = { members: [{ user_id: 12, is_bot: false, is_owner: true, is_admin: true }] };
    else if (path === '/messages/mid.owned') {
        payload = { recipient: { chat_id: -123 }, body: { mid: 'mid.owned' }, stat: { views: 0 } };
        if (options.revokeOnMessage)
            account.connectionGeneration++;
    }
    else
        throw Error('unapproved path'); const r = Response.json(payload); Object.defineProperty(r, 'url', { value: url }); return r; };
    const source = readFileSync(new URL('../lib/server/analytics/max-agent.ts', import.meta.url), 'utf8'), exports = {};
    const js = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
    runInNewContext(js, { exports, Date, performance, AbortController, AbortSignal, URL, Response, Request, require(name) { if (name === 'node:crypto')
            return crypto; if (name === 'drizzle-orm')
            return { and: op('and'), eq: op('eq'), ne: op('ne'), gte: op('gte'), lte: op('lte'), desc: op('desc'), sql: op('sql') }; if (name.endsWith('/db/index.ts'))
            return { getDb: () => db }; if (name.endsWith('/db/schema.ts'))
            return schema; if (name.endsWith('/env.ts'))
            return { getOwnerEmail: () => 'owner@example.invalid' }; if (name.endsWith('/auth/access.ts'))
            return { ForbiddenError }; if (name.endsWith('/auth/owner.ts'))
            return { requestCookie: () => 'request-only' }; if (name.endsWith('/auth/session.ts'))
            return { SESSION_COOKIE_NAME: 'fixture-session', sessionTokenHash: (s) => 'hash:' + s }; if (name.endsWith('/auth/account-config.ts'))
            return { readM2Features: () => ({ kind: 'ENFORCED' }) }; if (name.endsWith('/connectors/max.ts'))
            return connector; if (name.endsWith('/social-connections/config.ts'))
            return { socialConnectionConfig: () => ({ token, revision: binding.configRevision }) }; if (name.endsWith('/social-connections/state.ts'))
            return lockState; if (name.endsWith('/scheduler/redis.ts'))
            return { createPublicationProducerConnection: () => ({ connect: async () => { }, set: async (key, value, ex, seconds, nx) => { assert.equal(key, 'lentaro:analytics:max-agent:' + crypto.createHash('sha256').update(user.id).digest('hex')); assert.deepEqual([value, ex, seconds, nx], ['1', 'EX', 60, 'NX']); return options.rateLimited ? null : 'OK'; }, disconnect: () => { } }) }; if (name === '../../analytics.ts')
            return analytics; if (name === './body.ts')
            return body; if (name === './max.ts')
            return max; if (name === './max-agent-page.ts')
            return pageCollector; if (name === './max-agent-guard.ts')
            return { ...guards, maxAgentAnalyticsEnabled: () => options.enabled !== false, createMaxAgentReadFence: (o) => guards.createMaxAgentReadFence({ ...o, fetcher }) }; if (name === './repository.ts')
            return { saveCollectionResultInTransaction: async (t, input) => { assert.equal(t, tx); assert.equal(txActive, true); saved.push(input); return true; } }; throw Error('unexpected import ' + name); } });
    return { api: exports, identity, calls, saved, conditions, locks, txCount: () => txCount };
}
const query = { provider: 'max', period: 7, page: 0 }, request = () => new Request('https://fixture.invalid/api/analytics/refresh', { method: 'POST' });
test('actual MAX agent adapter scopes every provider read and saves real measured zero only in a freshly admitted transaction', async () => { const f = fixture(); assert.equal(await f.api.maxAgentCollectionStatus(f.identity, request()), 'AGENT_CAN_REQUEST'); assert.deepEqual(f.calls, []); const r = await f.api.refreshMaxAgentAnalytics(f.identity, request(), query); assert.deepEqual(f.calls, ['/me', '/chats/-123', '/chats/-123/members/me', '/chats/-123/members?user_ids=12', '/chats/-123', '/messages/mid.owned']); assert.equal(r.observed, 1); assert.equal(f.saved.length, 1); assert.equal(f.saved[0].value, 0); assert.equal(f.saved[0].userId, 'agent-a'); assert.equal(f.saved[0].publicationId, 'pub-a'); assert.equal(f.conditions.filter(x => x.kind === 'recheck').length, 3); assert.ok(f.locks.every(x => x === 'user/account/session/provider')); assert.doesNotMatch(JSON.stringify(r), /synthetic-server-token|mid\.owned|agent-a|-123/); });
test('disabled, conflicting foreign destination, or rate-limited agent never touches provider', async () => { for (const options of [{ enabled: false }, { foreignDestination: true }, { rateLimited: true }]) {
    const f = fixture(options);
    try {
        const r = await f.api.refreshMaxAgentAnalytics(f.identity, request(), query);
        assert.equal(r.agentError, 'RATE_LIMITED');
    }
    catch (error) {
        assert.equal(error.constructor.name, 'ForbiddenError');
    }
    assert.deepEqual(f.calls, []);
    assert.deepEqual(f.saved, []);
} });
test('foreign duplicate persisted remote receipt forbids even metric GET after verified role check', async () => { const f = fixture({ foreignReceipt: true }); const r = await f.api.refreshMaxAgentAnalytics(f.identity, request(), query); assert.deepEqual(f.calls, ['/me', '/chats/-123', '/chats/-123/members/me', '/chats/-123/members?user_ids=12']); assert.equal(r.observed, 0); assert.equal(r.agentError, 'BINDING_CHANGED'); assert.deepEqual(f.saved, []); });
test('actual adapter revalidates between the two reader GETs and again after provider reply', async () => { for (const options of [{ revokeOnChat: true }, { revokeOnMessage: true }]) {
    const f = fixture(options);
    const r = await f.api.refreshMaxAgentAnalytics(f.identity, request(), query);
    assert.equal(r.observed, 0);
    assert.equal(r.agentError, 'BINDING_CHANGED');
    assert.equal(f.calls.includes('/messages/mid.owned'), !!options.revokeOnMessage);
    assert.deepEqual(f.saved, []);
} });
