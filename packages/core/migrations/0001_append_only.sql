-- Personal-data erasure records are insert-only.
CREATE FUNCTION "oc_core"."reject_erasure_change"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'oc_core.personal_data_erasure is insert-only' USING ERRCODE = '55000';
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "personal_data_erasure_insert_only" BEFORE UPDATE OR DELETE ON "oc_core"."personal_data_erasure" FOR EACH ROW EXECUTE FUNCTION "oc_core"."reject_erasure_change"();
