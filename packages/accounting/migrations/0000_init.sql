CREATE SCHEMA "cb_accounting";
--> statement-breakpoint
CREATE TABLE "cb_accounting"."account" (
	"id" uuid PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"code" text NOT NULL,
	"name" text NOT NULL,
	"type" text NOT NULL,
	"subtype" text,
	"parent_id" uuid,
	"is_group" boolean DEFAULT false NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"party_role" text,
	"cash_flow_category" text,
	"currency" text,
	"description" text,
	"chart_template_key" text,
	"custom_fields" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "cb_accounting"."account_dimension_requirement" (
	"organization_id" text NOT NULL,
	"account_id" uuid NOT NULL,
	"dimension_key" text NOT NULL,
	"requirement" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "account_dimension_requirement_pk" PRIMARY KEY("account_id","dimension_key")
);
--> statement-breakpoint
CREATE TABLE "cb_accounting"."advance_payment_schedule" (
	"id" uuid PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"payment_id" uuid NOT NULL,
	"mode" text NOT NULL,
	"percent" numeric,
	"fixed_amount" bigint,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "cb_accounting"."advance_payment_schedule_line" (
	"schedule_id" uuid NOT NULL,
	"line_no" integer NOT NULL,
	"organization_id" text NOT NULL,
	"due_date" date NOT NULL,
	"amount" bigint NOT NULL,
	CONSTRAINT "advance_payment_schedule_line_amount" CHECK (amount > 0)
);
--> statement-breakpoint
CREATE TABLE "cb_accounting"."advance_recovery_line" (
	"document_id" uuid NOT NULL,
	"line_no" integer NOT NULL,
	"organization_id" text NOT NULL,
	"payment_id" uuid NOT NULL,
	"amount" bigint NOT NULL,
	CONSTRAINT "advance_recovery_line_pk" PRIMARY KEY("document_id","line_no"),
	CONSTRAINT "advance_recovery_line_amount" CHECK (amount > 0)
);
--> statement-breakpoint
CREATE TABLE "cb_accounting"."bank_account" (
	"id" uuid PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"account_id" uuid NOT NULL,
	"bank_party_id" uuid NOT NULL,
	"account_name" text NOT NULL,
	"account_number" text,
	"branch" text,
	"routing_number" text,
	"cheque_clearing" boolean DEFAULT true NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "cb_accounting"."bank_reconciliation" (
	"id" uuid PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"bank_account_id" uuid NOT NULL,
	"as_of" date NOT NULL,
	"statement_balance" bigint NOT NULL,
	"book_balance" bigint NOT NULL,
	"status" text DEFAULT 'draft' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "cb_accounting"."bank_reconciliation_match" (
	"id" uuid PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"statement_line_id" uuid NOT NULL,
	"posting_sequence_no" bigint NOT NULL,
	"amount" bigint NOT NULL,
	"reconciliation_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "cb_accounting"."bank_statement" (
	"id" uuid PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"bank_account_id" uuid NOT NULL,
	"statement_ref" text NOT NULL,
	"opening_balance" bigint,
	"closing_balance" bigint,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "cb_accounting"."bank_statement_line" (
	"id" uuid PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"statement_id" uuid NOT NULL,
	"bank_account_id" uuid NOT NULL,
	"line_no" integer NOT NULL,
	"line_date" date NOT NULL,
	"amount" bigint NOT NULL,
	"description" text NOT NULL,
	"reference" text,
	"counterparty" text,
	"external_id" text,
	"content_hash" text NOT NULL,
	"status" text DEFAULT 'unmatched' NOT NULL
);
--> statement-breakpoint
CREATE TABLE "cb_accounting"."cheque" (
	"id" uuid PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"direction" text NOT NULL,
	"bank_account_id" uuid,
	"drawn_on_bank_party_id" uuid,
	"number" text NOT NULL,
	"party_id" uuid NOT NULL,
	"amount" bigint NOT NULL,
	"issue_date" date NOT NULL,
	"cheque_date" date NOT NULL,
	"status" text NOT NULL,
	"payment_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "cheque_amount" CHECK (amount > 0)
);
--> statement-breakpoint
CREATE TABLE "cb_accounting"."cheque_history" (
	"id" uuid PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"cheque_id" uuid NOT NULL,
	"status" text NOT NULL,
	"event_date" date NOT NULL,
	"reference" text,
	"note" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "cb_accounting"."default_account" (
	"id" uuid PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"purpose" text NOT NULL,
	"dimensions" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"account_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "cb_accounting"."dimension_type" (
	"organization_id" text NOT NULL,
	"key" text NOT NULL,
	"label" text NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "dimension_type_pk" PRIMARY KEY("organization_id","key")
);
--> statement-breakpoint
CREATE TABLE "cb_accounting"."dimension_value" (
	"organization_id" text NOT NULL,
	"type_key" text NOT NULL,
	"code" text NOT NULL,
	"label" text NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"parent_code" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "dimension_value_pk" PRIMARY KEY("organization_id","type_key","code")
);
--> statement-breakpoint
CREATE TABLE "cb_accounting"."fiscal_period" (
	"id" uuid PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"fiscal_year_id" uuid NOT NULL,
	"number" integer NOT NULL,
	"start_date" date NOT NULL,
	"end_date" date NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "cb_accounting"."fiscal_period_status_history" (
	"id" uuid PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"period_id" uuid NOT NULL,
	"from_status" text NOT NULL,
	"to_status" text NOT NULL,
	"reason" text,
	"actor" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "cb_accounting"."fiscal_year" (
	"id" uuid PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"code" text NOT NULL,
	"start_date" date NOT NULL,
	"end_date" date NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "cb_accounting"."guarantee" (
	"id" uuid PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"direction" text NOT NULL,
	"type" text NOT NULL,
	"issuing_bank_party_id" uuid NOT NULL,
	"counterparty_party_id" uuid NOT NULL,
	"reference_no" text NOT NULL,
	"amount" bigint NOT NULL,
	"currency" text NOT NULL,
	"margin_amount" bigint DEFAULT 0 NOT NULL,
	"margin_account_id" uuid,
	"bank_account_id" uuid,
	"issue_date" date NOT NULL,
	"expiry_date" date NOT NULL,
	"claim_expiry_date" date,
	"alert_days_before" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"dimensions" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"source_type" text,
	"source_id" text,
	"status" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "guarantee_amount" CHECK (amount > 0),
	CONSTRAINT "guarantee_margin" CHECK (margin_amount >= 0)
);
--> statement-breakpoint
CREATE TABLE "cb_accounting"."guarantee_alert" (
	"id" uuid PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"guarantee_id" uuid NOT NULL,
	"threshold" integer NOT NULL,
	"as_of" date NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "cb_accounting"."guarantee_history" (
	"id" uuid PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"guarantee_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"event_date" date NOT NULL,
	"amount" bigint,
	"expiry_date" date,
	"note" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "cb_accounting"."invoice" (
	"id" uuid PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"kind" text NOT NULL,
	"party_id" uuid NOT NULL,
	"party_role" text NOT NULL,
	"control_account_id" uuid NOT NULL,
	"document_date" date NOT NULL,
	"due_date" date NOT NULL,
	"original_document_id" uuid,
	"balance_side" text,
	"source_type" text,
	"source_id" text,
	"prices_include_tax" boolean DEFAULT false NOT NULL,
	"tax_provider_id" text,
	"tax_provider_version" text,
	"tax_request_hash" text,
	"tax_provider_response" jsonb,
	"withholding_provider_id" text,
	"withholding_provider_version" text,
	"withholding_provider_response" jsonb,
	"retention" jsonb,
	"retention_account_id" uuid,
	"number" text,
	"status" text DEFAULT 'draft' NOT NULL,
	"posting_date" date NOT NULL,
	"currency" text NOT NULL,
	"description" text,
	"external_reference" text,
	"dimensions" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"hold_reason" text,
	"reversal_date" date,
	"content_hash" text NOT NULL,
	"created_by" jsonb NOT NULL,
	"custom_fields" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"submitted_at" timestamp with time zone,
	"posted_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "cb_accounting"."invoice_line" (
	"document_id" uuid NOT NULL,
	"line_no" integer NOT NULL,
	"organization_id" text NOT NULL,
	"description" text,
	"quantity" numeric,
	"unit_price" numeric,
	"discount" bigint DEFAULT 0 NOT NULL,
	"amount" bigint NOT NULL,
	"account_id" uuid NOT NULL,
	"account_ref" jsonb NOT NULL,
	"tax_category" text,
	"dimensions" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"external_line_ref" jsonb,
	"custom_fields" jsonb DEFAULT '{}'::jsonb NOT NULL,
	CONSTRAINT "invoice_line_pk" PRIMARY KEY("document_id","line_no"),
	CONSTRAINT "invoice_line_amount" CHECK (amount >= 0)
);
--> statement-breakpoint
CREATE TABLE "cb_accounting"."invoice_tax_line" (
	"document_id" uuid NOT NULL,
	"source_line_no" integer,
	"line_no" integer NOT NULL,
	"organization_id" text NOT NULL,
	"code" text NOT NULL,
	"rate" text,
	"base" bigint,
	"amount" bigint NOT NULL,
	"account_id" uuid NOT NULL,
	"recoverable" boolean DEFAULT true NOT NULL,
	"inclusive" boolean DEFAULT false NOT NULL,
	"manual" boolean DEFAULT false NOT NULL,
	CONSTRAINT "invoice_tax_line_pk" PRIMARY KEY("document_id","line_no"),
	CONSTRAINT "invoice_tax_line_amount" CHECK (amount >= 0)
);
--> statement-breakpoint
CREATE TABLE "cb_accounting"."invoice_withholding_line" (
	"document_id" uuid NOT NULL,
	"source_line_no" integer,
	"line_no" integer NOT NULL,
	"organization_id" text NOT NULL,
	"code" text NOT NULL,
	"rate" text,
	"base" bigint,
	"amount" bigint NOT NULL,
	"account_id" uuid NOT NULL,
	CONSTRAINT "invoice_withholding_line_pk" PRIMARY KEY("document_id","line_no"),
	CONSTRAINT "invoice_withholding_line_amount" CHECK (amount >= 0)
);
--> statement-breakpoint
CREATE TABLE "cb_accounting"."journal" (
	"id" uuid PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"kind" text NOT NULL,
	"number" text,
	"status" text DEFAULT 'draft' NOT NULL,
	"posting_date" date NOT NULL,
	"currency" text NOT NULL,
	"description" text,
	"external_reference" text,
	"dimensions" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"hold_reason" text,
	"reversal_date" date,
	"content_hash" text NOT NULL,
	"created_by" jsonb NOT NULL,
	"custom_fields" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"submitted_at" timestamp with time zone,
	"posted_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "cb_accounting"."journal_line" (
	"journal_id" uuid NOT NULL,
	"line_no" integer NOT NULL,
	"organization_id" text NOT NULL,
	"account_id" uuid NOT NULL,
	"party_id" uuid,
	"debit" bigint DEFAULT 0 NOT NULL,
	"credit" bigint DEFAULT 0 NOT NULL,
	"dimensions" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"memo" text,
	CONSTRAINT "journal_line_pk" PRIMARY KEY("journal_id","line_no"),
	CONSTRAINT "journal_line_one_side" CHECK ((debit > 0 AND credit = 0) OR (credit > 0 AND debit = 0))
);
--> statement-breakpoint
CREATE TABLE "cb_accounting"."opening_balance_import" (
	"id" uuid PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"import_reference" text NOT NULL,
	"kind" text NOT NULL,
	"go_live_date" date NOT NULL,
	"content_hash" text NOT NULL,
	"reference" text NOT NULL,
	"posted_entry_id" uuid,
	"result" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "cb_accounting"."party_default_account" (
	"organization_id" text NOT NULL,
	"party_id" uuid NOT NULL,
	"role" text NOT NULL,
	"account_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "party_default_account_pk" PRIMARY KEY("party_id","role")
);
--> statement-breakpoint
CREATE TABLE "cb_accounting"."payment" (
	"id" uuid PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"kind" text NOT NULL,
	"party_id" uuid NOT NULL,
	"party_role" text NOT NULL,
	"method" text NOT NULL,
	"purpose" text NOT NULL,
	"account_id" uuid NOT NULL,
	"cash_or_bank_account_id" uuid NOT NULL,
	"remainder_account_id" uuid NOT NULL,
	"amount" bigint NOT NULL,
	"cheque_number" text,
	"cheque_date" date,
	"cheque_id" uuid,
	"withholding_provider_id" text,
	"withholding_provider_version" text,
	"withholding_provider_response" jsonb,
	"number" text,
	"status" text DEFAULT 'draft' NOT NULL,
	"posting_date" date NOT NULL,
	"currency" text NOT NULL,
	"description" text,
	"external_reference" text,
	"dimensions" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"hold_reason" text,
	"reversal_date" date,
	"content_hash" text NOT NULL,
	"created_by" jsonb NOT NULL,
	"custom_fields" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"submitted_at" timestamp with time zone,
	"posted_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "payment_amount" CHECK (amount >= 0)
);
--> statement-breakpoint
CREATE TABLE "cb_accounting"."payment_allocation" (
	"payment_id" uuid NOT NULL,
	"line_no" integer NOT NULL,
	"organization_id" text NOT NULL,
	"document_id" uuid NOT NULL,
	"amount" bigint NOT NULL,
	"write_off_amount" bigint DEFAULT 0 NOT NULL,
	CONSTRAINT "payment_allocation_pk" PRIMARY KEY("payment_id","line_no"),
	CONSTRAINT "payment_allocation_amounts" CHECK (amount >= 0 AND write_off_amount >= 0)
);
--> statement-breakpoint
CREATE TABLE "cb_accounting"."payment_withholding_line" (
	"payment_id" uuid NOT NULL,
	"document_id" uuid,
	"line_no" integer NOT NULL,
	"organization_id" text NOT NULL,
	"code" text NOT NULL,
	"rate" text,
	"base" bigint,
	"amount" bigint NOT NULL,
	"account_id" uuid NOT NULL,
	CONSTRAINT "payment_withholding_line_pk" PRIMARY KEY("payment_id","line_no"),
	CONSTRAINT "payment_withholding_line_amount" CHECK (amount >= 0)
);
--> statement-breakpoint
CREATE TABLE "cb_accounting"."petty_cash_fund" (
	"id" uuid PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"account_id" uuid NOT NULL,
	"custodian_party_id" uuid NOT NULL,
	"bank_account_id" uuid NOT NULL,
	"imprest_amount" bigint NOT NULL,
	"dimensions" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "petty_cash_imprest" CHECK (imprest_amount > 0)
);
--> statement-breakpoint
CREATE TABLE "cb_accounting"."posted_entry" (
	"id" uuid PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"reference" text NOT NULL,
	"kind" text NOT NULL,
	"action" text NOT NULL,
	"document_type" text,
	"document_id" uuid,
	"number" text,
	"posting_date" date NOT NULL,
	"description" text,
	"source_type" text,
	"source_id" text,
	"actor" jsonb NOT NULL,
	"db_transaction_id" "xid8" DEFAULT pg_current_xact_id() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "cb_accounting"."posted_entry_ledger_link" (
	"transaction_id" uuid PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"posted_entry_id" uuid NOT NULL
);
--> statement-breakpoint
CREATE TABLE "cb_accounting"."retention_release_schedule" (
	"id" uuid PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"document_id" uuid NOT NULL,
	"line_no" integer NOT NULL,
	"due_date" date,
	"milestone" text,
	"percent" numeric,
	"amount" bigint,
	"released_document_id" uuid
);
--> statement-breakpoint
CREATE TABLE "cb_accounting"."settings" (
	"organization_id" text PRIMARY KEY NOT NULL,
	"functional_currency" text NOT NULL,
	"currency_precision" integer NOT NULL,
	"timezone" text NOT NULL,
	"fiscal_year_start_month" integer NOT NULL,
	"fiscal_year_start_day" integer NOT NULL,
	"credit_limit_policy" text NOT NULL,
	"tax_provider_id" text,
	"withholding_provider_id" text,
	"max_future_days" integer,
	"backdate_limit_days" integer,
	"chart_of_accounts_template_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "cb_accounting"."settlement" (
	"id" uuid PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"party_id" uuid NOT NULL,
	"from_account" text NOT NULL,
	"to_account" text NOT NULL,
	"from_document_type" text,
	"from_document_id" uuid,
	"to_document_type" text NOT NULL,
	"to_document_id" uuid NOT NULL,
	"amount" bigint NOT NULL,
	"allocation_date" date NOT NULL,
	"dimensions" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"reference" text NOT NULL,
	"transaction_id" uuid NOT NULL,
	"actor" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "settlement_amount" CHECK (amount > 0)
);
--> statement-breakpoint
CREATE TABLE "cb_accounting"."year_end_close" (
	"id" uuid PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"fiscal_year_id" uuid NOT NULL,
	"run_number" integer NOT NULL,
	"reference" text NOT NULL,
	"posting_date" date NOT NULL,
	"posted_entry_id" uuid,
	"net_profit" bigint NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "cb_accounting"."account_dimension_requirement" ADD CONSTRAINT "account_dimension_requirement_account_id_account_id_fk" FOREIGN KEY ("account_id") REFERENCES "cb_accounting"."account"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cb_accounting"."advance_payment_schedule" ADD CONSTRAINT "advance_payment_schedule_payment_id_payment_id_fk" FOREIGN KEY ("payment_id") REFERENCES "cb_accounting"."payment"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cb_accounting"."advance_payment_schedule_line" ADD CONSTRAINT "advance_payment_schedule_line_schedule_id_advance_payment_schedule_id_fk" FOREIGN KEY ("schedule_id") REFERENCES "cb_accounting"."advance_payment_schedule"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cb_accounting"."advance_recovery_line" ADD CONSTRAINT "advance_recovery_line_document_id_invoice_id_fk" FOREIGN KEY ("document_id") REFERENCES "cb_accounting"."invoice"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cb_accounting"."advance_recovery_line" ADD CONSTRAINT "advance_recovery_line_payment_id_payment_id_fk" FOREIGN KEY ("payment_id") REFERENCES "cb_accounting"."payment"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cb_accounting"."bank_account" ADD CONSTRAINT "bank_account_account_id_account_id_fk" FOREIGN KEY ("account_id") REFERENCES "cb_accounting"."account"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cb_accounting"."bank_account" ADD CONSTRAINT "bank_account_bank_party_id_party_id_fk" FOREIGN KEY ("bank_party_id") REFERENCES "cb_party"."party"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cb_accounting"."bank_reconciliation" ADD CONSTRAINT "bank_reconciliation_bank_account_id_bank_account_id_fk" FOREIGN KEY ("bank_account_id") REFERENCES "cb_accounting"."bank_account"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cb_accounting"."bank_reconciliation_match" ADD CONSTRAINT "bank_reconciliation_match_statement_line_id_bank_statement_line_id_fk" FOREIGN KEY ("statement_line_id") REFERENCES "cb_accounting"."bank_statement_line"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cb_accounting"."bank_reconciliation_match" ADD CONSTRAINT "bank_reconciliation_match_reconciliation_id_bank_reconciliation_id_fk" FOREIGN KEY ("reconciliation_id") REFERENCES "cb_accounting"."bank_reconciliation"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cb_accounting"."bank_statement" ADD CONSTRAINT "bank_statement_bank_account_id_bank_account_id_fk" FOREIGN KEY ("bank_account_id") REFERENCES "cb_accounting"."bank_account"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cb_accounting"."bank_statement_line" ADD CONSTRAINT "bank_statement_line_statement_id_bank_statement_id_fk" FOREIGN KEY ("statement_id") REFERENCES "cb_accounting"."bank_statement"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cb_accounting"."bank_statement_line" ADD CONSTRAINT "bank_statement_line_bank_account_id_bank_account_id_fk" FOREIGN KEY ("bank_account_id") REFERENCES "cb_accounting"."bank_account"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cb_accounting"."cheque" ADD CONSTRAINT "cheque_bank_account_id_bank_account_id_fk" FOREIGN KEY ("bank_account_id") REFERENCES "cb_accounting"."bank_account"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cb_accounting"."cheque" ADD CONSTRAINT "cheque_drawn_on_bank_party_id_party_id_fk" FOREIGN KEY ("drawn_on_bank_party_id") REFERENCES "cb_party"."party"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cb_accounting"."cheque" ADD CONSTRAINT "cheque_party_id_party_id_fk" FOREIGN KEY ("party_id") REFERENCES "cb_party"."party"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cb_accounting"."cheque" ADD CONSTRAINT "cheque_payment_id_payment_id_fk" FOREIGN KEY ("payment_id") REFERENCES "cb_accounting"."payment"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cb_accounting"."cheque_history" ADD CONSTRAINT "cheque_history_cheque_id_cheque_id_fk" FOREIGN KEY ("cheque_id") REFERENCES "cb_accounting"."cheque"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cb_accounting"."default_account" ADD CONSTRAINT "default_account_account_id_account_id_fk" FOREIGN KEY ("account_id") REFERENCES "cb_accounting"."account"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cb_accounting"."fiscal_period" ADD CONSTRAINT "fiscal_period_fiscal_year_id_fiscal_year_id_fk" FOREIGN KEY ("fiscal_year_id") REFERENCES "cb_accounting"."fiscal_year"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cb_accounting"."fiscal_period_status_history" ADD CONSTRAINT "fiscal_period_status_history_period_id_fiscal_period_id_fk" FOREIGN KEY ("period_id") REFERENCES "cb_accounting"."fiscal_period"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cb_accounting"."guarantee" ADD CONSTRAINT "guarantee_issuing_bank_party_id_party_id_fk" FOREIGN KEY ("issuing_bank_party_id") REFERENCES "cb_party"."party"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cb_accounting"."guarantee" ADD CONSTRAINT "guarantee_counterparty_party_id_party_id_fk" FOREIGN KEY ("counterparty_party_id") REFERENCES "cb_party"."party"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cb_accounting"."guarantee" ADD CONSTRAINT "guarantee_margin_account_id_account_id_fk" FOREIGN KEY ("margin_account_id") REFERENCES "cb_accounting"."account"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cb_accounting"."guarantee" ADD CONSTRAINT "guarantee_bank_account_id_account_id_fk" FOREIGN KEY ("bank_account_id") REFERENCES "cb_accounting"."account"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cb_accounting"."guarantee_alert" ADD CONSTRAINT "guarantee_alert_guarantee_id_guarantee_id_fk" FOREIGN KEY ("guarantee_id") REFERENCES "cb_accounting"."guarantee"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cb_accounting"."guarantee_history" ADD CONSTRAINT "guarantee_history_guarantee_id_guarantee_id_fk" FOREIGN KEY ("guarantee_id") REFERENCES "cb_accounting"."guarantee"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cb_accounting"."invoice" ADD CONSTRAINT "invoice_party_id_party_id_fk" FOREIGN KEY ("party_id") REFERENCES "cb_party"."party"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cb_accounting"."invoice" ADD CONSTRAINT "invoice_control_account_id_account_id_fk" FOREIGN KEY ("control_account_id") REFERENCES "cb_accounting"."account"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cb_accounting"."invoice" ADD CONSTRAINT "invoice_original_document_id_invoice_id_fk" FOREIGN KEY ("original_document_id") REFERENCES "cb_accounting"."invoice"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cb_accounting"."invoice" ADD CONSTRAINT "invoice_retention_account_id_account_id_fk" FOREIGN KEY ("retention_account_id") REFERENCES "cb_accounting"."account"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cb_accounting"."invoice_line" ADD CONSTRAINT "invoice_line_document_id_invoice_id_fk" FOREIGN KEY ("document_id") REFERENCES "cb_accounting"."invoice"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cb_accounting"."invoice_line" ADD CONSTRAINT "invoice_line_account_id_account_id_fk" FOREIGN KEY ("account_id") REFERENCES "cb_accounting"."account"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cb_accounting"."invoice_tax_line" ADD CONSTRAINT "invoice_tax_line_document_id_invoice_id_fk" FOREIGN KEY ("document_id") REFERENCES "cb_accounting"."invoice"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cb_accounting"."invoice_tax_line" ADD CONSTRAINT "invoice_tax_line_account_id_account_id_fk" FOREIGN KEY ("account_id") REFERENCES "cb_accounting"."account"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cb_accounting"."invoice_withholding_line" ADD CONSTRAINT "invoice_withholding_line_document_id_invoice_id_fk" FOREIGN KEY ("document_id") REFERENCES "cb_accounting"."invoice"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cb_accounting"."invoice_withholding_line" ADD CONSTRAINT "invoice_withholding_line_account_id_account_id_fk" FOREIGN KEY ("account_id") REFERENCES "cb_accounting"."account"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cb_accounting"."journal_line" ADD CONSTRAINT "journal_line_journal_id_journal_id_fk" FOREIGN KEY ("journal_id") REFERENCES "cb_accounting"."journal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cb_accounting"."journal_line" ADD CONSTRAINT "journal_line_account_id_account_id_fk" FOREIGN KEY ("account_id") REFERENCES "cb_accounting"."account"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cb_accounting"."journal_line" ADD CONSTRAINT "journal_line_party_id_party_id_fk" FOREIGN KEY ("party_id") REFERENCES "cb_party"."party"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cb_accounting"."opening_balance_import" ADD CONSTRAINT "opening_balance_import_posted_entry_id_posted_entry_id_fk" FOREIGN KEY ("posted_entry_id") REFERENCES "cb_accounting"."posted_entry"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cb_accounting"."party_default_account" ADD CONSTRAINT "party_default_account_party_id_party_id_fk" FOREIGN KEY ("party_id") REFERENCES "cb_party"."party"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cb_accounting"."party_default_account" ADD CONSTRAINT "party_default_account_account_id_account_id_fk" FOREIGN KEY ("account_id") REFERENCES "cb_accounting"."account"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cb_accounting"."payment" ADD CONSTRAINT "payment_party_id_party_id_fk" FOREIGN KEY ("party_id") REFERENCES "cb_party"."party"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cb_accounting"."payment" ADD CONSTRAINT "payment_account_id_account_id_fk" FOREIGN KEY ("account_id") REFERENCES "cb_accounting"."account"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cb_accounting"."payment" ADD CONSTRAINT "payment_cash_or_bank_account_id_account_id_fk" FOREIGN KEY ("cash_or_bank_account_id") REFERENCES "cb_accounting"."account"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cb_accounting"."payment" ADD CONSTRAINT "payment_remainder_account_id_account_id_fk" FOREIGN KEY ("remainder_account_id") REFERENCES "cb_accounting"."account"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cb_accounting"."payment" ADD CONSTRAINT "payment_cheque_id_cheque_id_fk" FOREIGN KEY ("cheque_id") REFERENCES "cb_accounting"."cheque"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cb_accounting"."payment_allocation" ADD CONSTRAINT "payment_allocation_payment_id_payment_id_fk" FOREIGN KEY ("payment_id") REFERENCES "cb_accounting"."payment"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cb_accounting"."payment_allocation" ADD CONSTRAINT "payment_allocation_document_id_invoice_id_fk" FOREIGN KEY ("document_id") REFERENCES "cb_accounting"."invoice"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cb_accounting"."payment_withholding_line" ADD CONSTRAINT "payment_withholding_line_payment_id_payment_id_fk" FOREIGN KEY ("payment_id") REFERENCES "cb_accounting"."payment"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cb_accounting"."payment_withholding_line" ADD CONSTRAINT "payment_withholding_line_document_id_invoice_id_fk" FOREIGN KEY ("document_id") REFERENCES "cb_accounting"."invoice"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cb_accounting"."payment_withholding_line" ADD CONSTRAINT "payment_withholding_line_account_id_account_id_fk" FOREIGN KEY ("account_id") REFERENCES "cb_accounting"."account"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cb_accounting"."petty_cash_fund" ADD CONSTRAINT "petty_cash_fund_account_id_account_id_fk" FOREIGN KEY ("account_id") REFERENCES "cb_accounting"."account"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cb_accounting"."petty_cash_fund" ADD CONSTRAINT "petty_cash_fund_custodian_party_id_party_id_fk" FOREIGN KEY ("custodian_party_id") REFERENCES "cb_party"."party"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cb_accounting"."petty_cash_fund" ADD CONSTRAINT "petty_cash_fund_bank_account_id_account_id_fk" FOREIGN KEY ("bank_account_id") REFERENCES "cb_accounting"."account"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cb_accounting"."posted_entry_ledger_link" ADD CONSTRAINT "posted_entry_ledger_link_transaction_id_ledger_transaction_id_fk" FOREIGN KEY ("transaction_id") REFERENCES "cb_ledger"."ledger_transaction"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cb_accounting"."posted_entry_ledger_link" ADD CONSTRAINT "posted_entry_ledger_link_posted_entry_id_posted_entry_id_fk" FOREIGN KEY ("posted_entry_id") REFERENCES "cb_accounting"."posted_entry"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cb_accounting"."retention_release_schedule" ADD CONSTRAINT "retention_release_schedule_document_id_invoice_id_fk" FOREIGN KEY ("document_id") REFERENCES "cb_accounting"."invoice"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cb_accounting"."retention_release_schedule" ADD CONSTRAINT "retention_release_schedule_released_document_id_invoice_id_fk" FOREIGN KEY ("released_document_id") REFERENCES "cb_accounting"."invoice"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cb_accounting"."settlement" ADD CONSTRAINT "settlement_party_id_party_id_fk" FOREIGN KEY ("party_id") REFERENCES "cb_party"."party"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cb_accounting"."settlement" ADD CONSTRAINT "settlement_transaction_id_ledger_transaction_id_fk" FOREIGN KEY ("transaction_id") REFERENCES "cb_ledger"."ledger_transaction"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cb_accounting"."year_end_close" ADD CONSTRAINT "year_end_close_fiscal_year_id_fiscal_year_id_fk" FOREIGN KEY ("fiscal_year_id") REFERENCES "cb_accounting"."fiscal_year"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cb_accounting"."year_end_close" ADD CONSTRAINT "year_end_close_posted_entry_id_posted_entry_id_fk" FOREIGN KEY ("posted_entry_id") REFERENCES "cb_accounting"."posted_entry"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "account_code_idx" ON "cb_accounting"."account" USING btree ("organization_id","code");--> statement-breakpoint
CREATE INDEX "account_parent_idx" ON "cb_accounting"."account" USING btree ("organization_id","parent_id");--> statement-breakpoint
CREATE UNIQUE INDEX "account_template_key_idx" ON "cb_accounting"."account" USING btree ("organization_id","chart_template_key") WHERE chart_template_key IS NOT NULL;--> statement-breakpoint
CREATE INDEX "account_dimension_requirement_org_idx" ON "cb_accounting"."account_dimension_requirement" USING btree ("organization_id");--> statement-breakpoint
CREATE UNIQUE INDEX "advance_payment_schedule_payment_idx" ON "cb_accounting"."advance_payment_schedule" USING btree ("organization_id","payment_id");--> statement-breakpoint
CREATE UNIQUE INDEX "advance_payment_schedule_line_idx" ON "cb_accounting"."advance_payment_schedule_line" USING btree ("schedule_id","line_no");--> statement-breakpoint
CREATE UNIQUE INDEX "bank_account_coa_idx" ON "cb_accounting"."bank_account" USING btree ("organization_id","account_id");--> statement-breakpoint
CREATE INDEX "bank_account_party_idx" ON "cb_accounting"."bank_account" USING btree ("organization_id","bank_party_id");--> statement-breakpoint
CREATE UNIQUE INDEX "bank_reconciliation_match_pair_idx" ON "cb_accounting"."bank_reconciliation_match" USING btree ("statement_line_id","posting_sequence_no");--> statement-breakpoint
CREATE INDEX "bank_reconciliation_match_seq_idx" ON "cb_accounting"."bank_reconciliation_match" USING btree ("organization_id","posting_sequence_no");--> statement-breakpoint
CREATE UNIQUE INDEX "bank_statement_ref_idx" ON "cb_accounting"."bank_statement" USING btree ("organization_id","bank_account_id","statement_ref");--> statement-breakpoint
CREATE UNIQUE INDEX "bank_statement_line_no_idx" ON "cb_accounting"."bank_statement_line" USING btree ("statement_id","line_no");--> statement-breakpoint
CREATE UNIQUE INDEX "bank_statement_line_external_idx" ON "cb_accounting"."bank_statement_line" USING btree ("bank_account_id","external_id") WHERE external_id IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "bank_statement_line_hash_idx" ON "cb_accounting"."bank_statement_line" USING btree ("bank_account_id","content_hash");--> statement-breakpoint
CREATE UNIQUE INDEX "cheque_payment_idx" ON "cb_accounting"."cheque" USING btree ("payment_id") WHERE payment_id IS NOT NULL;--> statement-breakpoint
CREATE INDEX "cheque_status_idx" ON "cb_accounting"."cheque" USING btree ("organization_id","status","cheque_date");--> statement-breakpoint
CREATE UNIQUE INDEX "default_account_key_idx" ON "cb_accounting"."default_account" USING btree ("organization_id","purpose","dimensions");--> statement-breakpoint
CREATE UNIQUE INDEX "fiscal_period_number_idx" ON "cb_accounting"."fiscal_period" USING btree ("fiscal_year_id","number");--> statement-breakpoint
CREATE INDEX "fiscal_period_dates_idx" ON "cb_accounting"."fiscal_period" USING btree ("organization_id","start_date","end_date");--> statement-breakpoint
CREATE INDEX "fiscal_period_status_history_period_idx" ON "cb_accounting"."fiscal_period_status_history" USING btree ("period_id");--> statement-breakpoint
CREATE UNIQUE INDEX "fiscal_year_code_idx" ON "cb_accounting"."fiscal_year" USING btree ("organization_id","code");--> statement-breakpoint
CREATE UNIQUE INDEX "fiscal_year_start_idx" ON "cb_accounting"."fiscal_year" USING btree ("organization_id","start_date");--> statement-breakpoint
CREATE INDEX "guarantee_status_idx" ON "cb_accounting"."guarantee" USING btree ("organization_id","status","expiry_date");--> statement-breakpoint
CREATE INDEX "guarantee_party_idx" ON "cb_accounting"."guarantee" USING btree ("organization_id","counterparty_party_id");--> statement-breakpoint
CREATE UNIQUE INDEX "guarantee_alert_idx" ON "cb_accounting"."guarantee_alert" USING btree ("guarantee_id","threshold");--> statement-breakpoint
CREATE UNIQUE INDEX "invoice_number_idx" ON "cb_accounting"."invoice" USING btree ("organization_id","kind","number") WHERE number IS NOT NULL;--> statement-breakpoint
CREATE INDEX "invoice_party_idx" ON "cb_accounting"."invoice" USING btree ("organization_id","party_id");--> statement-breakpoint
CREATE INDEX "invoice_org_date_idx" ON "cb_accounting"."invoice" USING btree ("organization_id","posting_date");--> statement-breakpoint
CREATE INDEX "invoice_source_idx" ON "cb_accounting"."invoice" USING btree ("organization_id","source_type","source_id");--> statement-breakpoint
CREATE INDEX "invoice_line_account_idx" ON "cb_accounting"."invoice_line" USING btree ("account_id");--> statement-breakpoint
CREATE UNIQUE INDEX "journal_number_idx" ON "cb_accounting"."journal" USING btree ("organization_id","kind","number") WHERE number IS NOT NULL;--> statement-breakpoint
CREATE INDEX "journal_org_date_idx" ON "cb_accounting"."journal" USING btree ("organization_id","posting_date");--> statement-breakpoint
CREATE INDEX "journal_line_party_idx" ON "cb_accounting"."journal_line" USING btree ("party_id");--> statement-breakpoint
CREATE INDEX "journal_line_account_idx" ON "cb_accounting"."journal_line" USING btree ("account_id");--> statement-breakpoint
CREATE UNIQUE INDEX "opening_balance_import_ref_idx" ON "cb_accounting"."opening_balance_import" USING btree ("organization_id","kind","import_reference");--> statement-breakpoint
CREATE UNIQUE INDEX "payment_number_idx" ON "cb_accounting"."payment" USING btree ("organization_id","kind","number") WHERE number IS NOT NULL;--> statement-breakpoint
CREATE INDEX "payment_party_idx" ON "cb_accounting"."payment" USING btree ("organization_id","party_id");--> statement-breakpoint
CREATE INDEX "payment_org_date_idx" ON "cb_accounting"."payment" USING btree ("organization_id","posting_date");--> statement-breakpoint
CREATE INDEX "payment_allocation_document_idx" ON "cb_accounting"."payment_allocation" USING btree ("document_id");--> statement-breakpoint
CREATE UNIQUE INDEX "petty_cash_fund_account_idx" ON "cb_accounting"."petty_cash_fund" USING btree ("organization_id","account_id");--> statement-breakpoint
CREATE INDEX "petty_cash_fund_custodian_idx" ON "cb_accounting"."petty_cash_fund" USING btree ("organization_id","custodian_party_id");--> statement-breakpoint
CREATE UNIQUE INDEX "posted_entry_reference_idx" ON "cb_accounting"."posted_entry" USING btree ("organization_id","reference");--> statement-breakpoint
CREATE INDEX "posted_entry_document_idx" ON "cb_accounting"."posted_entry" USING btree ("organization_id","document_id");--> statement-breakpoint
CREATE UNIQUE INDEX "posted_entry_ledger_link_entry_idx" ON "cb_accounting"."posted_entry_ledger_link" USING btree ("posted_entry_id");--> statement-breakpoint
CREATE UNIQUE INDEX "retention_release_schedule_idx" ON "cb_accounting"."retention_release_schedule" USING btree ("document_id","line_no");--> statement-breakpoint
CREATE UNIQUE INDEX "settlement_reference_idx" ON "cb_accounting"."settlement" USING btree ("organization_id","reference");--> statement-breakpoint
CREATE INDEX "settlement_to_idx" ON "cb_accounting"."settlement" USING btree ("organization_id","to_document_id");--> statement-breakpoint
CREATE INDEX "settlement_from_idx" ON "cb_accounting"."settlement" USING btree ("organization_id","from_document_id");--> statement-breakpoint
CREATE INDEX "settlement_party_idx" ON "cb_accounting"."settlement" USING btree ("organization_id","party_id");--> statement-breakpoint
CREATE UNIQUE INDEX "year_end_close_run_idx" ON "cb_accounting"."year_end_close" USING btree ("fiscal_year_id","run_number");--> statement-breakpoint
CREATE UNIQUE INDEX "year_end_close_reference_idx" ON "cb_accounting"."year_end_close" USING btree ("organization_id","reference");