-- Draft edits use an optimistic lock (row_version), RFQs keep a cancel reason, and the line
-- tables that hold dimensions get GIN indexes for the dimension filter of the list reads.
ALTER TABLE "cb_procurement"."purchase_requisition" ADD COLUMN "row_version" integer DEFAULT 1 NOT NULL;
--> statement-breakpoint
ALTER TABLE "cb_procurement"."request_for_quotation" ADD COLUMN "row_version" integer DEFAULT 1 NOT NULL;
--> statement-breakpoint
ALTER TABLE "cb_procurement"."request_for_quotation" ADD COLUMN "cancel_reason" text;
--> statement-breakpoint
ALTER TABLE "cb_procurement"."supplier_quotation" ADD COLUMN "row_version" integer DEFAULT 1 NOT NULL;
--> statement-breakpoint
ALTER TABLE "cb_procurement"."purchase_order" ADD COLUMN "row_version" integer DEFAULT 1 NOT NULL;
--> statement-breakpoint
ALTER TABLE "cb_procurement"."goods_receipt" ADD COLUMN "row_version" integer DEFAULT 1 NOT NULL;
--> statement-breakpoint
CREATE INDEX "purchase_requisition_line_dimensions_idx" ON "cb_procurement"."purchase_requisition_line" USING gin ("dimensions");
--> statement-breakpoint
CREATE INDEX "request_for_quotation_line_dimensions_idx" ON "cb_procurement"."request_for_quotation_line" USING gin ("dimensions");
--> statement-breakpoint
CREATE INDEX "purchase_order_line_dimensions_idx" ON "cb_procurement"."purchase_order_line" USING gin ("dimensions");
--> statement-breakpoint
CREATE INDEX "goods_receipt_line_dimensions_idx" ON "cb_procurement"."goods_receipt_line" USING gin ("dimensions");
