-- Synthetic local database only. No auth, object store or provider call.
BEGIN;
INSERT INTO users(id,email,display_name,role,access_state,auth_initialized,password_hash) VALUES
 ('e227-owner','owner@example.test','Synthetic owner','ADMIN','ACTIVE',true,'synthetic-not-an-auth-hash'),
 ('e227-agent','agent@example.test','Synthetic agent','USER','ACTIVE',true,'synthetic-not-an-auth-hash');
INSERT INTO account_email_verifications(user_id,verified_at) VALUES('e227-agent','2026-01-01T00:00:00Z');
INSERT INTO billing_entitlements(user_id,mode,paid_through) VALUES('e227-agent','TEST','2026-02-01T00:00:00Z');
INSERT INTO posts(id,user_id,base_text,status) VALUES('e227-post','e227-owner','Synthetic old draft','DRAFT');
INSERT INTO login_rate_limits(key_hash,failed_count,window_started_at) VALUES(repeat('a',64),2,'2026-01-01T00:00:00Z');
-- Deliberate metadata-only row: no physical object or storage proof is claimed.
INSERT INTO media_assets(id,user_id,storage_key,original_name,mime_type,byte_size,checksum,width,height)
 VALUES('e227-media','e227-owner','synthetic/e227-only','seed.png','image/png',1,repeat('b',64),1,1);
INSERT INTO user_invitations(id,email,token_hash,created_by,status,expires_at)
 VALUES('e227-invite','invite@example.test',repeat('c',64),'e227-owner','PENDING','2026-02-01T00:00:00Z');
COMMIT;
