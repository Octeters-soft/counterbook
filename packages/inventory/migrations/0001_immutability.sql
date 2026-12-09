-- Database-enforced immutability for inventory records.
-- A stock movement is frozen once it leaves draft. Posting a submitted movement may still set
-- its posted entry, posting time and backdated flag.
CREATE FUNCTION "cb_inventory"."movement_frozen"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  mutable text[] := ARRAY['status', 'hold_reason', 'version', 'updated_at'];
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.status <> 'draft' THEN
      RAISE EXCEPTION 'cb_inventory.movement % is %', OLD.id, OLD.status USING ERRCODE = '55000';
    END IF;
    RETURN OLD;
  END IF;
  IF OLD.status = 'submitted' THEN
    mutable := mutable || ARRAY['posted_entry_id', 'posted_at', 'is_backdated'];
  END IF;
  IF OLD.status <> 'draft' AND (to_jsonb(NEW) - mutable) IS DISTINCT FROM (to_jsonb(OLD) - mutable) THEN
    RAISE EXCEPTION 'cb_inventory.movement % is %', OLD.id, OLD.status USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "movement_frozen" BEFORE UPDATE OR DELETE ON "cb_inventory"."movement" FOR EACH ROW EXECUTE FUNCTION "cb_inventory"."movement_frozen"();
--> statement-breakpoint
CREATE FUNCTION "cb_inventory"."movement_line_frozen"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  parent_status text;
BEGIN
  SELECT status INTO parent_status FROM "cb_inventory"."movement"
    WHERE id = CASE WHEN TG_OP = 'DELETE' THEN OLD.movement_id ELSE NEW.movement_id END;
  IF parent_status = 'draft' OR (TG_OP = 'DELETE' AND parent_status IS NULL) THEN
    IF TG_OP = 'DELETE' THEN
      RETURN OLD;
    END IF;
    RETURN NEW;
  END IF;
  -- Posting a submitted movement writes each line's value once.
  IF TG_OP = 'UPDATE' AND parent_status = 'submitted' AND OLD.value IS NULL
    AND (to_jsonb(NEW) - 'value') IS NOT DISTINCT FROM (to_jsonb(OLD) - 'value') THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'cb_inventory.movement_line of a % movement', parent_status USING ERRCODE = '55000';
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "movement_line_frozen" BEFORE INSERT OR UPDATE OR DELETE ON "cb_inventory"."movement_line" FOR EACH ROW EXECUTE FUNCTION "cb_inventory"."movement_line_frozen"();
--> statement-breakpoint
-- FIFO cost layers, backdated cost adjustments and valuation-method records are history
-- (ADR 0030 §6, §10.3): rows are added, never changed or removed.
CREATE FUNCTION "cb_inventory"."append_only"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'cb_inventory.% is append-only', TG_TABLE_NAME USING ERRCODE = '55000';
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "fifo_cost_layer_append_only" BEFORE UPDATE OR DELETE ON "cb_inventory"."fifo_cost_layer" FOR EACH ROW EXECUTE FUNCTION "cb_inventory"."append_only"();
--> statement-breakpoint
CREATE TRIGGER "backdated_cost_adjustment_append_only" BEFORE UPDATE OR DELETE ON "cb_inventory"."backdated_cost_adjustment" FOR EACH ROW EXECUTE FUNCTION "cb_inventory"."append_only"();
--> statement-breakpoint
CREATE TRIGGER "item_valuation_method_append_only" BEFORE UPDATE OR DELETE ON "cb_inventory"."item_valuation_method" FOR EACH ROW EXECUTE FUNCTION "cb_inventory"."append_only"();
