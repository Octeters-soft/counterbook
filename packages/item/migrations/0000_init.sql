CREATE SCHEMA "cb_item";
--> statement-breakpoint
CREATE TABLE "cb_item"."category" (
	"id" uuid PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"parent_id" uuid,
	"code" text,
	"name" text NOT NULL,
	"valuation_method" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "cb_item"."item" (
	"id" uuid PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"category_id" uuid,
	"type" text NOT NULL,
	"code" text NOT NULL,
	"name" text NOT NULL,
	"description" text,
	"status" text DEFAULT 'active' NOT NULL,
	"valuation_method" text,
	"purchase_unit_id" uuid,
	"stock_unit_id" uuid,
	"issue_unit_id" uuid,
	"custom_fields" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "cb_item"."item_price" (
	"id" uuid PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"item_id" uuid NOT NULL,
	"supplier_party_id" text,
	"unit_id" uuid NOT NULL,
	"currency" text NOT NULL,
	"amount" text NOT NULL,
	"effective_date" date NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "cb_item"."item_unit_conversion" (
	"id" uuid PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"item_id" uuid NOT NULL,
	"from_unit_id" uuid NOT NULL,
	"to_unit_id" uuid NOT NULL,
	"factor" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "cb_item"."settings" (
	"organization_id" text PRIMARY KEY NOT NULL,
	"default_valuation_method" text DEFAULT 'movingAverage' NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "cb_item"."unit_conversion" (
	"id" uuid PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"from_unit_id" uuid NOT NULL,
	"to_unit_id" uuid NOT NULL,
	"factor" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "cb_item"."unit_of_measure" (
	"id" uuid PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"code" text NOT NULL,
	"name" text NOT NULL,
	"active" text DEFAULT 'active' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "cb_item"."category" ADD CONSTRAINT "category_parent_id_category_id_fk" FOREIGN KEY ("parent_id") REFERENCES "cb_item"."category"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cb_item"."item" ADD CONSTRAINT "item_category_id_category_id_fk" FOREIGN KEY ("category_id") REFERENCES "cb_item"."category"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cb_item"."item" ADD CONSTRAINT "item_purchase_unit_id_unit_of_measure_id_fk" FOREIGN KEY ("purchase_unit_id") REFERENCES "cb_item"."unit_of_measure"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cb_item"."item" ADD CONSTRAINT "item_stock_unit_id_unit_of_measure_id_fk" FOREIGN KEY ("stock_unit_id") REFERENCES "cb_item"."unit_of_measure"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cb_item"."item" ADD CONSTRAINT "item_issue_unit_id_unit_of_measure_id_fk" FOREIGN KEY ("issue_unit_id") REFERENCES "cb_item"."unit_of_measure"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cb_item"."item_price" ADD CONSTRAINT "item_price_item_id_item_id_fk" FOREIGN KEY ("item_id") REFERENCES "cb_item"."item"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cb_item"."item_price" ADD CONSTRAINT "item_price_unit_id_unit_of_measure_id_fk" FOREIGN KEY ("unit_id") REFERENCES "cb_item"."unit_of_measure"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cb_item"."item_unit_conversion" ADD CONSTRAINT "item_unit_conversion_item_id_item_id_fk" FOREIGN KEY ("item_id") REFERENCES "cb_item"."item"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cb_item"."item_unit_conversion" ADD CONSTRAINT "item_unit_conversion_from_unit_id_unit_of_measure_id_fk" FOREIGN KEY ("from_unit_id") REFERENCES "cb_item"."unit_of_measure"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cb_item"."item_unit_conversion" ADD CONSTRAINT "item_unit_conversion_to_unit_id_unit_of_measure_id_fk" FOREIGN KEY ("to_unit_id") REFERENCES "cb_item"."unit_of_measure"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cb_item"."unit_conversion" ADD CONSTRAINT "unit_conversion_from_unit_id_unit_of_measure_id_fk" FOREIGN KEY ("from_unit_id") REFERENCES "cb_item"."unit_of_measure"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cb_item"."unit_conversion" ADD CONSTRAINT "unit_conversion_to_unit_id_unit_of_measure_id_fk" FOREIGN KEY ("to_unit_id") REFERENCES "cb_item"."unit_of_measure"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "category_code_idx" ON "cb_item"."category" USING btree ("organization_id","code") WHERE code IS NOT NULL;--> statement-breakpoint
CREATE INDEX "category_parent_idx" ON "cb_item"."category" USING btree ("parent_id");--> statement-breakpoint
CREATE UNIQUE INDEX "item_code_idx" ON "cb_item"."item" USING btree ("organization_id","code");--> statement-breakpoint
CREATE INDEX "item_category_idx" ON "cb_item"."item" USING btree ("category_id");--> statement-breakpoint
CREATE INDEX "item_type_idx" ON "cb_item"."item" USING btree ("organization_id","type");--> statement-breakpoint
CREATE INDEX "item_price_lookup_idx" ON "cb_item"."item_price" USING btree ("item_id","supplier_party_id","effective_date");--> statement-breakpoint
CREATE UNIQUE INDEX "item_unit_conversion_pair_idx" ON "cb_item"."item_unit_conversion" USING btree ("item_id","from_unit_id","to_unit_id");--> statement-breakpoint
CREATE UNIQUE INDEX "unit_conversion_pair_idx" ON "cb_item"."unit_conversion" USING btree ("organization_id","from_unit_id","to_unit_id");--> statement-breakpoint
CREATE UNIQUE INDEX "unit_of_measure_code_idx" ON "cb_item"."unit_of_measure" USING btree ("organization_id","code");