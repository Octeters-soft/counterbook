-- Approved versions are history (ADR 0030 §12): rows are added, never changed or removed.
CREATE FUNCTION "oc_budget"."append_only"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'oc_budget.% is append-only', TG_TABLE_NAME USING ERRCODE = '55000';
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "budget_version_append_only" BEFORE UPDATE OR DELETE ON "oc_budget"."budget_version" FOR EACH ROW EXECUTE FUNCTION "oc_budget"."append_only"();
