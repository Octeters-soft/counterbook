-- Posted ledger history is append-only: the database rejects any UPDATE or DELETE.
CREATE FUNCTION "oc_ledger"."reject_change"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'oc_ledger.% is append-only', TG_TABLE_NAME USING ERRCODE = '55000';
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "ledger_transaction_append_only" BEFORE UPDATE OR DELETE ON "oc_ledger"."ledger_transaction" FOR EACH ROW EXECUTE FUNCTION "oc_ledger"."reject_change"();
--> statement-breakpoint
CREATE TRIGGER "posting_append_only" BEFORE UPDATE OR DELETE ON "oc_ledger"."posting" FOR EACH ROW EXECUTE FUNCTION "oc_ledger"."reject_change"();
--> statement-breakpoint
CREATE TRIGGER "hold_line_append_only" BEFORE UPDATE OR DELETE ON "oc_ledger"."hold_line" FOR EACH ROW EXECUTE FUNCTION "oc_ledger"."reject_change"();
--> statement-breakpoint
CREATE TRIGGER "reference_registry_append_only" BEFORE UPDATE OR DELETE ON "oc_ledger"."reference_registry" FOR EACH ROW EXECUTE FUNCTION "oc_ledger"."reject_change"();
--> statement-breakpoint
CREATE TRIGGER "hold_history_append_only" BEFORE UPDATE OR DELETE ON "oc_ledger"."hold_history" FOR EACH ROW EXECUTE FUNCTION "oc_ledger"."reject_change"();
--> statement-breakpoint
CREATE TRIGGER "transaction_metadata_history_append_only" BEFORE UPDATE OR DELETE ON "oc_ledger"."transaction_metadata_history" FOR EACH ROW EXECUTE FUNCTION "oc_ledger"."reject_change"();
