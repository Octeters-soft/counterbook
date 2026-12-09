-- Approval history is append-only: the database rejects any UPDATE or DELETE.
CREATE FUNCTION "cb_platform"."reject_change"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'cb_platform.% is append-only', TG_TABLE_NAME USING ERRCODE = '55000';
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "approval_history_append_only" BEFORE UPDATE OR DELETE ON "cb_platform"."approval_history" FOR EACH ROW EXECUTE FUNCTION "cb_platform"."reject_change"();
