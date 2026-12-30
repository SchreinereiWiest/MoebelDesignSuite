-- AlterTable
ALTER TABLE "tag_proposals" ADD COLUMN     "touched_at" TIMESTAMP(3) NOT NULL;

-- CreateTable
CREATE TABLE "service_pairings" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "audience" TEXT NOT NULL,
    "peer" TEXT NOT NULL,
    "account_id" UUID,
    "scopes" TEXT[],
    "project_ids" UUID[],
    "created_by" UUID,
    "revoked_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "activated_at" TIMESTAMP(3),

    CONSTRAINT "service_pairings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "pairing_exchanges" (
    "id" UUID NOT NULL,
    "pairing_id" UUID NOT NULL,
    "proof_hash" CHAR(64) NOT NULL,
    "nonce" TEXT NOT NULL,
    "peer_cert" CHAR(64) NOT NULL,
    "csr" TEXT NOT NULL,
    "fingerprint" CHAR(64) NOT NULL,
    "delegation" TEXT,
    "parent_token" UUID,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "consumed_at" TIMESTAMP(3),

    CONSTRAINT "pairing_exchanges_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "pairing_credentials" (
    "token_id" UUID NOT NULL,
    "pairing_id" UUID NOT NULL,
    "fingerprint" CHAR(64) NOT NULL,
    "delegation" TEXT,
    "generation" INTEGER NOT NULL,
    "expires_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "pairing_credentials_pkey" PRIMARY KEY ("token_id")
);

-- CreateTable
CREATE TABLE "compute_pairings" (
    "tenant_id" UUID NOT NULL,
    "id" UUID NOT NULL,
    "tenant_name" TEXT NOT NULL,
    "tenant_slug" TEXT NOT NULL,
    "revision" INTEGER NOT NULL DEFAULT 1,
    "generation" INTEGER NOT NULL DEFAULT 0,
    "actor_id" UUID NOT NULL,
    "project_id" UUID NOT NULL,
    "scopes" TEXT[],
    "status" TEXT NOT NULL,
    "envelope" TEXT,
    "next_credential" TEXT,
    "pending" TEXT,
    "remote_id" UUID,
    "fingerprint" CHAR(64),
    "expires_at" TIMESTAMP(3),
    "lease_until" TIMESTAMP(3),
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "compute_pairings_pkey" PRIMARY KEY ("tenant_id")
);

-- CreateTable
CREATE TABLE "compute_jobs" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "pairing_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "project_id" UUID NOT NULL,
    "image_id" UUID NOT NULL,
    "content_hash" CHAR(64) NOT NULL,
    "asset_revision" INTEGER NOT NULL,
    "operation" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "remote_id" UUID,
    "needs_cleanup" BOOLEAN NOT NULL DEFAULT false,
    "transfer_hash" CHAR(64),
    "result" JSONB,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "lease_until" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "touched_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "compute_jobs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "integration_drafts" (
    "tenant_id" UUID NOT NULL,
    "account_id" UUID NOT NULL,
    "binding_id" UUID NOT NULL,
    "run_id" UUID NOT NULL,
    "id" UUID NOT NULL,
    "project_id" UUID NOT NULL,
    "actor_id" UUID NOT NULL,
    "operation" TEXT NOT NULL,
    "input_hash" CHAR(64) NOT NULL,
    "input" JSONB NOT NULL,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "integration_drafts_pkey" PRIMARY KEY ("tenant_id","id")
);

-- CreateIndex
CREATE UNIQUE INDEX "service_pairings_account_id_key" ON "service_pairings"("account_id");

-- CreateIndex
CREATE INDEX "service_pairings_tenant_id_created_at_idx" ON "service_pairings"("tenant_id", "created_at");

-- CreateIndex
CREATE INDEX "pairing_exchanges_expires_at_idx" ON "pairing_exchanges"("expires_at");

-- CreateIndex
CREATE INDEX "pairing_exchanges_pairing_id_idx" ON "pairing_exchanges"("pairing_id");

-- CreateIndex
CREATE UNIQUE INDEX "pairing_exchanges_peer_cert_proof_hash_key" ON "pairing_exchanges"("peer_cert", "proof_hash");

-- CreateIndex
CREATE UNIQUE INDEX "pairing_credentials_fingerprint_key" ON "pairing_credentials"("fingerprint");

-- CreateIndex
CREATE UNIQUE INDEX "pairing_credentials_pairing_id_generation_key" ON "pairing_credentials"("pairing_id", "generation");

-- CreateIndex
CREATE UNIQUE INDEX "compute_pairings_id_key" ON "compute_pairings"("id");

-- CreateIndex
CREATE INDEX "compute_jobs_tenant_id_status_idx" ON "compute_jobs"("tenant_id", "status");

-- CreateIndex
CREATE INDEX "compute_jobs_expires_at_idx" ON "compute_jobs"("expires_at");

-- CreateIndex
CREATE INDEX "integration_drafts_expires_at_idx" ON "integration_drafts"("expires_at");

-- CreateIndex
CREATE UNIQUE INDEX "integration_drafts_tenant_id_account_id_binding_id_run_id_o_key" ON "integration_drafts"("tenant_id", "account_id", "binding_id", "run_id", "operation");

-- AddForeignKey
ALTER TABLE "service_pairings" ADD CONSTRAINT "service_pairings_tenant_id_account_id_fkey" FOREIGN KEY ("tenant_id", "account_id") REFERENCES "service_accounts"("tenant_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "pairing_exchanges" ADD CONSTRAINT "pairing_exchanges_pairing_id_fkey" FOREIGN KEY ("pairing_id") REFERENCES "service_pairings"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "pairing_credentials" ADD CONSTRAINT "pairing_credentials_pairing_id_fkey" FOREIGN KEY ("pairing_id") REFERENCES "service_pairings"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "pairing_credentials" ADD CONSTRAINT "pairing_credentials_token_id_fkey" FOREIGN KEY ("token_id") REFERENCES "api_tokens"("id") ON DELETE CASCADE ON UPDATE CASCADE;

