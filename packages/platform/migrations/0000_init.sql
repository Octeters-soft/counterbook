CREATE SCHEMA "oc_platform";
--> statement-breakpoint
CREATE TABLE "oc_platform"."api_client" (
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
CREATE TABLE "oc_platform"."approval_delegation" (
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
	CONSTRAINT "approval_delegation_range" CHECK ("oc_platform"."approval_delegation"."starts_at" < "oc_platform"."approval_delegation"."ends_at"),
	CONSTRAINT "approval_delegation_self" CHECK ("oc_platform"."approval_delegation"."from_user_id" <> "oc_platform"."approval_delegation"."to_user_id")
);
--> statement-breakpoint
CREATE TABLE "oc_platform"."approval_history" (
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
CREATE TABLE "oc_platform"."approval_request" (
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
CREATE TABLE "oc_platform"."approval_rule" (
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
CREATE TABLE "oc_platform"."approval_task" (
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
CREATE TABLE "oc_platform"."organization_member" (
	"organization_id" text NOT NULL,
	"user_id" text NOT NULL,
	"is_owner" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" jsonb NOT NULL,
	CONSTRAINT "organization_member_organization_id_user_id_pk" PRIMARY KEY("organization_id","user_id")
);
--> statement-breakpoint
CREATE TABLE "oc_platform"."role" (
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
CREATE TABLE "oc_platform"."role_assignment" (
	"id" uuid PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"user_id" text,
	"client_id" uuid,
	"role_id" uuid NOT NULL,
	"scope_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" jsonb NOT NULL,
	CONSTRAINT "role_assignment_one_holder" CHECK (("oc_platform"."role_assignment"."user_id" IS NULL) <> ("oc_platform"."role_assignment"."client_id" IS NULL))
);
--> statement-breakpoint
CREATE TABLE "oc_platform"."scope" (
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
CREATE TABLE "oc_platform"."scope_hierarchy" (
	"organization_id" text NOT NULL,
	"ancestor_id" uuid NOT NULL,
	"descendant_id" uuid NOT NULL,
	"depth" integer NOT NULL,
	CONSTRAINT "scope_hierarchy_ancestor_id_descendant_id_pk" PRIMARY KEY("ancestor_id","descendant_id")
);
--> statement-breakpoint
CREATE UNIQUE INDEX "api_client_prefix" ON "oc_platform"."api_client" USING btree ("key_prefix");
--> statement-breakpoint
CREATE UNIQUE INDEX "api_client_org_id" ON "oc_platform"."api_client" USING btree ("organization_id","id");
--> statement-breakpoint
CREATE INDEX "approval_delegation_from" ON "oc_platform"."approval_delegation" USING btree ("organization_id","from_user_id");
--> statement-breakpoint
CREATE INDEX "approval_history_request" ON "oc_platform"."approval_history" USING btree ("organization_id","request_id");
--> statement-breakpoint
CREATE UNIQUE INDEX "approval_request_org_id" ON "oc_platform"."approval_request" USING btree ("organization_id","id");
--> statement-breakpoint
CREATE UNIQUE INDEX "approval_request_open" ON "oc_platform"."approval_request" USING btree ("organization_id","document_type","document_id") WHERE "oc_platform"."approval_request"."status" = 'open';
--> statement-breakpoint
CREATE INDEX "approval_request_document" ON "oc_platform"."approval_request" USING btree ("organization_id","document_type","document_id");
--> statement-breakpoint
CREATE UNIQUE INDEX "approval_rule_org_id" ON "oc_platform"."approval_rule" USING btree ("organization_id","id");
--> statement-breakpoint
CREATE UNIQUE INDEX "approval_rule_priority" ON "oc_platform"."approval_rule" USING btree ("organization_id","document_type","priority") WHERE "oc_platform"."approval_rule"."active";
--> statement-breakpoint
CREATE INDEX "approval_rule_type" ON "oc_platform"."approval_rule" USING btree ("organization_id","document_type");
--> statement-breakpoint
CREATE UNIQUE INDEX "approval_task_org_id" ON "oc_platform"."approval_task" USING btree ("organization_id","id");
--> statement-breakpoint
CREATE INDEX "approval_task_request" ON "oc_platform"."approval_task" USING btree ("organization_id","request_id");
--> statement-breakpoint
CREATE INDEX "approval_task_assignee" ON "oc_platform"."approval_task" USING btree ("organization_id","assignee_user_id") WHERE "oc_platform"."approval_task"."status" = 'open';
--> statement-breakpoint
CREATE INDEX "approval_task_due" ON "oc_platform"."approval_task" USING btree ("due_at") WHERE "oc_platform"."approval_task"."status" = 'open' AND "oc_platform"."approval_task"."due_at" IS NOT NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX "organization_member_one_owner" ON "oc_platform"."organization_member" USING btree ("organization_id") WHERE "oc_platform"."organization_member"."is_owner";
--> statement-breakpoint
CREATE INDEX "organization_member_user" ON "oc_platform"."organization_member" USING btree ("user_id");
--> statement-breakpoint
CREATE UNIQUE INDEX "role_key" ON "oc_platform"."role" USING btree ("organization_id","key");
--> statement-breakpoint
CREATE UNIQUE INDEX "role_org_id" ON "oc_platform"."role" USING btree ("organization_id","id");
--> statement-breakpoint
CREATE UNIQUE INDEX "role_assignment_client_unique" ON "oc_platform"."role_assignment" USING btree ("organization_id","client_id","role_id","scope_id") WHERE "oc_platform"."role_assignment"."client_id" IS NOT NULL AND "oc_platform"."role_assignment"."scope_id" IS NOT NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX "role_assignment_client_unique_org_wide" ON "oc_platform"."role_assignment" USING btree ("organization_id","client_id","role_id") WHERE "oc_platform"."role_assignment"."client_id" IS NOT NULL AND "oc_platform"."role_assignment"."scope_id" IS NULL;
--> statement-breakpoint
CREATE INDEX "role_assignment_client" ON "oc_platform"."role_assignment" USING btree ("organization_id","client_id");
--> statement-breakpoint
CREATE UNIQUE INDEX "role_assignment_unique" ON "oc_platform"."role_assignment" USING btree ("organization_id","user_id","role_id","scope_id") WHERE "oc_platform"."role_assignment"."scope_id" IS NOT NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX "role_assignment_unique_org_wide" ON "oc_platform"."role_assignment" USING btree ("organization_id","user_id","role_id") WHERE "oc_platform"."role_assignment"."scope_id" IS NULL;
--> statement-breakpoint
CREATE INDEX "role_assignment_user" ON "oc_platform"."role_assignment" USING btree ("organization_id","user_id");
--> statement-breakpoint
CREATE INDEX "role_assignment_role" ON "oc_platform"."role_assignment" USING btree ("organization_id","role_id");
--> statement-breakpoint
CREATE UNIQUE INDEX "scope_code" ON "oc_platform"."scope" USING btree ("organization_id","type","code");
--> statement-breakpoint
CREATE UNIQUE INDEX "scope_org_id" ON "oc_platform"."scope" USING btree ("organization_id","id");
--> statement-breakpoint
CREATE INDEX "scope_parent" ON "oc_platform"."scope" USING btree ("organization_id","parent_id");
--> statement-breakpoint
CREATE INDEX "scope_hierarchy_descendant" ON "oc_platform"."scope_hierarchy" USING btree ("descendant_id");
--> statement-breakpoint
ALTER TABLE "oc_platform"."approval_delegation" ADD CONSTRAINT "approval_delegation_scope_fk" FOREIGN KEY ("organization_id","scope_id") REFERENCES "oc_platform"."scope"("organization_id","id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "oc_platform"."approval_history" ADD CONSTRAINT "approval_history_request_fk" FOREIGN KEY ("organization_id","request_id") REFERENCES "oc_platform"."approval_request"("organization_id","id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "oc_platform"."approval_request" ADD CONSTRAINT "approval_request_rule_fk" FOREIGN KEY ("organization_id","rule_id") REFERENCES "oc_platform"."approval_rule"("organization_id","id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "oc_platform"."approval_task" ADD CONSTRAINT "approval_task_request_fk" FOREIGN KEY ("organization_id","request_id") REFERENCES "oc_platform"."approval_request"("organization_id","id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "oc_platform"."role_assignment" ADD CONSTRAINT "role_assignment_role_fk" FOREIGN KEY ("organization_id","role_id") REFERENCES "oc_platform"."role"("organization_id","id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "oc_platform"."role_assignment" ADD CONSTRAINT "role_assignment_scope_fk" FOREIGN KEY ("organization_id","scope_id") REFERENCES "oc_platform"."scope"("organization_id","id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "oc_platform"."role_assignment" ADD CONSTRAINT "role_assignment_client_fk" FOREIGN KEY ("organization_id","client_id") REFERENCES "oc_platform"."api_client"("organization_id","id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "oc_platform"."scope" ADD CONSTRAINT "scope_parent_fk" FOREIGN KEY ("organization_id","parent_id") REFERENCES "oc_platform"."scope"("organization_id","id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "oc_platform"."scope_hierarchy" ADD CONSTRAINT "scope_hierarchy_ancestor_fk" FOREIGN KEY ("organization_id","ancestor_id") REFERENCES "oc_platform"."scope"("organization_id","id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "oc_platform"."scope_hierarchy" ADD CONSTRAINT "scope_hierarchy_descendant_fk" FOREIGN KEY ("organization_id","descendant_id") REFERENCES "oc_platform"."scope"("organization_id","id") ON DELETE no action ON UPDATE no action;
