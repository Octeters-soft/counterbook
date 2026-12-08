CREATE TABLE "events_agency"."quote" (
	"id" uuid PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"booking_id" uuid NOT NULL,
	"number" text,
	"amount" bigint NOT NULL,
	"currency" text NOT NULL,
	"document_date" date NOT NULL,
	"status" text DEFAULT 'draft' NOT NULL,
	"hold_reason" text,
	"created_by" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "events_agency"."quote" ADD CONSTRAINT "quote_booking_id_booking_id_fk" FOREIGN KEY ("booking_id") REFERENCES "events_agency"."booking"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "quote_booking_idx" ON "events_agency"."quote" USING btree ("organization_id","booking_id");