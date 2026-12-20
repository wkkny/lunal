ALTER TABLE "Environment" ADD COLUMN "githubAccess" JSONB;

-- Distinguish standalone tasks from tasks detached by ON DELETE SET NULL.
ALTER TABLE "Task" ADD COLUMN "standaloneRepo" BOOLEAN NOT NULL DEFAULT false;
UPDATE "Task" SET "standaloneRepo" = true WHERE "environmentId" IS NULL;
