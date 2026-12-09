CREATE SCHEMA "cb_platform";
--> statement-breakpoint
CREATE TABLE "cb_platform"."api_client" (
	"id" uuid PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"name" text NOT NULL,
	"key_prefix" text NOT NULL,
	"key_hash" text NOT NULL,
	"expires_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	"rotated_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE "cb_platform"."approval_delegation" (
	"id" uuid PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"from_user_id" text NOT NULL,
	"to_user_id" text NOT NULL,
	"starts_at" timestamp with time zone NOT NULL,
	"ends_at" timestamp with time zone NOT NULL,
	"document_types" text[],
	"scope_id" uuid,
	"revoked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" jsonb NOT NULL,
	CONSTRAINT "approval_delegation_range" CHECK ("cb_platform"."approval_delegation"."starts_at" < "cb_platform"."approval_delegation"."ends_at"),
	CONSTRAINT "approval_delegation_self" CHECK ("cb_platform"."approval_delegation"."from_user_id" <> "cb_platform"."approval_delegation"."to_user_id")
);
--> statement-breakpoint
CREATE TABLE "cb_platform"."approval_history" (
	"id" uuid PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"request_id" uuid NOT NULL,
	"task_id" uuid,
	"kind" text NOT NULL,
	"actor" jsonb NOT NULL,
	"stage" integer,
	"comment" text,
	"data" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "cb_platform"."approval_request" (
	"id" uuid PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"document_type" text NOT NULL,
	"document_id" text NOT NULL,
	"rule_id" uuid NOT NULL,
	"rule_snapshot" jsonb NOT NULL,
	"subject" jsonb NOT NULL,
	"requested_by" jsonb NOT NULL,
	"excluded_users" text[] NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"current_stage" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"decided_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "cb_platform"."approval_rule" (
	"id" uuid PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"document_type" text NOT NULL,
	"name" text NOT NULL,
	"priority" integer NOT NULL,
	"condition" jsonb,
	"stages" jsonb NOT NULL,
	"allow_self_approval" boolean DEFAULT false NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"effective_from" text,
	"effective_to" text,
	"row_version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" jsonb NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "cb_platform"."approval_task" (
	"id" uuid PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"request_id" uuid NOT NULL,
	"stage" integer NOT NULL,
	"step" integer NOT NULL,
	"assignee_user_id" text NOT NULL,
	"delegated_from" text,
	"status" text DEFAULT 'open' NOT NULL,
	"due_at" timestamp with time zone,
	"escalated" boolean DEFAULT false NOT NULL,
	"overdue_notified_at" timestamp with time zone,
	"comment" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"decided_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "cb_platform"."organization_member" (
	"organization_id" text NOT NULL,
	"user_id" text NOT NULL,
	"is_owner" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" jsonb NOT NULL,
	CONSTRAINT "organization_member_organization_id_user_id_pk" PRIMARY KEY("organization_id","user_id")
);
--> statement-breakpoint
CREATE TABLE "cb_platform"."role" (
	"id" uuid PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"key" text NOT NULL,
	"name" text NOT NULL,
	"description" text,
	"permissions" text[] NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "cb_platform"."role_assignment" (
	"id" uuid PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"user_id" text,
	"client_id" uuid,
	"role_id" uuid NOT NULL,
	"scope_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" jsonb NOT NULL,
	CONSTRAINT "role_assignment_one_holder" CHECK (("cb_platform"."role_assignment"."user_id" IS NULL) <> ("cb_platform"."role_assignment"."client_id" IS NULL))
);
--> statement-breakpoint
CREATE TABLE "cb_platform"."scope" (
	"id" uuid PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"type" text NOT NULL,
	"code" text NOT NULL,
	"name" text NOT NULL,
	"parent_id" uuid,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "cb_platform"."scope_hierarchy" (
	"organization_id" text NOT NULL,
	"ancestor_id" uuid NOT NULL,
	"descendant_id" uuid NOT NULL,
	"depth" integer NOT NULL,
	CONSTRAINT "scope_hierarchy_ancestor_id_descendant_id_pk" PRIMARY KEY("ancestor_id","descendant_id")
);
--> statement-breakpoint
CREATE UNIQUE INDEX "api_client_prefix" ON "cb_platform"."api_client" USING btree ("key_prefix");
--> statement-breakpoint
CREATE UNIQUE INDEX "api_client_org_id" ON "cb_platform"."api_client" USING btree ("organization_id","id");
--> statement-breakpoint
CREATE INDEX "approval_delegation_from" ON "cb_platform"."approval_delegation" USING btree ("organization_id","from_user_id");
--> statement-breakpoint
CREATE INDEX "approval_history_request" ON "cb_platform"."approval_history" USING btree ("organization_id","request_id");
--> statement-breakpoint
CREATE UNIQUE INDEX "approval_request_org_id" ON "cb_platform"."approval_request" USING btree ("organization_id","id");
--> statement-breakpoint
CREATE UNIQUE INDEX "approval_request_open" ON "cb_platform"."approval_request" USING btree ("organization_id","document_type","document_id") WHERE "cb_platform"."approval_request"."status" = 'open';
--> statement-breakpoint
CREATE INDEX "approval_request_document" ON "cb_platform"."approval_request" USING btree ("organization_id","document_type","document_id");
--> statement-breakpoint
CREATE UNIQUE INDEX "approval_rule_org_id" ON "cb_platform"."approval_rule" USING btree ("organization_id","id");
--> statement-breakpoint
CREATE UNIQUE INDEX "approval_rule_priority" ON "cb_platform"."approval_rule" USING btree ("organization_id","document_type","priority") WHERE "cb_platform"."approval_rule"."active";
--> statement-breakpoint
CREATE INDEX "approval_rule_type" ON "cb_platform"."approval_rule" USING btree ("organization_id","document_type");
--> statement-breakpoint
CREATE UNIQUE INDEX "approval_task_org_id" ON "cb_platform"."approval_task" USING btree ("organization_id","id");
--> statement-breakpoint
CREATE INDEX "approval_task_request" ON "cb_platform"."approval_task" USING btree ("organization_id","request_id");
--> statement-breakpoint
CREATE INDEX "approval_task_assignee" ON "cb_platform"."approval_task" USING btree ("organization_id","assignee_user_id") WHERE "cb_platform"."approval_task"."status" = 'open';
--> statement-breakpoint
CREATE INDEX "approval_task_due" ON "cb_platform"."approval_task" USING btree ("due_at") WHERE "cb_platform"."approval_task"."status" = 'open' AND "cb_platform"."approval_task"."due_at" IS NOT NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX "organization_member_one_owner" ON "cb_platform"."organization_member" USING btree ("organization_id") WHERE "cb_platform"."organization_member"."is_owner";
--> statement-breakpoint
CREATE INDEX "organization_member_user" ON "cb_platform"."organization_member" USING btree ("user_id");
--> statement-breakpoint
CREATE UNIQUE INDEX "role_key" ON "cb_platform"."role" USING btree ("organization_id","key");
--> statement-breakpoint
CREATE UNIQUE INDEX "role_org_id" ON "cb_platform"."role" USING btree ("organization_id","id");
--> statement-breakpoint
CREATE UNIQUE INDEX "role_assignment_client_unique" ON "cb_platform"."role_assignment" USING btree ("organization_id","client_id","role_id","scope_id") WHERE "cb_platform"."role_assignment"."client_id" IS NOT NULL AND "cb_platform"."role_assignment"."scope_id" IS NOT NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX "role_assignment_client_unique_org_wide" ON "cb_platform"."role_assignment" USING btree ("organization_id","client_id","role_id") WHERE "cb_platform"."role_assignment"."client_id" IS NOT NULL AND "cb_platform"."role_assignment"."scope_id" IS NULL;
--> statement-breakpoint
CREATE INDEX "role_assignment_client" ON "cb_platform"."role_assignment" USING btree ("organization_id","client_id");
--> statement-breakpoint
CREATE UNIQUE INDEX "role_assignment_unique" ON "cb_platform"."role_assignment" USING btree ("organization_id","user_id","role_id","scope_id") WHERE "cb_platform"."role_assignment"."scope_id" IS NOT NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX "role_assignment_unique_org_wide" ON "cb_platform"."role_assignment" USING btree ("organization_id","user_id","role_id") WHERE "cb_platform"."role_assignment"."scope_id" IS NULL;
--> statement-breakpoint
CREATE INDEX "role_assignment_user" ON "cb_platform"."role_assignment" USING btree ("organization_id","user_id");
--> statement-breakpoint
CREATE INDEX "role_assignment_role" ON "cb_platform"."role_assignment" USING btree ("organization_id","role_id");
--> statement-breakpoint
CREATE UNIQUE INDEX "scope_code" ON "cb_platform"."scope" USING btree ("organization_id","type","code");
--> statement-breakpoint
CREATE UNIQUE INDEX "scope_org_id" ON "cb_platform"."scope" USING btree ("organization_id","id");
--> statement-breakpoint
CREATE INDEX "scope_parent" ON "cb_platform"."scope" USING btree ("organization_id","parent_id");
--> statement-breakpoint
CREATE INDEX "scope_hierarchy_descendant" ON "cb_platform"."scope_hierarchy" USING btree ("descendant_id");
--> statement-breakpoint
ALTER TABLE "cb_platform"."approval_delegation" ADD CONSTRAINT "approval_delegation_scope_fk" FOREIGN KEY ("organization_id","scope_id") REFERENCES "cb_platform"."scope"("organization_id","id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "cb_platform"."approval_history" ADD CONSTRAINT "approval_history_request_fk" FOREIGN KEY ("organization_id","request_id") REFERENCES "cb_platform"."approval_request"("organization_id","id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "cb_platform"."approval_request" ADD CONSTRAINT "approval_request_rule_fk" FOREIGN KEY ("organization_id","rule_id") REFERENCES "cb_platform"."approval_rule"("organization_id","id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "cb_platform"."approval_task" ADD CONSTRAINT "approval_task_request_fk" FOREIGN KEY ("organization_id","request_id") REFERENCES "cb_platform"."approval_request"("organization_id","id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "cb_platform"."role_assignment" ADD CONSTRAINT "role_assignment_role_fk" FOREIGN KEY ("organization_id","role_id") REFERENCES "cb_platform"."role"("organization_id","id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "cb_platform"."role_assignment" ADD CONSTRAINT "role_assignment_scope_fk" FOREIGN KEY ("organization_id","scope_id") REFERENCES "cb_platform"."scope"("organization_id","id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "cb_platform"."role_assignment" ADD CONSTRAINT "role_assignment_client_fk" FOREIGN KEY ("organization_id","client_id") REFERENCES "cb_platform"."api_client"("organization_id","id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "cb_platform"."scope" ADD CONSTRAINT "scope_parent_fk" FOREIGN KEY ("organization_id","parent_id") REFERENCES "cb_platform"."scope"("organization_id","id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "cb_platform"."scope_hierarchy" ADD CONSTRAINT "scope_hierarchy_ancestor_fk" FOREIGN KEY ("organization_id","ancestor_id") REFERENCES "cb_platform"."scope"("organization_id","id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "cb_platform"."scope_hierarchy" ADD CONSTRAINT "scope_hierarchy_descendant_fk" FOREIGN KEY ("organization_id","descendant_id") REFERENCES "cb_platform"."scope"("organization_id","id") ON DELETE no action ON UPDATE no action;
