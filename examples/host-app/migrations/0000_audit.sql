CREATE SCHEMA "host_audit";
--> statement-breakpoint
CREATE TABLE "host_audit"."audit_record" (
	"id" uuid PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"action" text NOT NULL,
	"entity_type" text,
	"entity_id" text,
	"data" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"actor" jsonb NOT NULL,
	"service" text NOT NULL,
	"plugin_id" text NOT NULL,
	"call_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "audit_record_entity_idx" ON "host_audit"."audit_record" USING btree ("organization_id","entity_type","entity_id");--> statement-breakpoint
CREATE FUNCTION "host_audit"."reject_change"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'host_audit.audit_record is append-only' USING ERRCODE = '55000';
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "audit_record_append_only" BEFORE UPDATE OR DELETE ON "host_audit"."audit_record" FOR EACH ROW EXECUTE FUNCTION "host_audit"."reject_change"();
