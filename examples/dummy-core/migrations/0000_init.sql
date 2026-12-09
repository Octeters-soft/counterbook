CREATE SCHEMA "cb_dummy";
--> statement-breakpoint
CREATE TABLE "cb_dummy"."contact" (
	"id" uuid PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"name" text NOT NULL,
	"email" text,
	"custom_fields" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "contact_organization_idx" ON "cb_dummy"."contact" USING btree ("organization_id");