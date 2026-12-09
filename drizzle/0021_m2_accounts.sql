CREATE TYPE "public"."account_action_purpose" AS ENUM('VERIFY_EMAIL', 'RESET_PASSWORD');--> statement-breakpoint
CREATE TYPE "public"."account_mail_status" AS ENUM('PENDING', 'SENDING', 'SENT', 'FAILED', 'UNKNOWN', 'INVALIDATED');--> statement-breakpoint
CREATE TABLE "account_action_tokens" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"purpose" "account_action_purpose" NOT NULL,
	"token_hash" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"consumed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "account_action_tokens_token_hash_unique" UNIQUE("token_hash"),
	CONSTRAINT "account_action_token_binding" UNIQUE("id","user_id","purpose"),
	CONSTRAINT "account_action_token_digest" CHECK ("account_action_tokens"."token_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "account_action_token_expiry" CHECK ("account_action_tokens"."expires_at" > "account_action_tokens"."created_at")
);
--> statement-breakpoint
CREATE TABLE "account_email_verifications" (
	"user_id" text PRIMARY KEY NOT NULL,
	"verified_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "account_mail_outbox" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"token_id" uuid NOT NULL,
	"purpose" "account_action_purpose" NOT NULL,
	"recipient_hash" text NOT NULL,
	"envelope" jsonb,
	"key_version" text NOT NULL,
	"status" "account_mail_status" DEFAULT 'PENDING' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"lease_until" timestamp with time zone,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "account_mail_outbox_token_id_unique" UNIQUE("token_id"),
	CONSTRAINT "account_mail_recipient_digest" CHECK ("account_mail_outbox"."recipient_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "account_mail_key_version" CHECK ("account_mail_outbox"."key_version" ~ '^[A-Za-z0-9_-]{1,32}$'),
	CONSTRAINT "account_mail_expiry" CHECK ("account_mail_outbox"."expires_at" > "account_mail_outbox"."created_at"),
	CONSTRAINT "account_mail_dispatch_state" CHECK (
    ("account_mail_outbox"."status" = 'PENDING' AND "account_mail_outbox"."attempts" = 0 AND "account_mail_outbox"."lease_until" IS NULL AND "account_mail_outbox"."envelope" IS NOT NULL)
    OR ("account_mail_outbox"."status" = 'SENDING' AND "account_mail_outbox"."attempts" = 1 AND "account_mail_outbox"."lease_until" IS NOT NULL AND "account_mail_outbox"."envelope" IS NOT NULL)
    OR ("account_mail_outbox"."status" IN ('SENT', 'FAILED', 'UNKNOWN', 'INVALIDATED') AND "account_mail_outbox"."attempts" BETWEEN 0 AND 1
      AND "account_mail_outbox"."lease_until" IS NULL AND "account_mail_outbox"."envelope" IS NULL)
  )
);
--> statement-breakpoint
ALTER TABLE "account_action_tokens" ADD CONSTRAINT "account_action_tokens_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "account_email_verifications" ADD CONSTRAINT "account_email_verifications_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "account_mail_outbox" ADD CONSTRAINT "account_mail_token_binding_fk" FOREIGN KEY ("token_id","user_id","purpose") REFERENCES "public"."account_action_tokens"("id","user_id","purpose") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "account_action_token_user_purpose" ON "account_action_tokens" USING btree ("user_id","purpose");--> statement-breakpoint
CREATE INDEX "account_mail_dispatch_idx" ON "account_mail_outbox" USING btree ("status","created_at");