import { test } from 'node:test';
import assert from 'node:assert/strict';
import { analyticsCollectionViewer } from '../lib/server/analytics/collection-viewer.ts';
import { ForbiddenError, requireOwnerProviderAccess } from '../lib/server/auth/access.ts';

// All identities are synthetic. No database or provider is involved.
test('viewer hint matches the existing server gate, never role or a different identity', () => {
  process.env.OWNER_EMAIL = 'fixture-owner@example.invalid';
  const owner = {id:'owner-fixture', email:'fixture-owner@example.invalid'};
  const agent = {id:'agent-fixture', email:'agent@example.invalid', role:'ADMIN'};
  assert.equal(analyticsCollectionViewer(owner), owner.id);
  assert.equal(analyticsCollectionViewer(agent), null);
  assert.doesNotThrow(() => requireOwnerProviderAccess(owner));
  assert.throws(() => requireOwnerProviderAccess(agent), ForbiddenError);
  delete process.env.OWNER_EMAIL;
  assert.equal(analyticsCollectionViewer(owner), null);
});

test('provider capability reflects local configuration only for the configured owner, never for another agent',async()=>{
 const m=await import('../lib/server/analytics/collection-viewer.ts');
 assert.equal(typeof m.analyticsCollectionStatus,'function');
 const prior=process.env.OWNER_EMAIL;process.env.OWNER_EMAIL='fixture-owner@example.invalid';
 const owner={id:'a',email:'fixture-owner@example.invalid'},agent={id:'b',email:'agent@example.invalid',role:'ADMIN'};
 const all={MAX_BOT_TOKEN:'synthetic-max-token',VK_SERVICE_TOKEN:'synthetic-vk-token',LENTARO_VK_ANALYTICS_ENABLED:'true',TELEGRAM_ANALYTICS_WEBHOOK_SECRET:'synthetic_secret'};
 try{
  for(const provider of ['max','vk','telegram'] as const)assert.equal(m.analyticsCollectionStatus(agent,provider,all),'OWNER_ONLY');
  assert.equal(m.analyticsCollectionStatus(owner,'max',all),'OWNER_CAN_REQUEST');
  assert.equal(m.analyticsCollectionStatus(owner,'max',{}),'NOT_CONFIGURED');
  assert.equal(m.analyticsCollectionStatus(owner,'max',{MAX_BOT_TOKEN:'bad\r\nheader'}),'NOT_CONFIGURED');
  assert.equal(m.analyticsCollectionStatus(owner,'vk',all),'OWNER_CAN_REQUEST');
  assert.equal(m.analyticsCollectionStatus(owner,'vk',{VK_SERVICE_TOKEN:'synthetic-vk-token'}),'DISABLED');
  assert.equal(m.analyticsCollectionStatus(owner,'vk',{LENTARO_VK_ANALYTICS_ENABLED:'true'}),'NOT_CONFIGURED');
  assert.equal(m.analyticsCollectionStatus(owner,'vk',{LENTARO_VK_ANALYTICS_ENABLED:'true',VK_SERVICE_TOKEN:'bad token'}),'NOT_CONFIGURED');
  assert.equal(m.analyticsCollectionStatus(owner,'telegram',all),'CONFIGURED_UNVERIFIED');
  assert.equal(m.analyticsCollectionStatus(owner,'telegram',{}),'NOT_CONFIGURED');
  assert.equal(m.analyticsCollectionStatus(owner,'telegram',{TELEGRAM_ANALYTICS_WEBHOOK_SECRET:'bad secret'}),'NOT_CONFIGURED');
  assert.doesNotThrow(()=>requireOwnerProviderAccess(owner));assert.throws(()=>requireOwnerProviderAccess(agent),ForbiddenError);
 }finally{if(prior===undefined)delete process.env.OWNER_EMAIL;else process.env.OWNER_EMAIL=prior;}
});
