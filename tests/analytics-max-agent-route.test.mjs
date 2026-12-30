import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { analyticsRefreshSchema, analyticsQuerySchema } from '../lib/contracts/analytics.ts';
import { PayloadLimitError, readBoundedJson } from '../lib/server/analytics/body.ts';
const owner = { id: 'owner', email: 'owner@example.invalid' }, agent = { id: 'agent', email: 'agent@example.invalid' };
const create = (actor = agent, enabled = false) => {
    const calls = [];
    class Forbidden extends Error {
    }
    ;
    const auth = { requireApiOwner: async () => actor }, access = { requireOwnerProviderAccess: (x) => { if (x.email !== owner.email)
            throw new Forbidden(); } };
    const http = { analyticsJson: (data, status = 200) => Response.json(data, { status }), analyticsApiError: (err) => Response.json({}, { status: err instanceof Forbidden ? 403 : err.name === 'ZodError' ? 422 : 503 }), requireAnalyticsRefreshRequest: (r) => { if (r.headers.get('X-Planly-Analytics') !== '1')
            throw new Forbidden(); }, analyticsQuery: (request) => { const url = new URL(request.url); return analyticsQuerySchema.parse({ provider: url.searchParams.get('provider'), period: 7, page: 0 }); } };
    const maxAgent = { maxAgentCollectionStatus: async (identity, request) => { assert.equal(identity, actor); assert.equal(request.method, 'GET'); calls.push('agent-status'); return 'AGENT_CAN_REQUEST'; }, refreshMaxAgentAnalytics: async (identity, request, input) => { assert.equal(identity, actor); assert.equal(request.method, 'POST'); assert.equal(input.provider, 'max'); calls.push('agent-max'); return { checked: 1 }; } };
    function route(file) { const source = readFileSync(new URL('../' + file, import.meta.url), 'utf8'), exports = {}; const js = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText; runInNewContext(js, { exports, Response, require(name) { if (name.endsWith('/auth/owner.ts'))
            return auth; if (name.endsWith('/auth/access.ts'))
            return { ...access, ForbiddenError: Forbidden }; if (name.endsWith('/contracts/analytics.ts'))
            return { analyticsRefreshSchema }; if (name.endsWith('/analytics/http.ts'))
            return http; if (name.endsWith('/analytics/body.ts'))
            return { PayloadLimitError, readBoundedJson }; if (name.endsWith('/analytics/refresh.ts'))
            return { refreshMaxAnalytics: async () => { calls.push('owner-max'); return {}; }, refreshVkAnalytics: async () => { calls.push('owner-vk'); return {}; } }; if (name.endsWith('/analytics/repository.ts'))
            return { vkAnalyticsEnabled: () => true, listAnalytics: async (id) => { assert.equal(id, actor.id); return { total: null }; } }; if (name.endsWith('/analytics/collection-viewer.ts'))
            return { analyticsCollectionViewer: () => actor === owner ? owner.id : null, analyticsCollectionStatus: () => actor === owner ? 'OWNER_CAN_REQUEST' : 'OWNER_ONLY' }; if (name.endsWith('/analytics/max-agent-guard.ts'))
            return { maxAgentAnalyticsEnabled: () => enabled }; if (name.endsWith('/analytics/max-agent.ts'))
            return maxAgent; throw Error(name); } }); return exports; }
    return { calls, post: route('app/api/analytics/refresh/route.ts').POST, get: route('app/api/analytics/route.ts').GET };
};
const request = (provider, extra = {}, marker = true, expected = null) => new Request('https://fixture.invalid/api/analytics/refresh', { method: 'POST', headers: { 'content-type': 'application/json', ...(marker ? { 'X-Planly-Analytics': '1' } : {}), ...(expected ? { 'X-Lentaro-Analytics-Actor': expected } : {}) }, body: JSON.stringify({ provider, period: 7, page: 0, ...extra }) });
test('agent refresh is default-off and cannot borrow owner MAX/VK or request Telegram or arbitrary target', async () => { let f = create(); assert.equal((await f.post(request('max'))).status, 403); assert.deepEqual(f.calls, []); f = create(agent, true); for (const r of [request('vk', {}, true, 'agent'), request('telegram', {}, true, 'agent'), request('max', {}, false, 'agent'), request('max'), request('max', {}, true, 'other')])
    assert.equal((await f.post(r)).status, 403); assert.equal((await f.post(request('max', { destinationId: 'foreign' }, true, 'agent'))).status, 422); assert.deepEqual(f.calls, []); assert.equal((await f.post(request('max', {}, true, 'agent'))).status, 200); assert.deepEqual(f.calls, ['agent-max']); });
test('owner collector and unrelated provider stay unchanged; GET capability only for exact MAX agent', async () => { let f = create(owner, true); assert.equal((await f.post(request('max', {}, true, 'agent'))).status, 403); assert.equal((await f.post(request('max'))).status, 200); assert.equal((await f.post(request('vk'))).status, 200); assert.deepEqual(f.calls, ['owner-max', 'owner-vk']); f = create(agent, true); for (const provider of ['telegram', 'vk'])
    assert.equal((await (await f.get(new Request('https://fixture.invalid/api/analytics?provider=' + provider))).json()).collectionStatus, 'OWNER_ONLY'); assert.deepEqual(f.calls, []); assert.equal((await (await f.get(new Request('https://fixture.invalid/api/analytics?provider=max'))).json()).collectionStatus, 'AGENT_CAN_REQUEST'); assert.deepEqual(f.calls, ['agent-status']); });
