CREATE SCHEMA "oc_inventory";
--> statement-breakpoint
CREATE TABLE "oc_inventory"."adjustment_reason" (
	"organization_id" text NOT NULL,
	"code" text NOT NULL,
	"name" text NOT NULL,
	"direction" text NOT NULL,
	"account" jsonb,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "adjustment_reason_pk" PRIMARY KEY("organization_id","code")
);
--> statement-breakpoint
CREATE TABLE "oc_inventory"."backdated_cost_adjustment" (
	"id" uuid PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"revaluation_id" uuid NOT NULL,
	"movement_id" uuid NOT NULL,
	"line_no" integer NOT NULL,
	"value_change" bigint NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "oc_inventory"."fifo_cost_layer" (
	"id" uuid PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"location_id" uuid NOT NULL,
	"item_id" uuid NOT NULL,
	"effective_date" date NOT NULL,
	"sequence_no" bigint GENERATED ALWAYS AS IDENTITY (sequence name "oc_inventory"."fifo_cost_layer_sequence_no_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"movement_id" uuid NOT NULL,
	"line_no" integer NOT NULL,
	"unit_cost" numeric(38, 12) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "oc_inventory"."item_valuation_method" (
	"id" uuid PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"item_id" uuid NOT NULL,
	"method" text NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "oc_inventory"."location" (
	"id" uuid PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"code" text NOT NULL,
	"name" text NOT NULL,
	"parent_id" uuid,
	"is_group" boolean DEFAULT false NOT NULL,
	"kind" text,
	"dimensions" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"address" text,
	"custom_fields" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "oc_inventory"."movement" (
	"id" uuid PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"kind" text NOT NULL,
	"direction" text NOT NULL,
	"number" text,
	"status" text DEFAULT 'draft' NOT NULL,
	"hold_reason" text,
	"location_id" uuid NOT NULL,
	"posting_date" date NOT NULL,
	"purpose" text,
	"reason_code" text,
	"offset_account" jsonb,
	"returned_movement_id" uuid,
	"reversal_of_id" uuid,
	"dimensions" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"source_type" text,
	"source_id" text,
	"description" text,
	"posted_entry_id" text,
	"is_backdated" boolean DEFAULT false NOT NULL,
	"created_by" jsonb NOT NULL,
	"submitted_at" timestamp with time zone,
	"posted_at" timestamp with time zone,
	"custom_fields" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "oc_inventory"."movement_line" (
	"movement_id" uuid NOT NULL,
	"line_no" integer NOT NULL,
	"organization_id" text NOT NULL,
	"item_id" uuid NOT NULL,
	"quantity" numeric(20, 6) NOT NULL,
	"unit_id" uuid NOT NULL,
	"quantity_in_stock_unit" numeric(20, 6) NOT NULL,
	"unit_cost" numeric(38, 12),
	"manual_value" bigint,
	"value" bigint,
	"reservation_id" uuid,
	"dimensions" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"custom_fields" jsonb DEFAULT '{}'::jsonb NOT NULL,
	CONSTRAINT "movement_line_pk" PRIMARY KEY("movement_id","line_no")
);
--> statement-breakpoint
CREATE TABLE "oc_inventory"."opening_stock_import" (
	"organization_id" text NOT NULL,
	"import_reference" text NOT NULL,
	"content_hash" text NOT NULL,
	"posting_date" date NOT NULL,
	"movement_ids" jsonb NOT NULL,
	"posted_entry_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "opening_stock_import_pk" PRIMARY KEY("organization_id","import_reference")
);
--> statement-breakpoint
CREATE TABLE "oc_inventory"."reservation" (
	"id" uuid PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"location_id" uuid NOT NULL,
	"item_id" uuid NOT NULL,
	"quantity" numeric(20, 6) NOT NULL,
	"remaining" numeric(20, 6) NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"hold_id" uuid,
	"generation" integer DEFAULT 1 NOT NULL,
	"expires_at" timestamp with time zone,
	"source_type" text,
	"source_id" text,
	"created_by" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "oc_inventory"."stock_account_override" (
	"organization_id" text NOT NULL,
	"applies_to" text NOT NULL,
	"applies_to_id" uuid NOT NULL,
	"account_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "stock_account_override_pk" PRIMARY KEY("organization_id","applies_to","applies_to_id")
);
--> statement-breakpoint
CREATE TABLE "oc_inventory"."stock_count" (
	"id" uuid PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"number" text,
	"location_id" uuid NOT NULL,
	"posting_date" date NOT NULL,
	"reason_code" text NOT NULL,
	"status" text DEFAULT 'draft' NOT NULL,
	"hold_reason" text,
	"gain_movement_id" uuid,
	"loss_movement_id" uuid,
	"dimensions" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"description" text,
	"created_by" jsonb NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "oc_inventory"."stock_count_line" (
	"stock_count_id" uuid NOT NULL,
	"item_id" uuid NOT NULL,
	"organization_id" text NOT NULL,
	"system_quantity" numeric(20, 6) NOT NULL,
	"counted_quantity" numeric(20, 6),
	"unit_cost" numeric(38, 12),
	"quantity_difference" numeric(20, 6),
	CONSTRAINT "stock_count_line_pk" PRIMARY KEY("stock_count_id","item_id")
);
--> statement-breakpoint
CREATE TABLE "oc_inventory"."transfer" (
	"id" uuid PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"number" text,
	"from_location_id" uuid NOT NULL,
	"to_location_id" uuid NOT NULL,
	"status" text DEFAULT 'draft' NOT NULL,
	"posting_date" date NOT NULL,
	"dimensions" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"description" text,
	"dispatch_movement_id" uuid,
	"close_reason_code" text,
	"close_posted_entry_id" text,
	"created_by" jsonb NOT NULL,
	"custom_fields" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "oc_inventory"."transfer_line" (
	"transfer_id" uuid NOT NULL,
	"line_no" integer NOT NULL,
	"organization_id" text NOT NULL,
	"item_id" uuid NOT NULL,
	"quantity" numeric(20, 6) NOT NULL,
	"unit_id" uuid NOT NULL,
	"quantity_in_stock_unit" numeric(20, 6) NOT NULL,
	"reservation_id" uuid,
	"dispatched_value" bigint,
	"from_account" jsonb,
	"uses_transit" boolean,
	"received_quantity" numeric(20, 6) DEFAULT '0' NOT NULL,
	"received_value" bigint DEFAULT 0 NOT NULL,
	"written_off_value" bigint DEFAULT 0 NOT NULL,
	"dimensions" jsonb DEFAULT '{}'::jsonb NOT NULL,
	CONSTRAINT "transfer_line_pk" PRIMARY KEY("transfer_id","line_no")
);
--> statement-breakpoint
ALTER TABLE "oc_inventory"."backdated_cost_adjustment" ADD CONSTRAINT "backdated_cost_adjustment_revaluation_id_movement_id_fk" FOREIGN KEY ("revaluation_id") REFERENCES "oc_inventory"."movement"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "oc_inventory"."backdated_cost_adjustment" ADD CONSTRAINT "backdated_cost_adjustment_movement_id_movement_id_fk" FOREIGN KEY ("movement_id") REFERENCES "oc_inventory"."movement"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "oc_inventory"."fifo_cost_layer" ADD CONSTRAINT "fifo_cost_layer_location_id_location_id_fk" FOREIGN KEY ("location_id") REFERENCES "oc_inventory"."location"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "oc_inventory"."fifo_cost_layer" ADD CONSTRAINT "fifo_cost_layer_item_id_item_id_fk" FOREIGN KEY ("item_id") REFERENCES "oc_item"."item"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "oc_inventory"."fifo_cost_layer" ADD CONSTRAINT "fifo_cost_layer_movement_id_movement_id_fk" FOREIGN KEY ("movement_id") REFERENCES "oc_inventory"."movement"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "oc_inventory"."item_valuation_method" ADD CONSTRAINT "item_valuation_method_item_id_item_id_fk" FOREIGN KEY ("item_id") REFERENCES "oc_item"."item"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "oc_inventory"."location" ADD CONSTRAINT "location_parent_id_location_id_fk" FOREIGN KEY ("parent_id") REFERENCES "oc_inventory"."location"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "oc_inventory"."movement" ADD CONSTRAINT "movement_location_id_location_id_fk" FOREIGN KEY ("location_id") REFERENCES "oc_inventory"."location"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "oc_inventory"."movement" ADD CONSTRAINT "movement_returned_movement_id_movement_id_fk" FOREIGN KEY ("returned_movement_id") REFERENCES "oc_inventory"."movement"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "oc_inventory"."movement" ADD CONSTRAINT "movement_reversal_of_id_movement_id_fk" FOREIGN KEY ("reversal_of_id") REFERENCES "oc_inventory"."movement"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "oc_inventory"."movement_line" ADD CONSTRAINT "movement_line_movement_id_movement_id_fk" FOREIGN KEY ("movement_id") REFERENCES "oc_inventory"."movement"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "oc_inventory"."movement_line" ADD CONSTRAINT "movement_line_item_id_item_id_fk" FOREIGN KEY ("item_id") REFERENCES "oc_item"."item"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "oc_inventory"."movement_line" ADD CONSTRAINT "movement_line_unit_id_unit_of_measure_id_fk" FOREIGN KEY ("unit_id") REFERENCES "oc_item"."unit_of_measure"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "oc_inventory"."reservation" ADD CONSTRAINT "reservation_location_id_location_id_fk" FOREIGN KEY ("location_id") REFERENCES "oc_inventory"."location"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "oc_inventory"."reservation" ADD CONSTRAINT "reservation_item_id_item_id_fk" FOREIGN KEY ("item_id") REFERENCES "oc_item"."item"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "oc_inventory"."stock_account_override" ADD CONSTRAINT "stock_account_override_account_id_account_id_fk" FOREIGN KEY ("account_id") REFERENCES "oc_accounting"."account"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "oc_inventory"."stock_count" ADD CONSTRAINT "stock_count_location_id_location_id_fk" FOREIGN KEY ("location_id") REFERENCES "oc_inventory"."location"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "oc_inventory"."stock_count" ADD CONSTRAINT "stock_count_gain_movement_id_movement_id_fk" FOREIGN KEY ("gain_movement_id") REFERENCES "oc_inventory"."movement"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "oc_inventory"."stock_count" ADD CONSTRAINT "stock_count_loss_movement_id_movement_id_fk" FOREIGN KEY ("loss_movement_id") REFERENCES "oc_inventory"."movement"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "oc_inventory"."stock_count_line" ADD CONSTRAINT "stock_count_line_stock_count_id_stock_count_id_fk" FOREIGN KEY ("stock_count_id") REFERENCES "oc_inventory"."stock_count"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "oc_inventory"."stock_count_line" ADD CONSTRAINT "stock_count_line_item_id_item_id_fk" FOREIGN KEY ("item_id") REFERENCES "oc_item"."item"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "oc_inventory"."transfer" ADD CONSTRAINT "transfer_from_location_id_location_id_fk" FOREIGN KEY ("from_location_id") REFERENCES "oc_inventory"."location"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "oc_inventory"."transfer" ADD CONSTRAINT "transfer_to_location_id_location_id_fk" FOREIGN KEY ("to_location_id") REFERENCES "oc_inventory"."location"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "oc_inventory"."transfer" ADD CONSTRAINT "transfer_dispatch_movement_id_movement_id_fk" FOREIGN KEY ("dispatch_movement_id") REFERENCES "oc_inventory"."movement"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "oc_inventory"."transfer_line" ADD CONSTRAINT "transfer_line_transfer_id_transfer_id_fk" FOREIGN KEY ("transfer_id") REFERENCES "oc_inventory"."transfer"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "oc_inventory"."transfer_line" ADD CONSTRAINT "transfer_line_item_id_item_id_fk" FOREIGN KEY ("item_id") REFERENCES "oc_item"."item"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "oc_inventory"."transfer_line" ADD CONSTRAINT "transfer_line_unit_id_unit_of_measure_id_fk" FOREIGN KEY ("unit_id") REFERENCES "oc_item"."unit_of_measure"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "backdated_cost_adjustment_line_idx" ON "oc_inventory"."backdated_cost_adjustment" USING btree ("movement_id","line_no");--> statement-breakpoint
CREATE INDEX "fifo_cost_layer_order_idx" ON "oc_inventory"."fifo_cost_layer" USING btree ("organization_id","location_id","item_id","effective_date","sequence_no");--> statement-breakpoint
CREATE UNIQUE INDEX "fifo_cost_layer_source_idx" ON "oc_inventory"."fifo_cost_layer" USING btree ("movement_id","line_no");--> statement-breakpoint
CREATE INDEX "item_valuation_method_item_idx" ON "oc_inventory"."item_valuation_method" USING btree ("organization_id","item_id","recorded_at");--> statement-breakpoint
CREATE UNIQUE INDEX "location_code_idx" ON "oc_inventory"."location" USING btree ("organization_id","code");--> statement-breakpoint
CREATE INDEX "location_parent_idx" ON "oc_inventory"."location" USING btree ("organization_id","parent_id");--> statement-breakpoint
CREATE UNIQUE INDEX "movement_number_idx" ON "oc_inventory"."movement" USING btree ("organization_id","kind","number") WHERE number IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "movement_reversal_of_idx" ON "oc_inventory"."movement" USING btree ("reversal_of_id") WHERE reversal_of_id IS NOT NULL;--> statement-breakpoint
CREATE INDEX "movement_location_idx" ON "oc_inventory"."movement" USING btree ("organization_id","location_id","posting_date");--> statement-breakpoint
CREATE INDEX "movement_source_idx" ON "oc_inventory"."movement" USING btree ("organization_id","source_type","source_id");--> statement-breakpoint
CREATE INDEX "movement_line_item_idx" ON "oc_inventory"."movement_line" USING btree ("organization_id","item_id");--> statement-breakpoint
CREATE INDEX "reservation_item_idx" ON "oc_inventory"."reservation" USING btree ("organization_id","location_id","item_id");--> statement-breakpoint
CREATE INDEX "reservation_source_idx" ON "oc_inventory"."reservation" USING btree ("organization_id","source_type","source_id");--> statement-breakpoint
CREATE UNIQUE INDEX "stock_count_number_idx" ON "oc_inventory"."stock_count" USING btree ("organization_id","number") WHERE number IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "transfer_number_idx" ON "oc_inventory"."transfer" USING btree ("organization_id","number") WHERE number IS NOT NULL;