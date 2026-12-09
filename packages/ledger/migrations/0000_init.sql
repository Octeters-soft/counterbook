CREATE SCHEMA "cb_ledger";
--> statement-breakpoint
CREATE TABLE "cb_ledger"."book_chain_head" (
	"organization_id" text NOT NULL,
	"book" text NOT NULL,
	"chain_position" bigint NOT NULL,
	"chain_hash" text NOT NULL,
	CONSTRAINT "book_chain_head_organization_id_book_pk" PRIMARY KEY("organization_id","book")
);
--> statement-breakpoint
CREATE TABLE "cb_ledger"."daily_balance" (
	"organization_id" text NOT NULL,
	"book" text NOT NULL,
	"account" text NOT NULL,
	"asset" text NOT NULL,
	"day" date NOT NULL,
	"posted_amount" numeric(38, 0) DEFAULT '0' NOT NULL,
	"pending_in_amount" numeric(38, 0) DEFAULT '0' NOT NULL,
	"pending_out_amount" numeric(38, 0) DEFAULT '0' NOT NULL,
	CONSTRAINT "daily_balance_pk" PRIMARY KEY("organization_id","book","account","asset","day")
);
--> statement-breakpoint
CREATE TABLE "cb_ledger"."daily_balance_by_dimension" (
	"organization_id" text NOT NULL,
	"book" text NOT NULL,
	"account" text NOT NULL,
	"asset" text NOT NULL,
	"day" date NOT NULL,
	"dimension_key" text NOT NULL,
	"dimension_value" text NOT NULL,
	"posted_amount" numeric(38, 0) DEFAULT '0' NOT NULL,
	CONSTRAINT "daily_balance_by_dimension_pk" PRIMARY KEY("organization_id","book","dimension_key","dimension_value","account","asset","day")
);
--> statement-breakpoint
CREATE TABLE "cb_ledger"."daily_balance_progress" (
	"organization_id" text PRIMARY KEY NOT NULL,
	"posting_db_transaction_id" "xid8" DEFAULT '0'::xid8 NOT NULL,
	"posting_sequence_no" bigint DEFAULT 0 NOT NULL,
	"pending_db_transaction_id" "xid8" DEFAULT '0'::xid8 NOT NULL,
	"pending_sequence_no" bigint DEFAULT 0 NOT NULL,
	"dimensions" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "cb_ledger"."hold" (
	"id" uuid PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"book" text NOT NULL,
	"reference" text NOT NULL,
	"effective_date" date NOT NULL,
	"expires_at" timestamp with time zone,
	"status" text DEFAULT 'pending' NOT NULL,
	"metadata" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"actor" jsonb NOT NULL,
	"call_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "cb_ledger"."hold_history" (
	"id" uuid PRIMARY KEY NOT NULL,
	"hold_id" uuid NOT NULL,
	"organization_id" text NOT NULL,
	"kind" text NOT NULL,
	"transaction_id" uuid,
	"actor" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "cb_ledger"."hold_line" (
	"sequence_no" bigserial PRIMARY KEY NOT NULL,
	"hold_id" uuid NOT NULL,
	"line_index" integer NOT NULL,
	"kind" text NOT NULL,
	"organization_id" text NOT NULL,
	"book" text NOT NULL,
	"account" text NOT NULL,
	"asset" text NOT NULL,
	"direction" text NOT NULL,
	"amount" bigint NOT NULL,
	"effective_date" date NOT NULL,
	"dimensions" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"metadata" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"db_transaction_id" "xid8" DEFAULT pg_current_xact_id() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "cb_ledger"."ledger_account" (
	"organization_id" text NOT NULL,
	"book" text NOT NULL,
	"account_path" text NOT NULL,
	"balance_limits" jsonb,
	"metadata" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ledger_account_organization_id_book_account_path_pk" PRIMARY KEY("organization_id","book","account_path")
);
--> statement-breakpoint
CREATE TABLE "cb_ledger"."ledger_transaction" (
	"id" uuid PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"book" text NOT NULL,
	"reference" text NOT NULL,
	"effective_date" date NOT NULL,
	"metadata" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"reversal_of_id" uuid,
	"hold_id" uuid,
	"chain_position" bigint,
	"chain_hash" text,
	"actor" jsonb NOT NULL,
	"call_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "cb_ledger"."monitor" (
	"id" uuid PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"book" text NOT NULL,
	"account_prefix" text NOT NULL,
	"asset" text NOT NULL,
	"balance_part" text NOT NULL,
	"operator" text NOT NULL,
	"threshold" numeric(38, 0) NOT NULL,
	"description" text,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "cb_ledger"."monitor_state" (
	"organization_id" text NOT NULL,
	"monitor_id" uuid NOT NULL,
	"account" text NOT NULL,
	"is_met" boolean NOT NULL,
	CONSTRAINT "monitor_state_monitor_id_account_pk" PRIMARY KEY("monitor_id","account")
);
--> statement-breakpoint
CREATE TABLE "cb_ledger"."posting" (
	"sequence_no" bigserial PRIMARY KEY NOT NULL,
	"transaction_id" uuid NOT NULL,
	"organization_id" text NOT NULL,
	"book" text NOT NULL,
	"account" text NOT NULL,
	"asset" text NOT NULL,
	"amount" bigint NOT NULL,
	"effective_date" date NOT NULL,
	"dimensions" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"metadata" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"db_transaction_id" "xid8" DEFAULT pg_current_xact_id() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "cb_ledger"."reference_registry" (
	"organization_id" text NOT NULL,
	"book" text NOT NULL,
	"reference" text NOT NULL,
	"kind" text NOT NULL,
	"target_id" uuid NOT NULL,
	"content_hash" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "reference_registry_organization_id_book_reference_pk" PRIMARY KEY("organization_id","book","reference")
);
--> statement-breakpoint
CREATE TABLE "cb_ledger"."transaction_metadata_history" (
	"id" uuid PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"transaction_id" uuid NOT NULL,
	"metadata" jsonb NOT NULL,
	"actor" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "cb_ledger"."hold_history" ADD CONSTRAINT "hold_history_hold_id_hold_id_fk" FOREIGN KEY ("hold_id") REFERENCES "cb_ledger"."hold"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cb_ledger"."hold_line" ADD CONSTRAINT "hold_line_hold_id_hold_id_fk" FOREIGN KEY ("hold_id") REFERENCES "cb_ledger"."hold"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cb_ledger"."monitor_state" ADD CONSTRAINT "monitor_state_monitor_id_monitor_id_fk" FOREIGN KEY ("monitor_id") REFERENCES "cb_ledger"."monitor"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cb_ledger"."posting" ADD CONSTRAINT "posting_transaction_id_ledger_transaction_id_fk" FOREIGN KEY ("transaction_id") REFERENCES "cb_ledger"."ledger_transaction"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cb_ledger"."transaction_metadata_history" ADD CONSTRAINT "transaction_metadata_history_transaction_id_ledger_transaction_id_fk" FOREIGN KEY ("transaction_id") REFERENCES "cb_ledger"."ledger_transaction"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "hold_org_status_idx" ON "cb_ledger"."hold" USING btree ("organization_id","status","expires_at");--> statement-breakpoint
CREATE UNIQUE INDEX "hold_reference_idx" ON "cb_ledger"."hold" USING btree ("organization_id","book","reference");--> statement-breakpoint
CREATE INDEX "hold_history_hold_idx" ON "cb_ledger"."hold_history" USING btree ("hold_id");--> statement-breakpoint
CREATE INDEX "hold_line_account_idx" ON "cb_ledger"."hold_line" USING btree ("organization_id","book","account","asset","db_transaction_id","sequence_no");--> statement-breakpoint
CREATE INDEX "hold_line_order_idx" ON "cb_ledger"."hold_line" USING btree ("organization_id","db_transaction_id","sequence_no");--> statement-breakpoint
CREATE INDEX "hold_line_hold_idx" ON "cb_ledger"."hold_line" USING btree ("hold_id","line_index");--> statement-breakpoint
CREATE UNIQUE INDEX "ledger_transaction_reference_idx" ON "cb_ledger"."ledger_transaction" USING btree ("organization_id","book","reference");--> statement-breakpoint
CREATE UNIQUE INDEX "ledger_transaction_reversal_of_idx" ON "cb_ledger"."ledger_transaction" USING btree ("reversal_of_id");--> statement-breakpoint
CREATE UNIQUE INDEX "ledger_transaction_chain_idx" ON "cb_ledger"."ledger_transaction" USING btree ("organization_id","book","chain_position");--> statement-breakpoint
CREATE INDEX "ledger_transaction_org_date_idx" ON "cb_ledger"."ledger_transaction" USING btree ("organization_id","book","effective_date");--> statement-breakpoint
CREATE INDEX "ledger_transaction_hold_idx" ON "cb_ledger"."ledger_transaction" USING btree ("hold_id");--> statement-breakpoint
CREATE INDEX "monitor_org_idx" ON "cb_ledger"."monitor" USING btree ("organization_id","book","asset");--> statement-breakpoint
CREATE INDEX "posting_account_idx" ON "cb_ledger"."posting" USING btree ("organization_id","book","account","asset","db_transaction_id","sequence_no");--> statement-breakpoint
CREATE INDEX "posting_order_idx" ON "cb_ledger"."posting" USING btree ("organization_id","db_transaction_id","sequence_no");--> statement-breakpoint
CREATE INDEX "posting_transaction_idx" ON "cb_ledger"."posting" USING btree ("transaction_id");--> statement-breakpoint
CREATE INDEX "posting_dimensions_idx" ON "cb_ledger"."posting" USING gin ("dimensions");--> statement-breakpoint
CREATE INDEX "transaction_metadata_history_transaction_idx" ON "cb_ledger"."transaction_metadata_history" USING btree ("transaction_id","created_at");