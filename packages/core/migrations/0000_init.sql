CREATE SCHEMA "oc_core";
--> statement-breakpoint
CREATE TABLE "oc_core"."document_number_counter" (
	"organization_id" text NOT NULL,
	"series_id" text NOT NULL,
	"period_key" text NOT NULL,
	"last_number" bigint NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "document_number_counter_organization_id_series_id_period_key_pk" PRIMARY KEY("organization_id","series_id","period_key")
);
--> statement-breakpoint
CREATE TABLE "oc_core"."event_delivery" (
	"listener_id" text NOT NULL,
	"event_id" uuid NOT NULL,
	"organization_id" text NOT NULL,
	"db_transaction_id" "xid8" NOT NULL,
	"sequence_no" bigint NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_error" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "event_delivery_listener_id_event_id_pk" PRIMARY KEY("listener_id","event_id")
);
--> statement-breakpoint
CREATE TABLE "oc_core"."event_log" (
	"id" uuid PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"type" text NOT NULL,
	"version" integer NOT NULL,
	"payload" jsonb NOT NULL,
	"actor" jsonb NOT NULL,
	"call_id" uuid NOT NULL,
	"occurred_at" timestamp with time zone DEFAULT now() NOT NULL,
	"db_transaction_id" "xid8" DEFAULT pg_current_xact_id() NOT NULL,
	"sequence_no" bigserial NOT NULL
);
--> statement-breakpoint
CREATE TABLE "oc_core"."personal_data" (
	"id" uuid PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"subject_type" text NOT NULL,
	"subject_id" text NOT NULL,
	"field_name" text NOT NULL,
	"encrypted_value" text,
	"encryption_key_id" text NOT NULL,
	"lookup_hash" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"erased_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "oc_core"."personal_data_erasure" (
	"id" uuid PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"subject_type" text NOT NULL,
	"subject_id" text NOT NULL,
	"reason" text,
	"actor" jsonb NOT NULL,
	"erased_fields" integer NOT NULL,
	"call_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "oc_core"."processed_request" (
	"organization_id" text NOT NULL,
	"key" text NOT NULL,
	"service" text NOT NULL,
	"actor" jsonb NOT NULL,
	"request_hash" text NOT NULL,
	"response" jsonb,
	"is_completed" boolean DEFAULT false NOT NULL,
	"personal_data_subjects" text[] DEFAULT '{}'::text[] NOT NULL,
	"erased_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "processed_request_organization_id_key_pk" PRIMARY KEY("organization_id","key")
);
--> statement-breakpoint
ALTER TABLE "oc_core"."event_delivery" ADD CONSTRAINT "event_delivery_event_id_event_log_id_fk" FOREIGN KEY ("event_id") REFERENCES "oc_core"."event_log"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "event_delivery_pending_idx" ON "oc_core"."event_delivery" USING btree ("listener_id","organization_id","db_transaction_id","sequence_no") WHERE status = 'pending';--> statement-breakpoint
CREATE INDEX "event_log_org_order_idx" ON "oc_core"."event_log" USING btree ("organization_id","db_transaction_id","sequence_no");--> statement-breakpoint
CREATE INDEX "event_log_occurred_at_idx" ON "oc_core"."event_log" USING btree ("occurred_at");--> statement-breakpoint
CREATE INDEX "personal_data_subject_idx" ON "oc_core"."personal_data" USING btree ("organization_id","subject_type","subject_id");--> statement-breakpoint
CREATE INDEX "personal_data_search_idx" ON "oc_core"."personal_data" USING btree ("organization_id","field_name","lookup_hash") WHERE lookup_hash IS NOT NULL;--> statement-breakpoint
CREATE INDEX "personal_data_erasure_subject_idx" ON "oc_core"."personal_data_erasure" USING btree ("organization_id","subject_type","subject_id");--> statement-breakpoint
CREATE INDEX "processed_request_expires_at_idx" ON "oc_core"."processed_request" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "processed_request_personal_data_subjects_idx" ON "oc_core"."processed_request" USING gin ("personal_data_subjects");