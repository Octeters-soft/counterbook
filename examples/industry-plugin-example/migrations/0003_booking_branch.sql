ALTER TABLE "events_agency"."booking" ADD COLUMN "branch_id" uuid;--> statement-breakpoint
CREATE INDEX "booking_branch_idx" ON "events_agency"."booking" USING btree ("organization_id","branch_id");