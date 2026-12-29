ALTER TYPE "public"."admin_audit_action" ADD VALUE 'SUBSCRIPTION_SETTINGS_UPDATE';--> statement-breakpoint
ALTER TYPE "public"."admin_audit_action" ADD VALUE 'PROMO_CREATE';--> statement-breakpoint
ALTER TYPE "public"."admin_audit_action" ADD VALUE 'PROMO_UPDATE';--> statement-breakpoint
ALTER TYPE "public"."admin_audit_action" ADD VALUE 'USER_GRANT_TRIAL';--> statement-breakpoint
CREATE TABLE "test_subscription_settings" (
  "id" integer PRIMARY KEY DEFAULT 1 NOT NULL,
  "trial_days" integer DEFAULT 7 NOT NULL,
  "discount_percent" integer DEFAULT 10 NOT NULL,
  "uses_per_user" integer DEFAULT 1 NOT NULL,
  "valid_days" integer DEFAULT 30 NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "test_subscription_settings_singleton" CHECK ("test_subscription_settings"."id"=1),
  CONSTRAINT "test_subscription_settings_bounds" CHECK ("test_subscription_settings"."trial_days" BETWEEN 1 AND 30 AND "test_subscription_settings"."discount_percent" BETWEEN 1 AND 90 AND "test_subscription_settings"."uses_per_user" BETWEEN 1 AND 10 AND "test_subscription_settings"."valid_days" BETWEEN 1 AND 365)
);--> statement-breakpoint
CREATE TABLE "test_promo_codes" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "code" text NOT NULL,
  "discount_percent" integer NOT NULL,
  "uses_per_user" integer NOT NULL,
  "valid_days" integer NOT NULL,
  "active" boolean DEFAULT true NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "expires_at" timestamp with time zone NOT NULL,
  CONSTRAINT "test_promo_codes_code_unique" UNIQUE("code"),
  CONSTRAINT "test_promo_code_format" CHECK ("test_promo_codes"."code" ~ '^[A-Z0-9][A-Z0-9_-]{2,31}$'),
  CONSTRAINT "test_promo_bounds" CHECK ("test_promo_codes"."discount_percent" BETWEEN 1 AND 90 AND "test_promo_codes"."uses_per_user" BETWEEN 1 AND 10 AND "test_promo_codes"."valid_days" BETWEEN 1 AND 365),
  CONSTRAINT "test_promo_expiry" CHECK (extract(epoch from ("test_promo_codes"."expires_at"-"test_promo_codes"."created_at")) = "test_promo_codes"."valid_days" * 86400)
);--> statement-breakpoint
CREATE TABLE "test_trial_grants" (
  "user_id" text PRIMARY KEY NOT NULL,
  "starts_at" timestamp with time zone NOT NULL,
  "ends_at" timestamp with time zone NOT NULL,
  "granted_days" integer NOT NULL,
  CONSTRAINT "test_trial_grant_duration" CHECK ("test_trial_grants"."granted_days" BETWEEN 1 AND 30 AND extract(epoch from ("test_trial_grants"."ends_at"-"test_trial_grants"."starts_at")) = "test_trial_grants"."granted_days" * 86400)
);--> statement-breakpoint
ALTER TABLE "test_trial_grants" ADD CONSTRAINT "test_trial_grants_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;
