ALTER TABLE "events_agency"."booking" ADD COLUMN "party_id" uuid NOT NULL;--> statement-breakpoint
ALTER TABLE "events_agency"."booking" ADD COLUMN "invoice_id" uuid;--> statement-breakpoint
ALTER TABLE "events_agency"."booking" ADD CONSTRAINT "booking_party_id_party_id_fk" FOREIGN KEY ("party_id") REFERENCES "cb_party"."party"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "events_agency"."booking" ADD CONSTRAINT "booking_invoice_id_invoice_id_fk" FOREIGN KEY ("invoice_id") REFERENCES "cb_accounting"."invoice"("id") ON DELETE no action ON UPDATE no action;