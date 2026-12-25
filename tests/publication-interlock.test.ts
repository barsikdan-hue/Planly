import test from 'node:test';
import assert from 'node:assert/strict';
import { createTelegramConnector } from '../lib/server/connectors/telegram.ts';
import { createMaxConnector } from '../lib/server/connectors/max.ts';
import { createVkConnector } from '../lib/server/connectors/vk.ts';

const flag = 'LENTARO_PUBLICATION_MODE';
for (const mode of ['blocked', 'BLOCKED', 'typo', '', ' live ']) {
  test(`all three publication adapters deny text and media before IO (${JSON.stringify(mode)})`, async t => {
    const previous = process.env[flag];
    t.after(() => { if (previous === undefined) delete process.env[flag]; else process.env[flag] = previous; });
    process.env[flag] = mode;
    let network = 0, tokenReads = 0;
    const transport: typeof fetch = async () => { network++; throw Error('Fixture must not use a provider'); };
    const connectors = [
      createTelegramConnector({token:'fixture',fetcher:transport}),
      createMaxConnector({token:'fixture',fetcher:transport}),
      createVkConnector({getAccessToken:async()=>{tokenReads++;return 'fixture';},fetchImpl:transport}),
    ];
    for (const connector of connectors) {
      for (const media of [[], [{name:'a.jpg',mimeType:'image/jpeg',bytes:Uint8Array.of(42),width:500,height:500}]]) {
        await assert.rejects(connector.publish({provider:connector.provider,publicationId:'fixture',socialAccountId:'fixture',
          destinationId:'-100123',bindingRevision:1,text:'fixture',media}), { code:'PUBLICATION_DISABLED' });
      }
    }
    assert.equal(network,0); assert.equal(tokenReads,0);
  });
}
