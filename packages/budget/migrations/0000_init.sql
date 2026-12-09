CREATE SCHEMA "cb_budget";
--> statement-breakpoint
CREATE TABLE "cb_budget"."budget" (
	"id" uuid PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"code" text NOT NULL,
	"name" text NOT NULL,
	"from_date" date NOT NULL,
	"to_date" date NOT NULL,
	"dimension_keys" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"status" text DEFAULT 'draft' NOT NULL,
	"hold_reason" text,
	"approved_version" integer DEFAULT 0 NOT NULL,
	"row_version" integer DEFAULT 1 NOT NULL,
	"policy" jsonb NOT NULL,
	"thresholds" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"number" text,
	"pending_revision_lines" jsonb,
	"pending_override" boolean DEFAULT false NOT NULL,
	"content_hash" text NOT NULL,
	"created_by" jsonb NOT NULL,
	"custom_fields" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "cb_budget"."budget_commitment" (
	"id" uuid PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"budget_id" uuid NOT NULL,
	"budget_line_id" uuid NOT NULL,
	"source_type" text NOT NULL,
	"source_id" text NOT NULL,
	"revision" integer NOT NULL,
	"amount" bigint NOT NULL,
	"hold_id" uuid NOT NULL,
	"reference" text NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "cb_budget"."budget_line" (
	"id" uuid PRIMARY KEY NOT NULL,
	"budget_id" uuid NOT NULL,
	"organization_id" text NOT NULL,
	"account_id" uuid NOT NULL,
	"dimensions" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"amount" bigint NOT NULL,
	"period_split" jsonb,
	"is_removed" boolean DEFAULT false NOT NULL,
	"custom_fields" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "cb_budget"."budget_line_monitor" (
	"organization_id" text NOT NULL,
	"budget_line_id" uuid NOT NULL,
	"percent" integer NOT NULL,
	"monitor_id" uuid NOT NULL,
	CONSTRAINT "budget_line_monitor_pk" PRIMARY KEY("budget_line_id","percent")
);
--> statement-breakpoint
CREATE TABLE "cb_budget"."budget_posting_permit" (
	"organization_id" text NOT NULL,
	"reference" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "budget_posting_permit_pk" PRIMARY KEY("organization_id","reference")
);
--> statement-breakpoint
CREATE TABLE "cb_budget"."budget_version" (
	"id" uuid PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"budget_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"lines" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "cb_budget"."budget_commitment" ADD CONSTRAINT "budget_commitment_budget_id_budget_id_fk" FOREIGN KEY ("budget_id") REFERENCES "cb_budget"."budget"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cb_budget"."budget_commitment" ADD CONSTRAINT "budget_commitment_budget_line_id_budget_line_id_fk" FOREIGN KEY ("budget_line_id") REFERENCES "cb_budget"."budget_line"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cb_budget"."budget_line" ADD CONSTRAINT "budget_line_budget_id_budget_id_fk" FOREIGN KEY ("budget_id") REFERENCES "cb_budget"."budget"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cb_budget"."budget_line" ADD CONSTRAINT "budget_line_account_id_account_id_fk" FOREIGN KEY ("account_id") REFERENCES "cb_accounting"."account"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cb_budget"."budget_line_monitor" ADD CONSTRAINT "budget_line_monitor_budget_line_id_budget_line_id_fk" FOREIGN KEY ("budget_line_id") REFERENCES "cb_budget"."budget_line"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cb_budget"."budget_version" ADD CONSTRAINT "budget_version_budget_id_budget_id_fk" FOREIGN KEY ("budget_id") REFERENCES "cb_budget"."budget"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "budget_code_idx" ON "cb_budget"."budget" USING btree ("organization_id","code");--> statement-breakpoint
CREATE UNIQUE INDEX "budget_number_idx" ON "cb_budget"."budget" USING btree ("organization_id","number") WHERE number IS NOT NULL;--> statement-breakpoint
CREATE INDEX "budget_status_idx" ON "cb_budget"."budget" USING btree ("organization_id","status");--> statement-breakpoint
CREATE UNIQUE INDEX "budget_commitment_source_idx" ON "cb_budget"."budget_commitment" USING btree ("organization_id","source_id","revision","budget_line_id");--> statement-breakpoint
CREATE UNIQUE INDEX "budget_commitment_reference_idx" ON "cb_budget"."budget_commitment" USING btree ("organization_id","reference");--> statement-breakpoint
CREATE INDEX "budget_commitment_line_idx" ON "cb_budget"."budget_commitment" USING btree ("budget_line_id","status");--> statement-breakpoint
CREATE INDEX "budget_line_budget_idx" ON "cb_budget"."budget_line" USING btree ("budget_id");--> statement-breakpoint
CREATE INDEX "budget_line_account_idx" ON "cb_budget"."budget_line" USING btree ("organization_id","account_id");--> statement-breakpoint
CREATE UNIQUE INDEX "budget_line_monitor_id_idx" ON "cb_budget"."budget_line_monitor" USING btree ("monitor_id");--> statement-breakpoint
CREATE UNIQUE INDEX "budget_version_idx" ON "cb_budget"."budget_version" USING btree ("budget_id","version");