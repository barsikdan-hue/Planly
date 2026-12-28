import test from 'node:test';
import assert from 'node:assert/strict';
import * as contract from '../lib/contracts/shared-library.ts';

test('expiry is optional for legacy sharing, explicit null means no deadline',()=>{
  assert.deepEqual(contract.shareLibraryItemInputSchema.parse({shared:true}),{shared:true});
  assert.deepEqual(contract.shareLibraryItemInputSchema.parse({shared:true,expiresAt:null}),{shared:true,expiresAt:null});
  const expiry='2027-01-01T21:00:00.000Z';
  assert.deepEqual(contract.shareLibraryItemInputSchema.parse({shared:true,expiresAt:expiry}),{shared:true,expiresAt:expiry});
  assert.equal(contract.shareLibraryItemInputSchema.safeParse({shared:false,expiresAt:expiry}).success,false);
});
test('reject malformed or ambiguous timezone deadlines',()=>{
  for(const expiresAt of ['2027-01-01','2027-01-01T21:00:00','garbage','2027-02-31T21:00:00.000Z'])assert.equal(contract.shareLibraryItemInputSchema.safeParse({shared:true,expiresAt}).success,false);
});
test('Moscow inclusive calendar day is an exclusive UTC deadline',()=>{
  assert.equal(typeof contract.catalogMoscowDayExpiry,'function');
  assert.equal(contract.catalogMoscowDayExpiry('2026-12-31'),'2026-12-31T21:00:00.000Z');
  assert.equal(contract.catalogMoscowDayExpiry('2028-02-29'),'2028-02-29T21:00:00.000Z');
  assert.equal(contract.catalogMoscowDayExpiry('2027-02-29'),null);
  assert.equal(contract.catalogMoscowDayExpiry('2027-01-01T12:00:00'),null);
});
test('expired at exact deadline; signed URLs never outlast availability',()=>{
  assert.equal(typeof contract.catalogShareActive,'function');
  assert.equal(typeof contract.catalogPreviewTtl,'function');
  const now=new Date('2027-01-01T21:00:00.000Z');
  assert.equal(contract.catalogShareActive(null,now),true);
  assert.equal(contract.catalogShareActive(new Date(+now-1),now),false);
  assert.equal(contract.catalogShareActive(now,now),false);
  assert.equal(contract.catalogShareActive(new Date(+now+1),now),true);
  assert.equal(contract.catalogPreviewTtl(null,now),300);
  assert.equal(contract.catalogPreviewTtl(new Date(+now+12345),now),12);
  assert.equal(contract.catalogPreviewTtl(new Date(+now+600000),now),300);
  assert.equal(contract.catalogPreviewTtl(new Date(+now+999),now),0);
  assert.equal(contract.catalogPreviewTtl(now,now),0);
});

test('physical retirement requires explicit expired ADMIN catalog and no private post references',()=>{
  assert.equal(typeof contract.catalogSourceMayRetire,'function');
  const now=new Date('2027-01-02T00:00:00Z');const eligible={expiresAt:new Date(+now-1),ownerRole:'ADMIN',sourceStatus:'READY',hasPostReference:false};
  assert.equal(contract.catalogSourceMayRetire(eligible,now),true);
  for(const sample of [{expiresAt:null},{expiresAt:new Date(+now+1)},{ownerRole:'USER'},{sourceStatus:'USED'},{sourceStatus:'ARCHIVED'},{hasPostReference:true}])assert.equal(contract.catalogSourceMayRetire({...eligible,...sample},now),false);
});

test('calendar presets use Moscow calendar rather than UTC or a fixed 365-day year',()=>{
  assert.equal(typeof contract.catalogMoscowPresetDay,'function');
  const now=new Date('2027-01-31T22:30:00Z'); // Moscow 1 February
  assert.equal(contract.catalogMoscowPresetDay('week',now),'2027-02-08');
  assert.equal(contract.catalogMoscowPresetDay('month',now),'2027-02-28');
  assert.equal(contract.catalogMoscowPresetDay('year',now),'2027-12-31');
  assert.equal(contract.catalogMoscowPresetDay('month',new Date('2028-02-01T00:00:00Z')),'2028-02-29');
});
