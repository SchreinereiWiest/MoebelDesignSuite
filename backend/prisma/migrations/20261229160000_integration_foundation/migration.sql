BEGIN;

-- CreateEnum
CREATE TYPE "ServiceMode" AS ENUM ('MACHINE', 'DELEGATED');

-- CreateEnum
CREATE TYPE "AssetScope" AS ENUM ('TENANT', 'PERSONAL', 'PROJECT', 'STAGING', 'SHARED');

-- CreateEnum
CREATE TYPE "AssetDataClass" AS ENUM ('UNKNOWN', 'PUBLIC', 'INTERNAL', 'PERSONAL', 'CONFIDENTIAL', 'RESTRICTED', 'SECRET');

-- CreateEnum
CREATE TYPE "AssetSource" AS ENUM ('LEGACY', 'UPLOAD', 'BACKUP');

-- AlterTable
ALTER TABLE "images" ADD COLUMN     "analysis_allowed" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "asset_scope" "AssetScope" NOT NULL DEFAULT 'TENANT',
ADD COLUMN     "data_class" "AssetDataClass" NOT NULL DEFAULT 'UNKNOWN',
ADD COLUMN     "display_allowed" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN     "export_allowed" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "policy_revision" INTEGER NOT NULL DEFAULT 1,
ADD COLUMN     "project_id" UUID,
ADD COLUMN     "rights_evidence" VARCHAR(500),
ADD COLUMN     "source" "AssetSource" NOT NULL DEFAULT 'LEGACY',
ADD COLUMN     "source_ref" VARCHAR(240);

ALTER TABLE "image_variants" ADD COLUMN "source_content_hash" VARCHAR(64);

-- CreateTable
CREATE TABLE "service_accounts" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "tenant_name" TEXT NOT NULL,
    "tenant_slug" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "purpose" TEXT NOT NULL,
    "mode" "ServiceMode" NOT NULL,
    "audience" TEXT NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT false,
    "scopes" TEXT[],
    "grant_version" INTEGER NOT NULL DEFAULT 1,
    "policy_version" INTEGER NOT NULL DEFAULT 1,
    "rate_limit" INTEGER NOT NULL,
    "issuer" TEXT,
    "public_key" TEXT,
    "key_id" TEXT,
    "created_by" UUID NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "service_accounts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "api_tokens" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "account_id" UUID NOT NULL,
    "label" TEXT NOT NULL,
    "prefix" TEXT NOT NULL,
    "verifier" CHAR(64) NOT NULL,
    "scopes" TEXT[],
    "rate_limit" INTEGER NOT NULL,
    "grant_version" INTEGER NOT NULL DEFAULT 1,
    "policy_version" INTEGER NOT NULL DEFAULT 1,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "revoked_at" TIMESTAMP(3),
    "rotated_at" TIMESTAMP(3),
    "last_used_at" TIMESTAMP(3),
    "last_verified_at" TIMESTAMP(3),
    "created_by" UUID NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "api_tokens_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "service_bindings" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "account_id" UUID NOT NULL,
    "issuer" TEXT NOT NULL,
    "subject" TEXT NOT NULL,
    "user_id" UUID NOT NULL,
    "created_by" UUID NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "revoked_at" TIMESTAMP(3),

    CONSTRAINT "service_bindings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "service_nonces" (
    "account_id" UUID NOT NULL,
    "nonce" TEXT NOT NULL,
    "expires_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "service_nonces_pkey" PRIMARY KEY ("account_id","nonce")
);

-- CreateTable
CREATE TABLE "service_run_cancellations" (
    "tenant_id" UUID NOT NULL,
    "account_id" UUID NOT NULL,
    "binding_id" UUID NOT NULL,
    "run_id" UUID NOT NULL,
    "expires_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "service_run_cancellations_pkey" PRIMARY KEY ("tenant_id","account_id","binding_id","run_id")
);

-- CreateTable
CREATE TABLE "integration_counters" (
    "key" TEXT NOT NULL,
    "count" INTEGER NOT NULL,
    "expires_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "integration_counters_pkey" PRIMARY KEY ("key")
);

-- CreateTable
CREATE TABLE "integration_audit" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "account_id" UUID,
    "token_id" UUID,
    "actor_id" UUID,
    "approver_id" UUID,
    "resource_id" UUID,
    "run_id" UUID,
    "job_id" UUID,
    "request_id" UUID NOT NULL,
    "operation" TEXT NOT NULL,
    "result" TEXT NOT NULL,
    "reason" TEXT,
    "policy_version" INTEGER NOT NULL DEFAULT 1,
    "schema_version" TEXT NOT NULL DEFAULT '1.0',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "integration_audit_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "integration_settings" (
    "tenant_id" UUID NOT NULL,
    "ai_enabled" BOOLEAN NOT NULL DEFAULT false,
    "pause_new_jobs" BOOLEAN NOT NULL DEFAULT true,
    "max_batch_images" INTEGER NOT NULL DEFAULT 100,
    "max_active_jobs" INTEGER NOT NULL DEFAULT 1,

    CONSTRAINT "integration_settings_pkey" PRIMARY KEY ("tenant_id")
);

-- CreateTable
CREATE TABLE "asset_projects" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "created_by" UUID NOT NULL,
    "archived" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "asset_projects_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "asset_project_grants" (
    "tenant_id" UUID NOT NULL,
    "project_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "can_manage" BOOLEAN NOT NULL DEFAULT false,
    "granted_by" UUID NOT NULL,

    CONSTRAINT "asset_project_grants_pkey" PRIMARY KEY ("tenant_id","project_id","user_id")
);

-- CreateIndex
CREATE INDEX "service_accounts_tenant_id_created_at_id_idx" ON "service_accounts"("tenant_id", "created_at", "id");

-- CreateIndex
CREATE UNIQUE INDEX "service_accounts_tenant_id_id_key" ON "service_accounts"("tenant_id", "id");

-- CreateIndex
CREATE INDEX "api_tokens_tenant_id_account_id_created_at_id_idx" ON "api_tokens"("tenant_id", "account_id", "created_at", "id");

-- CreateIndex
CREATE UNIQUE INDEX "api_tokens_tenant_id_id_key" ON "api_tokens"("tenant_id", "id");

-- CreateIndex
CREATE INDEX "service_bindings_tenant_id_account_id_created_at_id_idx" ON "service_bindings"("tenant_id", "account_id", "created_at", "id");

-- CreateIndex
CREATE UNIQUE INDEX "service_bindings_tenant_id_account_id_issuer_subject_key" ON "service_bindings"("tenant_id", "account_id", "issuer", "subject");

-- CreateIndex
CREATE INDEX "service_nonces_expires_at_idx" ON "service_nonces"("expires_at");

-- CreateIndex
CREATE INDEX "service_run_cancellations_expires_at_idx" ON "service_run_cancellations"("expires_at");

-- CreateIndex
CREATE INDEX "integration_counters_expires_at_idx" ON "integration_counters"("expires_at");

-- CreateIndex
CREATE INDEX "integration_audit_tenant_id_created_at_id_idx" ON "integration_audit"("tenant_id", "created_at", "id");

-- CreateIndex
CREATE INDEX "integration_audit_created_at_idx" ON "integration_audit"("created_at");

-- CreateIndex
CREATE UNIQUE INDEX "asset_projects_tenant_id_id_key" ON "asset_projects"("tenant_id", "id");

-- CreateIndex
CREATE INDEX "images_owner_tenant_id_asset_scope_project_id_idx" ON "images"("owner_tenant_id", "asset_scope", "project_id");

-- AddForeignKey
ALTER TABLE "images" ADD CONSTRAINT "images_owner_tenant_id_project_id_fkey" FOREIGN KEY ("owner_tenant_id", "project_id") REFERENCES "asset_projects"("tenant_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "api_tokens" ADD CONSTRAINT "api_tokens_tenant_id_account_id_fkey" FOREIGN KEY ("tenant_id", "account_id") REFERENCES "service_accounts"("tenant_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "service_bindings" ADD CONSTRAINT "service_bindings_tenant_id_account_id_fkey" FOREIGN KEY ("tenant_id", "account_id") REFERENCES "service_accounts"("tenant_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "asset_project_grants" ADD CONSTRAINT "asset_project_grants_tenant_id_project_id_fkey" FOREIGN KEY ("tenant_id", "project_id") REFERENCES "asset_projects"("tenant_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Preserve previously confirmed sharing for display. Legacy classifications and
-- rights for processing or export remain unknown until reviewed by a person.
UPDATE "images" SET "asset_scope" = 'SHARED'
WHERE "visibility" IN ('RESTRICTED', 'PUBLIC')
  AND "rights_confirmed_at" IS NOT NULL AND "rights_confirmed_by" IS NOT NULL;

ALTER TABLE "images" ADD CONSTRAINT "images_asset_scope_check" CHECK (
  ("asset_scope" = 'PROJECT') = ("project_id" IS NOT NULL)
  AND ("asset_scope" <> 'PROJECT' OR "owner_tenant_id" IS NOT NULL)
  AND ("asset_scope" <> 'PERSONAL' OR ("owner_user_id" IS NOT NULL AND "owner_tenant_id" IS NOT NULL))
  AND ("asset_scope" NOT IN ('PROJECT', 'PERSONAL', 'STAGING') OR "visibility" = 'PRIVATE')
  AND ("asset_scope" <> 'SHARED' OR "visibility" IN ('RESTRICTED', 'PUBLIC'))
  AND ("data_class" IN ('UNKNOWN', 'INTERNAL', 'PUBLIC') OR "asset_scope" IN ('PROJECT', 'PERSONAL', 'STAGING'))
  AND ("policy_revision" = 1 OR "visibility" <> 'PUBLIC' OR "data_class" = 'PUBLIC')
  AND (NOT "analysis_allowed" OR ("data_class" NOT IN ('UNKNOWN', 'SECRET') AND "rights_confirmed_by" IS NOT NULL))
  AND (NOT "export_allowed" OR ("data_class" IN ('PUBLIC', 'INTERNAL')
    AND "asset_scope" IN ('TENANT', 'SHARED') AND "rights_confirmed_by" IS NOT NULL))
);

COMMIT;
