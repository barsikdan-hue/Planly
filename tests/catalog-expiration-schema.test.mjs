import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
const json=path=>JSON.parse(readFileSync(new URL('../'+path,import.meta.url),'utf8'));
const sql=path=>readFileSync(new URL('../'+path,import.meta.url),'utf8');
test('expiry migrations are additive and do not rewrite historic balances, ownership or content',()=>{
 const old=json('drizzle/meta/0027_snapshot.json'),expiry=json('drizzle/meta/0028_snapshot.json'),audit=json('drizzle/meta/0029_snapshot.json');
 assert.equal(expiry.prevId,old.id);assert.equal(audit.prevId,expiry.id);
 const key='public.shared_library_items';
 for(const name of Object.keys(old.tables))if(name!==key)assert.deepEqual(expiry.tables[name],old.tables[name]);
 const table=structuredClone(expiry.tables[key]);assert.equal(table.columns.expires_at.notNull,false);assert.equal(table.columns.expires_at.type,'timestamp with time zone');delete table.columns.expires_at;
 assert.ok(table.indexes.shared_library_items_expiry_idx);delete table.indexes.shared_library_items_expiry_idx;assert.deepEqual(table,old.tables[key]);
 assert.deepEqual(expiry.enums,old.enums);assert.deepEqual(audit.tables,expiry.tables);
 const types=structuredClone(audit.enums);types['public.admin_audit_action'].values=types['public.admin_audit_action'].values.filter(x=>x!=='LIBRARY_EXPIRE');types['public.admin_audit_reason'].values=types['public.admin_audit_reason'].values.filter(x=>x!=='CATALOG_EXPIRY');assert.deepEqual(types,expiry.enums);
 assert.match(sql('drizzle/0028_catalog_expiration.sql'),/ADD COLUMN "expires_at" timestamp with time zone/);
 assert.doesNotMatch(sql('drizzle/0028_catalog_expiration.sql')+sql('drizzle/0029_catalog_expiration_audit.sql'),/\b(?:DROP|DELETE FROM|UPDATE\s+")\b/i);
 const journal=json('drizzle/meta/_journal.json').entries;assert.equal(journal[27].tag,'0027_admin_audit_events');assert.equal(journal[28].tag,'0028_catalog_expiration');assert.equal(journal[29].tag,'0029_catalog_expiration_audit');
});
