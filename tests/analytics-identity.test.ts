import test from 'node:test';
import assert from 'node:assert/strict';
import {publicationIdentity} from '../lib/server/analytics/repository.ts';

test('legacy MAX delivery with a mid prefix remains eligible for provider identity verification',()=>{
  const publication={provider:'MAX',providerRemoteId:'mid.synthetic_42',analyticsDestinationId:null} as Parameters<typeof publicationIdentity>[0];
  assert.deepEqual(publicationIdentity(publication),{remoteId:'mid.synthetic_42',destinationId:null});
  assert.equal(publicationIdentity({...publication,providerRemoteId:null}),null);
  assert.equal(publicationIdentity({...publication,providerRemoteId:'mid.x/42'}),null);
});

test('VK receipt derives exact community identity and rejects contradictory persisted proof',()=>{
  const base={provider:'VK',providerRemoteId:'-123_42',analyticsDestinationId:null,socialBindingDestinationId:null} as Parameters<typeof publicationIdentity>[0];
  assert.deepEqual(publicationIdentity(base),{remoteId:'-123_42',destinationId:'-123'});
  assert.equal(publicationIdentity({...base,analyticsDestinationId:'-999'}),null);
  assert.equal(publicationIdentity({...base,socialBindingDestinationId:'-999'}),null);
  assert.equal(publicationIdentity({...base,providerRemoteId:'123_42'}),null);
});