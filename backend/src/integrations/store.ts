import { randomUUID } from "node:crypto";
import { prisma } from "../db/prisma.js";
import { Prisma } from "../generated/prisma/client.js";
import { AUDIT_DAYS, POLICY_VERSION, SCHEMA_VERSION, ServiceError } from "./contracts.js";

type Store = Prisma.TransactionClient;
type Limit = { key: string; limit: number };
export async function consumeLimits(db: Store, limits: Limit[], window: number, now = Date.now()) {
  const end = (Math.floor(now / window) + 1) * window;
  const rows = limits.toSorted((a, b) => a.key.localeCompare(b.key)).map(({ key, limit }) => Prisma.sql
    `(${`${key}:${end}`}, ${new Date(end)}::timestamp(3), ${limit}::int)`);
  const result = await db.$queryRaw<{ count: number }[]>`
    WITH limits(key, expires_at, cap) AS (VALUES ${Prisma.join(rows)}),
    counters AS (
      INSERT INTO integration_counters (key, expires_at, count)
      SELECT key, expires_at, 1 FROM limits ORDER BY key
      ON CONFLICT (key) DO UPDATE SET count = integration_counters.count + 1
      WHERE integration_counters.count < (SELECT cap FROM limits WHERE limits.key = excluded.key)
      RETURNING key
    )
    SELECT count(*)::int AS count FROM counters
  `;
  return result[0]?.count === limits.length ? 0 : Math.max(1, Math.ceil((end - now) / 1000));
}

export async function lockAccount(db: Store, tenantId: string, id: string, shared = false) {
  const rows = await db.$queryRaw<{ id: string }[]>`
    SELECT id FROM service_accounts WHERE tenant_id = ${tenantId}::uuid AND id = ${id}::uuid
    ${shared ? Prisma.sql`FOR SHARE` : Prisma.sql`FOR UPDATE`}
  `;
  return rows.length > 0;
}

type AuditData = Pick<Prisma.IntegrationAuditUncheckedCreateInput, "tenantId" | "operation"> &
  Partial<Pick<Prisma.IntegrationAuditUncheckedCreateInput,
    "accountId" | "tokenId" | "actorId" | "approverId" | "requestId" | "resourceId" | "runId" | "result" | "reason">>;

export function audit(db: Store, data: AuditData) {
  return db.integrationAudit.create({
    data: { requestId: randomUUID(), result: "OK", policyVersion: POLICY_VERSION, schemaVersion: SCHEMA_VERSION, ...data },
  });
}

export function auditCutoff(now = Date.now()) {
  return new Date(now - AUDIT_DAYS * 86_400_000);
}

export async function administer<T>(data: AuditData, change: (tx: Store) => Promise<T>) {
  const retry = await consumeLimits(prisma, [{ key: `admin:${data.tenantId}`, limit: 1_000 }], 86_400_000);
  if (retry) throw new ServiceError("RATE_LIMITED", retry);
  return prisma.$transaction(async (tx) => {
    const result = await change(tx);
    await audit(tx, data);
    return result;
  }, { maxWait: 2_000, timeout: 5_000 });
}

export async function retainIntegrationRecords() {
  const now = new Date();
  await prisma.$transaction(async (tx) => {
    const rows = await tx.$queryRaw<{ locked: boolean }[]>`SELECT pg_try_advisory_xact_lock(6783441) AS locked`;
    if (!rows[0]?.locked) return;
    await tx.servicePairing.deleteMany({ where: { accountId: null, createdAt: { lt: new Date(now.getTime() - 86_400_000) } } });
    await tx.pairingExchange.deleteMany({ where: { expiresAt: { lt: auditCutoff(now.getTime()) } } });
    await tx.integrationDraft.deleteMany({ where: { expiresAt: { lte: now } } });
    await tx.serviceNonce.deleteMany({ where: { expiresAt: { lte: now } } });
    await tx.integrationCounter.deleteMany({ where: { expiresAt: { lte: now } } });
    await tx.serviceRunCancellation.deleteMany({ where: { expiresAt: { lte: now } } });
    await tx.integrationAudit.deleteMany({ where: { createdAt: { lt: auditCutoff(now.getTime()) } } });
  }, { timeout: 30_000 });
}
