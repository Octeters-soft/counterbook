CREATE SCHEMA "cb_party";
--> statement-breakpoint
CREATE TYPE "cb_party"."party_kind" AS ENUM('person', 'organization');--> statement-breakpoint
CREATE TYPE "cb_party"."party_status" AS ENUM('active', 'inactive', 'blocked');--> statement-breakpoint
CREATE TABLE "cb_party"."address" (
	"id" uuid PRIMARY KEY NOT NULL,
	"party_id" uuid NOT NULL,
	"organization_id" text NOT NULL,
	"purpose" text NOT NULL,
	"lines" jsonb,
	"lines_encrypted_id" uuid,
	"city" text,
	"region" text,
	"postal_code" text,
	"country" text NOT NULL,
	"is_default" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "cb_party"."contact" (
	"id" uuid PRIMARY KEY NOT NULL,
	"party_id" uuid NOT NULL,
	"organization_id" text NOT NULL,
	"name_encrypted_id" uuid NOT NULL,
	"email_encrypted_id" uuid,
	"phone_encrypted_id" uuid,
	"title" text,
	"purposes" text[] DEFAULT '{}'::text[] NOT NULL,
	"is_primary" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "cb_party"."party" (
	"id" uuid PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"kind" "cb_party"."party_kind" NOT NULL,
	"code" text,
	"display_name" text NOT NULL,
	"legal_name_encrypted_id" uuid,
	"legal_name" text,
	"status" "cb_party"."party_status" DEFAULT 'active' NOT NULL,
	"notes" text,
	"custom_fields" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"custom_fields_private" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"erased_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "cb_party"."party_role" (
	"party_id" uuid NOT NULL,
	"role" text NOT NULL,
	"organization_id" text NOT NULL,
	"terms" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "party_role_pk" PRIMARY KEY("party_id","role")
);
--> statement-breakpoint
CREATE TABLE "cb_party"."payout_method" (
	"id" uuid PRIMARY KEY NOT NULL,
	"party_id" uuid NOT NULL,
	"organization_id" text NOT NULL,
	"type" text NOT NULL,
	"details_encrypted_id" uuid NOT NULL,
	"label" text NOT NULL,
	"is_default" boolean DEFAULT false NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "cb_party"."tax_identifier" (
	"id" uuid PRIMARY KEY NOT NULL,
	"party_id" uuid NOT NULL,
	"organization_id" text NOT NULL,
	"type" text NOT NULL,
	"country" text,
	"value" text,
	"value_encrypted_id" uuid,
	"normalized_value" text,
	"is_unique" boolean NOT NULL,
	"verified_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "cb_party"."address" ADD CONSTRAINT "address_party_id_party_id_fk" FOREIGN KEY ("party_id") REFERENCES "cb_party"."party"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cb_party"."contact" ADD CONSTRAINT "contact_party_id_party_id_fk" FOREIGN KEY ("party_id") REFERENCES "cb_party"."party"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cb_party"."party_role" ADD CONSTRAINT "party_role_party_id_party_id_fk" FOREIGN KEY ("party_id") REFERENCES "cb_party"."party"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cb_party"."payout_method" ADD CONSTRAINT "payout_method_party_id_party_id_fk" FOREIGN KEY ("party_id") REFERENCES "cb_party"."party"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cb_party"."tax_identifier" ADD CONSTRAINT "tax_identifier_party_id_party_id_fk" FOREIGN KEY ("party_id") REFERENCES "cb_party"."party"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "party_code_idx" ON "cb_party"."party" USING btree ("organization_id","code") WHERE code IS NOT NULL;--> statement-breakpoint
CREATE INDEX "party_name_idx" ON "cb_party"."party" USING btree ("organization_id","display_name");--> statement-breakpoint
CREATE INDEX "party_role_org_idx" ON "cb_party"."party_role" USING btree ("organization_id","role");--> statement-breakpoint
CREATE UNIQUE INDEX "tax_identifier_unique_idx" ON "cb_party"."tax_identifier" USING btree ("organization_id","type","normalized_value") WHERE is_unique AND normalized_value IS NOT NULL;--> statement-breakpoint
CREATE INDEX "tax_identifier_party_idx" ON "cb_party"."tax_identifier" USING btree ("party_id");