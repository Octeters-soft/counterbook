CREATE SCHEMA "events_agency";
--> statement-breakpoint
CREATE TABLE "events_agency"."booking" (
	"id" uuid PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"contact_id" uuid NOT NULL,
	"title" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "events_agency"."client_profile" (
	"contact_id" uuid PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "events_agency"."booking" ADD CONSTRAINT "booking_contact_id_contact_id_fk" FOREIGN KEY ("contact_id") REFERENCES "cb_dummy"."contact"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "events_agency"."client_profile" ADD CONSTRAINT "client_profile_contact_id_contact_id_fk" FOREIGN KEY ("contact_id") REFERENCES "cb_dummy"."contact"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "booking_organization_idx" ON "events_agency"."booking" USING btree ("organization_id");