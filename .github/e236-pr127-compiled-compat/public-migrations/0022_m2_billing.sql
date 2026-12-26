CREATE TYPE "public"."billing_invoice_status" AS ENUM('PENDING', 'CONFIRMED');--> statement-breakpoint
CREATE TYPE "public"."billing_mode" AS ENUM('TEST', 'LIVE');--> statement-breakpoint
CREATE TABLE "billing_entitlements" (
	"user_id" text NOT NULL,
	"mode" "billing_mode" NOT NULL,
	"paid_through" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "billing_entitlements_user_id_mode_pk" PRIMARY KEY("user_id","mode")
);
--> statement-breakpoint
CREATE TABLE "billing_invoices" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"inv_id" bigint GENERATED ALWAYS AS IDENTITY (sequence name "billing_invoices_inv_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"user_id" text NOT NULL,
	"mode" "billing_mode" NOT NULL,
	"operation_id" uuid NOT NULL,
	"request_hash" text NOT NULL,
	"amount_kopeks" integer NOT NULL,
	"currency" text NOT NULL,
	"tariff_version" integer NOT NULL,
	"status" "billing_invoice_status" DEFAULT 'PENDING' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "billing_invoice_inv_id_uq" UNIQUE("inv_id"),
	CONSTRAINT "billing_invoice_operation_uq" UNIQUE("user_id","mode","operation_id"),
	CONSTRAINT "billing_invoice_binding_uq" UNIQUE("id","user_id","mode"),
	CONSTRAINT "billing_invoice_positive_id" CHECK ("billing_invoices"."inv_id" > 0),
	CONSTRAINT "billing_invoice_tariff" CHECK ("billing_invoices"."amount_kopeks" = 100000 AND "billing_invoices"."currency" = 'RUB' AND "billing_invoices"."tariff_version" = 1)
);
--> statement-breakpoint
CREATE TABLE "billing_payments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"invoice_id" uuid NOT NULL,
	"user_id" text NOT NULL,
	"mode" "billing_mode" NOT NULL,
	"confirmed_at" timestamp with time zone NOT NULL,
	CONSTRAINT "billing_payments_invoice_id_unique" UNIQUE("invoice_id"),
	CONSTRAINT "billing_payment_binding_uq" UNIQUE("id","user_id","mode")
);
--> statement-breakpoint
CREATE TABLE "billing_periods" (
	"payment_id" uuid PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"mode" "billing_mode" NOT NULL,
	"starts_at" timestamp with time zone NOT NULL,
	"ends_at" timestamp with time zone NOT NULL,
	CONSTRAINT "billing_period_order" CHECK ("billing_periods"."ends_at" > "billing_periods"."starts_at")
);
--> statement-breakpoint
ALTER TABLE "billing_entitlements" ADD CONSTRAINT "billing_entitlements_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "billing_invoices" ADD CONSTRAINT "billing_invoices_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "billing_payments" ADD CONSTRAINT "billing_payment_invoice_fk" FOREIGN KEY ("invoice_id","user_id","mode") REFERENCES "public"."billing_invoices"("id","user_id","mode") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "billing_periods" ADD CONSTRAINT "billing_period_payment_fk" FOREIGN KEY ("payment_id","user_id","mode") REFERENCES "public"."billing_payments"("id","user_id","mode") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "billing_period_user_mode_start_idx" ON "billing_periods" USING btree ("user_id","mode","starts_at");