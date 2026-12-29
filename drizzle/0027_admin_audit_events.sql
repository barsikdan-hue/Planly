CREATE TYPE "public"."admin_audit_action" AS ENUM('USER_BLOCK', 'USER_RESTORE', 'USER_SET_EXPIRY', 'USER_UNLIMITED', 'USER_DELETE', 'USER_RESET_PASSWORD', 'USER_REVOKE_SESSIONS', 'INVITATION_CREATE', 'INVITATION_REVOKE', 'LIBRARY_SHARE', 'LIBRARY_UNSHARE', 'POST_RESCHEDULE');--> statement-breakpoint
CREATE TYPE "public"."admin_audit_outcome" AS ENUM('DB_COMMITTED', 'NO_CHANGE', 'CLEANUP_PENDING', 'QUEUE_RECONCILE_PENDING', 'REJECTED', 'FAILED', 'UNKNOWN');--> statement-breakpoint
CREATE TYPE "public"."admin_audit_reason" AS ENUM('OWNER_REQUEST', 'SECURITY', 'SUPPORT', 'INVITE_MANAGEMENT', 'CATALOG_CHANGE', 'SCHEDULE_CHANGE');--> statement-breakpoint
CREATE TABLE "admin_audit_events" (
	"operation_id" uuid PRIMARY KEY NOT NULL,
	"related_operation_id" uuid,
	"actor_ref" text NOT NULL,
	"subject_ref" text NOT NULL,
	"target_user_ref" text,
	"action" "admin_audit_action" NOT NULL,
	"reason" "admin_audit_reason" NOT NULL,
	"outcome" "admin_audit_outcome" NOT NULL,
	"occurred_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "admin_audit_ref_format" CHECK ("admin_audit_events"."actor_ref" ~ '^[0-9a-f]{64}$' AND "admin_audit_events"."subject_ref" ~ '^[0-9a-f]{64}$' AND ("admin_audit_events"."target_user_ref" IS NULL OR "admin_audit_events"."target_user_ref" ~ '^[0-9a-f]{64}$')),
	CONSTRAINT "admin_audit_scope" CHECK (
    ("admin_audit_events"."action" NOT IN ('USER_BLOCK','USER_RESTORE','USER_SET_EXPIRY','USER_UNLIMITED','USER_DELETE','USER_RESET_PASSWORD','USER_REVOKE_SESSIONS')
      OR ("admin_audit_events"."target_user_ref" IS NOT NULL AND "admin_audit_events"."target_user_ref" = "admin_audit_events"."subject_ref"))
    AND ("admin_audit_events"."action" <> 'POST_RESCHEDULE' OR "admin_audit_events"."target_user_ref" IS NOT NULL)
  ),
	CONSTRAINT "admin_audit_outcome_scope" CHECK (
    ("admin_audit_events"."related_operation_id" IS NOT NULL AND "admin_audit_events"."related_operation_id" <> "admin_audit_events"."operation_id" AND "admin_audit_events"."outcome" IN ('REJECTED','FAILED','UNKNOWN'))
    OR ("admin_audit_events"."related_operation_id" IS NULL AND (
      ("admin_audit_events"."action" = 'USER_DELETE' AND "admin_audit_events"."outcome" = 'CLEANUP_PENDING')
      OR ("admin_audit_events"."action" = 'POST_RESCHEDULE' AND "admin_audit_events"."outcome" IN ('QUEUE_RECONCILE_PENDING','NO_CHANGE'))
      OR ("admin_audit_events"."action" NOT IN ('USER_DELETE','POST_RESCHEDULE') AND "admin_audit_events"."outcome" IN ('DB_COMMITTED','NO_CHANGE'))
    ))
  )
);
--> statement-breakpoint
CREATE INDEX "admin_audit_order_idx" ON "admin_audit_events" USING btree ("occurred_at","operation_id");--> statement-breakpoint
CREATE INDEX "admin_audit_user_order_idx" ON "admin_audit_events" USING btree ("target_user_ref","occurred_at","operation_id");--> statement-breakpoint
CREATE INDEX "admin_audit_actor_order_idx" ON "admin_audit_events" USING btree ("actor_ref","occurred_at","operation_id");

--> statement-breakpoint
-- Application audit events are append-only. A database owner can still
-- deliberately alter schema/disable triggers; this is not tamper-proof storage.
CREATE FUNCTION "public"."reject_admin_audit_mutation"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'ADMIN_AUDIT_APPEND_ONLY' USING ERRCODE = '23000';
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "admin_audit_append_only"
BEFORE UPDATE OR DELETE OR TRUNCATE ON "public"."admin_audit_events"
FOR EACH STATEMENT EXECUTE FUNCTION "public"."reject_admin_audit_mutation"();
