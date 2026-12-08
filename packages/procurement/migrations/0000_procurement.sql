CREATE SCHEMA "oc_procurement";
--> statement-breakpoint
CREATE TABLE "oc_procurement"."settings" (
	"organization_id" text PRIMARY KEY NOT NULL,
	"receipt_tolerance_pct" integer DEFAULT 0 NOT NULL,
	"price_tolerance_pct" integer DEFAULT 0 NOT NULL,
	"price_tolerance_amount" bigint DEFAULT 0 NOT NULL,
	"issued_variance" text DEFAULT 'priceVariance' NOT NULL,
	"bill_before_receipt" text DEFAULT 'never' NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "oc_procurement"."purchase_requisition" (
	"id" uuid PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"number" text,
	"status" text DEFAULT 'draft' NOT NULL,
	"document_date" date NOT NULL,
	"needed_by" date,
	"hold_reason" text,
	"content_hash" text NOT NULL,
	"created_by" jsonb NOT NULL,
	"custom_fields" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "oc_procurement"."purchase_requisition_line" (
	"id" uuid PRIMARY KEY NOT NULL,
	"purchase_requisition_id" uuid NOT NULL,
	"organization_id" text NOT NULL,
	"line_no" integer NOT NULL,
	"item_id" uuid,
	"description" text,
	"account_id" uuid,
	"quantity" text NOT NULL,
	"unit_id" uuid,
	"estimated_price" bigint NOT NULL,
	"location_id" uuid,
	"dimensions" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"tax_category" text,
	"custom_fields" jsonb DEFAULT '{}'::jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE "oc_procurement"."request_for_quotation" (
	"id" uuid PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"number" text,
	"status" text DEFAULT 'draft' NOT NULL,
	"document_date" date NOT NULL,
	"content_hash" text NOT NULL,
	"custom_fields" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "oc_procurement"."request_for_quotation_line" (
	"id" uuid PRIMARY KEY NOT NULL,
	"request_for_quotation_id" uuid NOT NULL,
	"organization_id" text NOT NULL,
	"line_no" integer NOT NULL,
	"purchase_requisition_line_id" uuid,
	"item_id" uuid,
	"description" text,
	"account_id" uuid,
	"quantity" text NOT NULL,
	"unit_id" uuid,
	"location_id" uuid,
	"dimensions" jsonb DEFAULT '{}'::jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE "oc_procurement"."request_for_quotation_supplier" (
	"request_for_quotation_id" uuid NOT NULL,
	"party_id" uuid NOT NULL,
	"organization_id" text NOT NULL,
	CONSTRAINT "request_for_quotation_supplier_pk" PRIMARY KEY("request_for_quotation_id","party_id")
);
--> statement-breakpoint
CREATE TABLE "oc_procurement"."supplier_quotation" (
	"id" uuid PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"request_for_quotation_id" uuid NOT NULL,
	"party_id" uuid NOT NULL,
	"number" text,
	"status" text DEFAULT 'draft' NOT NULL,
	"valid_until" date NOT NULL,
	"lead_time_days" integer,
	"content_hash" text NOT NULL,
	"custom_fields" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "oc_procurement"."supplier_quotation_line" (
	"id" uuid PRIMARY KEY NOT NULL,
	"supplier_quotation_id" uuid NOT NULL,
	"organization_id" text NOT NULL,
	"request_for_quotation_line_id" uuid NOT NULL,
	"quantity" text NOT NULL,
	"unit_price" bigint NOT NULL,
	"tax_category" text,
	"lead_time_days" integer
);
--> statement-breakpoint
CREATE TABLE "oc_procurement"."quotation_comparison" (
	"id" uuid PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"request_for_quotation_id" uuid NOT NULL,
	"number" text,
	"status" text DEFAULT 'draft' NOT NULL,
	"hold_reason" text,
	"content_hash" text NOT NULL,
	"custom_fields" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "oc_procurement"."quotation_comparison_line" (
	"id" uuid PRIMARY KEY NOT NULL,
	"quotation_comparison_id" uuid NOT NULL,
	"organization_id" text NOT NULL,
	"request_for_quotation_line_id" uuid NOT NULL,
	"supplier_quotation_line_id" uuid NOT NULL,
	"quantity" text NOT NULL,
	"justification" text
);
--> statement-breakpoint
CREATE TABLE "oc_procurement"."purchase_order" (
	"id" uuid PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"number" text,
	"party_id" uuid NOT NULL,
	"status" text DEFAULT 'draft' NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"document_date" date NOT NULL,
	"hold_reason" text,
	"quotation_comparison_id" uuid,
	"content_hash" text NOT NULL,
	"created_by" jsonb NOT NULL,
	"custom_fields" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "oc_procurement"."purchase_order_line" (
	"id" uuid PRIMARY KEY NOT NULL,
	"order_id" uuid NOT NULL,
	"organization_id" text NOT NULL,
	"line_no" integer NOT NULL,
	"purchase_requisition_line_id" uuid,
	"item_id" uuid,
	"description" text,
	"account_id" uuid,
	"quantity" text NOT NULL,
	"unit_id" uuid,
	"unit_price" bigint NOT NULL,
	"location_id" uuid,
	"dimensions" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"tax_category" text,
	"custom_fields" jsonb DEFAULT '{}'::jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE "oc_procurement"."goods_receipt" (
	"id" uuid PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"order_id" uuid,
	"party_id" uuid NOT NULL,
	"location_id" uuid,
	"number" text,
	"status" text DEFAULT 'draft' NOT NULL,
	"posting_date" date NOT NULL,
	"movement_id" uuid,
	"posted_entry_id" uuid,
	"content_hash" text NOT NULL,
	"custom_fields" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "oc_procurement"."goods_receipt_line" (
	"id" uuid PRIMARY KEY NOT NULL,
	"receipt_id" uuid NOT NULL,
	"organization_id" text NOT NULL,
	"line_no" integer NOT NULL,
	"order_line_id" uuid,
	"item_id" uuid,
	"description" text,
	"account_id" uuid,
	"quantity_accepted" text NOT NULL,
	"quantity_rejected" text DEFAULT '0' NOT NULL,
	"unit_id" uuid,
	"unit_price" bigint NOT NULL,
	"dimensions" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"tax_category" text
);
--> statement-breakpoint
CREATE TABLE "oc_procurement"."bill_match" (
	"id" uuid PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"bill_id" uuid NOT NULL,
	"party_id" uuid NOT NULL,
	"document_date" date NOT NULL,
	"content_hash" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "oc_procurement"."bill_match_line" (
	"id" uuid PRIMARY KEY NOT NULL,
	"bill_match_id" uuid NOT NULL,
	"organization_id" text NOT NULL,
	"line_no" integer NOT NULL,
	"receipt_line_id" uuid,
	"order_line_id" uuid,
	"quantity" text NOT NULL,
	"unit_price" bigint NOT NULL,
	"amount" bigint NOT NULL,
	"order_unit_price" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "oc_procurement"."supplier_return" (
	"id" uuid PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"receipt_id" uuid NOT NULL,
	"number" text,
	"status" text DEFAULT 'draft' NOT NULL,
	"posting_date" date NOT NULL,
	"movement_id" uuid,
	"debit_note_id" uuid,
	"content_hash" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "oc_procurement"."supplier_return_line" (
	"id" uuid PRIMARY KEY NOT NULL,
	"return_id" uuid NOT NULL,
	"organization_id" text NOT NULL,
	"receipt_line_id" uuid NOT NULL,
	"quantity" text NOT NULL,
	"amount" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "oc_procurement"."processed_bill" (
	"organization_id" text NOT NULL,
	"bill_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "processed_bill_pk" PRIMARY KEY("organization_id","bill_id")
);
--> statement-breakpoint
ALTER TABLE "oc_procurement"."purchase_requisition_line" ADD CONSTRAINT "purchase_requisition_line_purchase_requisition_id_purchase_requisition_id_fk" FOREIGN KEY ("purchase_requisition_id") REFERENCES "oc_procurement"."purchase_requisition"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "oc_procurement"."purchase_requisition_line" ADD CONSTRAINT "purchase_requisition_line_account_id_account_id_fk" FOREIGN KEY ("account_id") REFERENCES "oc_accounting"."account"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "oc_procurement"."request_for_quotation_line" ADD CONSTRAINT "request_for_quotation_line_request_for_quotation_id_request_for_quotation_id_fk" FOREIGN KEY ("request_for_quotation_id") REFERENCES "oc_procurement"."request_for_quotation"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "oc_procurement"."request_for_quotation_line" ADD CONSTRAINT "request_for_quotation_line_account_id_account_id_fk" FOREIGN KEY ("account_id") REFERENCES "oc_accounting"."account"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "oc_procurement"."request_for_quotation_supplier" ADD CONSTRAINT "request_for_quotation_supplier_request_for_quotation_id_request_for_quotation_id_fk" FOREIGN KEY ("request_for_quotation_id") REFERENCES "oc_procurement"."request_for_quotation"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "oc_procurement"."supplier_quotation" ADD CONSTRAINT "supplier_quotation_request_for_quotation_id_request_for_quotation_id_fk" FOREIGN KEY ("request_for_quotation_id") REFERENCES "oc_procurement"."request_for_quotation"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "oc_procurement"."supplier_quotation_line" ADD CONSTRAINT "supplier_quotation_line_supplier_quotation_id_supplier_quotation_id_fk" FOREIGN KEY ("supplier_quotation_id") REFERENCES "oc_procurement"."supplier_quotation"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "oc_procurement"."supplier_quotation_line" ADD CONSTRAINT "supplier_quotation_line_request_for_quotation_line_id_request_for_quotation_line_id_fk" FOREIGN KEY ("request_for_quotation_line_id") REFERENCES "oc_procurement"."request_for_quotation_line"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "oc_procurement"."quotation_comparison" ADD CONSTRAINT "quotation_comparison_request_for_quotation_id_request_for_quotation_id_fk" FOREIGN KEY ("request_for_quotation_id") REFERENCES "oc_procurement"."request_for_quotation"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "oc_procurement"."quotation_comparison_line" ADD CONSTRAINT "quotation_comparison_line_quotation_comparison_id_quotation_comparison_id_fk" FOREIGN KEY ("quotation_comparison_id") REFERENCES "oc_procurement"."quotation_comparison"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "oc_procurement"."quotation_comparison_line" ADD CONSTRAINT "quotation_comparison_line_request_for_quotation_line_id_request_for_quotation_line_id_fk" FOREIGN KEY ("request_for_quotation_line_id") REFERENCES "oc_procurement"."request_for_quotation_line"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "oc_procurement"."quotation_comparison_line" ADD CONSTRAINT "quotation_comparison_line_supplier_quotation_line_id_supplier_quotation_line_id_fk" FOREIGN KEY ("supplier_quotation_line_id") REFERENCES "oc_procurement"."supplier_quotation_line"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "oc_procurement"."purchase_order_line" ADD CONSTRAINT "purchase_order_line_order_id_purchase_order_id_fk" FOREIGN KEY ("order_id") REFERENCES "oc_procurement"."purchase_order"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "oc_procurement"."purchase_order_line" ADD CONSTRAINT "purchase_order_line_account_id_account_id_fk" FOREIGN KEY ("account_id") REFERENCES "oc_accounting"."account"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "oc_procurement"."goods_receipt_line" ADD CONSTRAINT "goods_receipt_line_receipt_id_goods_receipt_id_fk" FOREIGN KEY ("receipt_id") REFERENCES "oc_procurement"."goods_receipt"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "oc_procurement"."goods_receipt_line" ADD CONSTRAINT "goods_receipt_line_account_id_account_id_fk" FOREIGN KEY ("account_id") REFERENCES "oc_accounting"."account"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "oc_procurement"."bill_match_line" ADD CONSTRAINT "bill_match_line_bill_match_id_bill_match_id_fk" FOREIGN KEY ("bill_match_id") REFERENCES "oc_procurement"."bill_match"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "oc_procurement"."supplier_return" ADD CONSTRAINT "supplier_return_receipt_id_goods_receipt_id_fk" FOREIGN KEY ("receipt_id") REFERENCES "oc_procurement"."goods_receipt"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "oc_procurement"."supplier_return_line" ADD CONSTRAINT "supplier_return_line_return_id_supplier_return_id_fk" FOREIGN KEY ("return_id") REFERENCES "oc_procurement"."supplier_return"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "oc_procurement"."supplier_return_line" ADD CONSTRAINT "supplier_return_line_receipt_line_id_goods_receipt_line_id_fk" FOREIGN KEY ("receipt_line_id") REFERENCES "oc_procurement"."goods_receipt_line"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
CREATE UNIQUE INDEX "purchase_requisition_number_idx" ON "oc_procurement"."purchase_requisition" USING btree ("organization_id","number") WHERE number IS NOT NULL;
--> statement-breakpoint
CREATE INDEX "purchase_requisition_status_idx" ON "oc_procurement"."purchase_requisition" USING btree ("organization_id","status");
--> statement-breakpoint
CREATE INDEX "purchase_requisition_line_requisition_idx" ON "oc_procurement"."purchase_requisition_line" USING btree ("purchase_requisition_id");
--> statement-breakpoint
CREATE UNIQUE INDEX "request_for_quotation_number_idx" ON "oc_procurement"."request_for_quotation" USING btree ("organization_id","number") WHERE number IS NOT NULL;
--> statement-breakpoint
CREATE INDEX "request_for_quotation_line_request_idx" ON "oc_procurement"."request_for_quotation_line" USING btree ("request_for_quotation_id");
--> statement-breakpoint
CREATE INDEX "supplier_quotation_request_idx" ON "oc_procurement"."supplier_quotation" USING btree ("request_for_quotation_id");
--> statement-breakpoint
CREATE INDEX "supplier_quotation_line_quotation_idx" ON "oc_procurement"."supplier_quotation_line" USING btree ("supplier_quotation_id");
--> statement-breakpoint
CREATE INDEX "quotation_comparison_request_idx" ON "oc_procurement"."quotation_comparison" USING btree ("request_for_quotation_id");
--> statement-breakpoint
CREATE INDEX "quotation_comparison_line_comparison_idx" ON "oc_procurement"."quotation_comparison_line" USING btree ("quotation_comparison_id");
--> statement-breakpoint
CREATE UNIQUE INDEX "purchase_order_number_idx" ON "oc_procurement"."purchase_order" USING btree ("organization_id","number") WHERE number IS NOT NULL;
--> statement-breakpoint
CREATE INDEX "purchase_order_party_idx" ON "oc_procurement"."purchase_order" USING btree ("organization_id","party_id","status");
--> statement-breakpoint
CREATE INDEX "purchase_order_line_order_idx" ON "oc_procurement"."purchase_order_line" USING btree ("order_id");
--> statement-breakpoint
CREATE INDEX "goods_receipt_order_idx" ON "oc_procurement"."goods_receipt" USING btree ("order_id");
--> statement-breakpoint
CREATE INDEX "goods_receipt_line_receipt_idx" ON "oc_procurement"."goods_receipt_line" USING btree ("receipt_id");
--> statement-breakpoint
CREATE UNIQUE INDEX "bill_match_bill_idx" ON "oc_procurement"."bill_match" USING btree ("organization_id","bill_id");
--> statement-breakpoint
CREATE INDEX "bill_match_line_match_idx" ON "oc_procurement"."bill_match_line" USING btree ("bill_match_id");
--> statement-breakpoint
CREATE INDEX "bill_match_line_receipt_idx" ON "oc_procurement"."bill_match_line" USING btree ("receipt_line_id");
--> statement-breakpoint
CREATE INDEX "supplier_return_receipt_idx" ON "oc_procurement"."supplier_return" USING btree ("receipt_id");
--> statement-breakpoint
CREATE INDEX "supplier_return_line_return_idx" ON "oc_procurement"."supplier_return_line" USING btree ("return_id");
--> statement-breakpoint
CREATE OR REPLACE FUNCTION "oc_procurement"."freeze_receipt"() RETURNS trigger AS $$
BEGIN
  IF OLD.status = 'draft' THEN
    RETURN NEW;
  END IF;
  IF OLD.status = 'posted' AND NEW.status = 'reversed'
     AND NEW.order_id IS NOT DISTINCT FROM OLD.order_id
     AND NEW.location_id IS NOT DISTINCT FROM OLD.location_id
     AND NEW.posting_date IS NOT DISTINCT FROM OLD.posting_date
     AND NEW.movement_id IS NOT DISTINCT FROM OLD.movement_id
     AND NEW.posted_entry_id IS NOT DISTINCT FROM OLD.posted_entry_id
     AND NEW.number IS NOT DISTINCT FROM OLD.number THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'posted receipt is immutable';
END $$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE TRIGGER "goods_receipt_freeze" BEFORE UPDATE ON "oc_procurement"."goods_receipt" FOR EACH ROW EXECUTE FUNCTION "oc_procurement"."freeze_receipt"();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION "oc_procurement"."freeze_receipt_line"() RETURNS trigger AS $$
DECLARE st text;
BEGIN
  SELECT status INTO st FROM "oc_procurement"."goods_receipt" WHERE id = OLD.receipt_id;
  IF st IS DISTINCT FROM 'draft' THEN
    RAISE EXCEPTION 'posted receipt line is immutable';
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE TRIGGER "goods_receipt_line_freeze" BEFORE UPDATE OR DELETE ON "oc_procurement"."goods_receipt_line" FOR EACH ROW EXECUTE FUNCTION "oc_procurement"."freeze_receipt_line"();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION "oc_procurement"."freeze_supplier_quotation"() RETURNS trigger AS $$
BEGIN
  IF OLD.status = 'submitted' OR OLD.status = 'expired' THEN
    RAISE EXCEPTION 'supplier quotation is immutable once submitted';
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE TRIGGER "supplier_quotation_freeze" BEFORE UPDATE ON "oc_procurement"."supplier_quotation" FOR EACH ROW EXECUTE FUNCTION "oc_procurement"."freeze_supplier_quotation"();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION "oc_procurement"."freeze_supplier_quotation_line"() RETURNS trigger AS $$
DECLARE st text;
BEGIN
  SELECT status INTO st FROM "oc_procurement"."supplier_quotation" WHERE id = OLD.supplier_quotation_id;
  IF st IS DISTINCT FROM 'draft' THEN
    RAISE EXCEPTION 'supplier quotation line is immutable once submitted';
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE TRIGGER "supplier_quotation_line_freeze" BEFORE UPDATE OR DELETE ON "oc_procurement"."supplier_quotation_line" FOR EACH ROW EXECUTE FUNCTION "oc_procurement"."freeze_supplier_quotation_line"();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION "oc_procurement"."reject_bill_match_line_change"() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'bill match lines are insert-only';
END $$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE TRIGGER "bill_match_line_insert_only" BEFORE UPDATE OR DELETE ON "oc_procurement"."bill_match_line" FOR EACH ROW EXECUTE FUNCTION "oc_procurement"."reject_bill_match_line_change"();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION "oc_procurement"."freeze_return"() RETURNS trigger AS $$
BEGIN
  IF OLD.status <> 'draft' THEN
    RAISE EXCEPTION 'posted return is immutable';
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE TRIGGER "supplier_return_freeze" BEFORE UPDATE ON "oc_procurement"."supplier_return" FOR EACH ROW EXECUTE FUNCTION "oc_procurement"."freeze_return"();
