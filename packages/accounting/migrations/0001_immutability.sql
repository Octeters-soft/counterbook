-- Database-enforced immutability for accounting records.
-- Append-only tables reject any UPDATE or DELETE.
CREATE FUNCTION "cb_accounting"."reject_change"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'cb_accounting.% is append-only', TG_TABLE_NAME USING ERRCODE = '55000';
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "posted_entry_append_only" BEFORE UPDATE OR DELETE ON "cb_accounting"."posted_entry" FOR EACH ROW EXECUTE FUNCTION "cb_accounting"."reject_change"();
--> statement-breakpoint
CREATE TRIGGER "posted_entry_ledger_link_append_only" BEFORE UPDATE OR DELETE ON "cb_accounting"."posted_entry_ledger_link" FOR EACH ROW EXECUTE FUNCTION "cb_accounting"."reject_change"();
--> statement-breakpoint
CREATE TRIGGER "fiscal_period_status_history_append_only" BEFORE UPDATE OR DELETE ON "cb_accounting"."fiscal_period_status_history" FOR EACH ROW EXECUTE FUNCTION "cb_accounting"."reject_change"();
--> statement-breakpoint
CREATE TRIGGER "settlement_append_only" BEFORE UPDATE OR DELETE ON "cb_accounting"."settlement" FOR EACH ROW EXECUTE FUNCTION "cb_accounting"."reject_change"();
--> statement-breakpoint
CREATE TRIGGER "cheque_history_append_only" BEFORE UPDATE OR DELETE ON "cb_accounting"."cheque_history" FOR EACH ROW EXECUTE FUNCTION "cb_accounting"."reject_change"();
--> statement-breakpoint
CREATE TRIGGER "guarantee_history_append_only" BEFORE UPDATE OR DELETE ON "cb_accounting"."guarantee_history" FOR EACH ROW EXECUTE FUNCTION "cb_accounting"."reject_change"();
--> statement-breakpoint
CREATE TRIGGER "year_end_close_append_only" BEFORE UPDATE OR DELETE ON "cb_accounting"."year_end_close" FOR EACH ROW EXECUTE FUNCTION "cb_accounting"."reject_change"();
--> statement-breakpoint
-- A journal is frozen once it leaves draft: only allowed status moves, no content changes.
CREATE FUNCTION "cb_accounting"."journal_frozen"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.status <> 'draft' THEN
      RAISE EXCEPTION 'cb_accounting.journal % is %', OLD.id, OLD.status USING ERRCODE = '55000';
    END IF;
    RETURN OLD;
  END IF;
  IF OLD.status IS DISTINCT FROM NEW.status AND NOT (
    (OLD.status = 'draft' AND NEW.status IN ('submitted', 'cancelled')) OR
    (OLD.status = 'submitted' AND NEW.status IN ('posted', 'draft', 'cancelled')) OR
    (OLD.status = 'posted' AND NEW.status = 'reversed')
  ) THEN
    RAISE EXCEPTION 'cb_accounting.journal % cannot change from % to %', OLD.id, OLD.status, NEW.status USING ERRCODE = '55000';
  END IF;
  IF OLD.status <> 'draft' AND (
    NEW.id, NEW.organization_id, NEW.kind, NEW.number, NEW.posting_date, NEW.currency,
    NEW.description, NEW.external_reference, NEW.dimensions, NEW.content_hash, NEW.created_by,
    NEW.custom_fields, NEW.created_at
  ) IS DISTINCT FROM (
    OLD.id, OLD.organization_id, OLD.kind, OLD.number, OLD.posting_date, OLD.currency,
    OLD.description, OLD.external_reference, OLD.dimensions, OLD.content_hash, OLD.created_by,
    OLD.custom_fields, OLD.created_at
  ) THEN
    RAISE EXCEPTION 'cb_accounting.journal % is %', OLD.id, OLD.status USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "journal_frozen" BEFORE UPDATE OR DELETE ON "cb_accounting"."journal" FOR EACH ROW EXECUTE FUNCTION "cb_accounting"."journal_frozen"();
--> statement-breakpoint
CREATE FUNCTION "cb_accounting"."journal_line_frozen"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  parent_status text;
BEGIN
  SELECT status INTO parent_status FROM "cb_accounting"."journal"
   WHERE id = CASE WHEN TG_OP = 'DELETE' THEN OLD.journal_id ELSE NEW.journal_id END;
  IF parent_status IS DISTINCT FROM 'draft' THEN
    RAISE EXCEPTION 'cb_accounting.journal_line of a % journal', parent_status USING ERRCODE = '55000';
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "journal_line_frozen" BEFORE INSERT OR UPDATE OR DELETE ON "cb_accounting"."journal_line" FOR EACH ROW EXECUTE FUNCTION "cb_accounting"."journal_line_frozen"();
--> statement-breakpoint
-- Invoices and payments are frozen once they leave draft: only the listed columns may change.
CREATE FUNCTION "cb_accounting"."document_frozen"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  mutable text[] := ARRAY['status', 'hold_reason', 'reversal_date', 'submitted_at', 'posted_at', 'updated_at', 'cheque_id'];
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.status <> 'draft' THEN
      RAISE EXCEPTION 'cb_accounting.% % is %', TG_TABLE_NAME, OLD.id, OLD.status USING ERRCODE = '55000';
    END IF;
    RETURN OLD;
  END IF;
  IF OLD.status IS DISTINCT FROM NEW.status AND NOT (
    (OLD.status = 'draft' AND NEW.status IN ('submitted', 'cancelled')) OR
    (OLD.status = 'submitted' AND NEW.status IN ('posted', 'draft', 'cancelled')) OR
    (OLD.status = 'posted' AND NEW.status = 'reversed')
  ) THEN
    RAISE EXCEPTION 'cb_accounting.% % cannot change from % to %', TG_TABLE_NAME, OLD.id, OLD.status, NEW.status USING ERRCODE = '55000';
  END IF;
  IF OLD.status <> 'draft' AND (to_jsonb(NEW) - mutable) IS DISTINCT FROM (to_jsonb(OLD) - mutable) THEN
    RAISE EXCEPTION 'cb_accounting.% % is %', TG_TABLE_NAME, OLD.id, OLD.status USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "invoice_frozen" BEFORE UPDATE OR DELETE ON "cb_accounting"."invoice" FOR EACH ROW EXECUTE FUNCTION "cb_accounting"."document_frozen"();
--> statement-breakpoint
CREATE TRIGGER "payment_frozen" BEFORE UPDATE OR DELETE ON "cb_accounting"."payment" FOR EACH ROW EXECUTE FUNCTION "cb_accounting"."document_frozen"();
--> statement-breakpoint
-- Lines of an invoice or payment can only change while their parent is a draft.
-- Arguments: the parent table, then the column that holds the parent id.
CREATE FUNCTION "cb_accounting"."document_part_frozen"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  parent_status text;
  parent_id text;
BEGIN
  IF TG_OP = 'DELETE' THEN
    parent_id := to_jsonb(OLD) ->> TG_ARGV[1];
  ELSE
    parent_id := to_jsonb(NEW) ->> TG_ARGV[1];
  END IF;
  EXECUTE format('SELECT status FROM "cb_accounting".%I WHERE id = $1::uuid', TG_ARGV[0])
    INTO parent_status USING parent_id;
  IF parent_status IS DISTINCT FROM 'draft' THEN
    RAISE EXCEPTION 'cb_accounting.% of a % %', TG_TABLE_NAME, parent_status, TG_ARGV[0] USING ERRCODE = '55000';
  END IF;
  IF TG_OP = 'UPDATE' AND (to_jsonb(OLD) ->> TG_ARGV[1]) IS DISTINCT FROM parent_id THEN
    EXECUTE format('SELECT status FROM "cb_accounting".%I WHERE id = $1::uuid', TG_ARGV[0])
      INTO parent_status USING to_jsonb(OLD) ->> TG_ARGV[1];
    IF parent_status IS DISTINCT FROM 'draft' THEN
      RAISE EXCEPTION 'cb_accounting.% of a % %', TG_TABLE_NAME, parent_status, TG_ARGV[0] USING ERRCODE = '55000';
    END IF;
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "invoice_line_frozen" BEFORE INSERT OR UPDATE OR DELETE ON "cb_accounting"."invoice_line" FOR EACH ROW EXECUTE FUNCTION "cb_accounting"."document_part_frozen"('invoice', 'document_id');
--> statement-breakpoint
CREATE TRIGGER "invoice_tax_line_frozen" BEFORE INSERT OR UPDATE OR DELETE ON "cb_accounting"."invoice_tax_line" FOR EACH ROW EXECUTE FUNCTION "cb_accounting"."document_part_frozen"('invoice', 'document_id');
--> statement-breakpoint
CREATE TRIGGER "invoice_withholding_line_frozen" BEFORE INSERT OR UPDATE OR DELETE ON "cb_accounting"."invoice_withholding_line" FOR EACH ROW EXECUTE FUNCTION "cb_accounting"."document_part_frozen"('invoice', 'document_id');
--> statement-breakpoint
CREATE TRIGGER "advance_recovery_line_frozen" BEFORE INSERT OR UPDATE OR DELETE ON "cb_accounting"."advance_recovery_line" FOR EACH ROW EXECUTE FUNCTION "cb_accounting"."document_part_frozen"('invoice', 'document_id');
--> statement-breakpoint
CREATE TRIGGER "payment_allocation_frozen" BEFORE INSERT OR UPDATE OR DELETE ON "cb_accounting"."payment_allocation" FOR EACH ROW EXECUTE FUNCTION "cb_accounting"."document_part_frozen"('payment', 'payment_id');
--> statement-breakpoint
CREATE TRIGGER "payment_withholding_line_frozen" BEFORE INSERT OR UPDATE OR DELETE ON "cb_accounting"."payment_withholding_line" FOR EACH ROW EXECUTE FUNCTION "cb_accounting"."document_part_frozen"('payment', 'payment_id');
--> statement-breakpoint
ALTER TABLE "cb_accounting"."invoice" ADD CONSTRAINT "invoice_balance_side_check" CHECK ("balance_side" IS NULL OR "balance_side" IN ('dr', 'cr'));
