import { z } from "zod";
import sharp from "sharp";
import { assetAccess } from "../assets/access.js";
import { readAssetObject } from "../assets/storage.js";
import { getSuiteLicense } from "../auth/licensing.js";
import type { AuthContext, AuthTenant } from "../auth/types.js";
import { env } from "../config/env.js";
import { prisma } from "../db/prisma.js";
import type { ComputeJob, ComputePairing } from "../generated/prisma/client.js";
import { activeComputeCredential, computeCapabilities, computeContractFor } from "./compute-pairing.js";
import { callCompute, computeConfigured, ComputeHttpError, computeScope } from "./compute-transport.js";
import { digest } from "./credentials.js";
import { INTEGRATION_FEATURE, ServiceError, uuid } from "./contracts.js";
import { fingerprint } from "./pairing-contract.js";
import { currentLicenseAllows, resolveMembership } from "./policy.js";
import { audit } from "./store.js";

const ttl = 30 * 60_000;
const transferTtl = 2 * 60_000;
const uploadLimit = 4 * 1024 * 1024;
export const submitCompute = z.strictObject({ runId: uuid, projectId: uuid, imageId: uuid, contentHash: fingerprint,
  assetRevision: z.int().positive(), operation: computeScope });
const refSchema = z.strictObject({ id: uuid, revision: z.literal(1), sha256: fingerprint, dataPolicy: z.literal("LOCAL_ONLY") });
const grantSchema = z.strictObject({ version: z.literal(1), id: uuid, bindingHash: fingerprint, expiresAt: z.iso.datetime() });
const recoveredGrant = grantSchema.extend({ jobId: uuid.nullable() });
const status = z.enum(["QUEUED", "WAITING_RESOURCES", "RUNNING", "CANCEL_REQUESTED", "SUCCEEDED", "FAILED", "CANCELLED", "INTERRUPTED"]);
const remoteJob = z.strictObject({ id: uuid, status, reason: z.string().max(512).nullable(), result: z.unknown() });
const jobReceipt = remoteJob.pick({ id: true, status: true });
const pending = ["QUEUED", "WAITING_RESOURCES", "RUNNING", "CANCEL_REQUESTED"];
const cleaned = z.strictObject({ version: z.literal(1), id: uuid, cleaned: z.literal(true) });
const vision = z.strictObject({ observations: z.array(z.strictObject({
  category: z.enum(["furniture", "room", "material", "color", "style", "feature"]),
  label: z.string().min(1).max(64), confidence: z.enum(["low", "medium", "high"]), evidence: z.string().min(1).max(180),
})).max(16) });
const embedding = z.strictObject({
  metadata: z.strictObject({ version: z.literal(1), modelDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    space: z.string().min(1).max(128), preprocessing: z.string().min(1).max(128), dimensions: z.int().min(1).max(2048), modality: z.literal("image"),
    contract: z.literal("local-multimodal-embedding-v1"), dataPolicy: z.literal("LOCAL_ONLY") }),
  vectors: z.array(z.array(z.number().finite()).min(1).max(2048)).length(1),
}).refine(({ metadata, vectors }) => vectors[0]?.length === metadata.dimensions && Math.abs(Math.hypot(...vectors[0]!) - 1) <= 0.01);

type Binding = Pick<ComputeJob, "userId" | "tenantId" | "projectId" | "imageId" | "contentHash" | "assetRevision">;
export function findComputeAsset(job: Binding, auth: AuthContext) {
  return prisma.image.findFirst({ where: { AND: [assetAccess(auth, "local-analysis"), { id: job.imageId,
    ownerTenantId: job.tenantId, projectId: job.projectId, assetScope: "PROJECT", contentHash: job.contentHash,
    policyRevision: job.assetRevision }] }, include: { variants: { where: { kind: "PREVIEW", sourceContentHash: job.contentHash } } } });
}

async function currentAsset(row: ComputePairing, job: ComputeJob, leaseUntil: Date) {
  const signal = AbortSignal.timeout(4_000);
  const tenant: AuthTenant = { id: row.tenantId, name: row.tenantName, slug: row.tenantSlug };
  const [member, license, allowed] = await Promise.all([
    resolveMembership(row.tenantId, row.actorId, signal), getSuiteLicense(tenant, true, signal),
    prisma.computeJob.findFirst({ where: { id: job.id, leaseUntil, status: { in: pending.filter((value) => value !== "CANCEL_REQUESTED") },
      expiresAt: { gt: new Date() } } }),
  ]);
  const current = await prisma.computePairing.findFirst({ where: { tenantId: row.tenantId, id: row.id, revision: row.revision,
    status: { not: "REVOKED" }, expiresAt: { gt: new Date() } } });
  if (!member || !allowed || !current || !currentLicenseAllows(license, row.tenantId, INTEGRATION_FEATURE)) return null;
  return findComputeAsset(job, { user: { id: member.userId, tenant, role: member.role, provider: "carpenters", email: "", login: "" }, license });
}

export async function normalizedComputeImage(source: Buffer) {
  const image = sharp(source, { limitInputPixels: 4_000_000, failOn: "warning" });
  const metadata = await image.metadata();
  if (metadata.format !== "webp" || (metadata.pages ?? 1) !== 1) throw new ServiceError("INVALID_REQUEST");
  const png = await image.resize({ width: 1024, height: 1024, fit: "inside", withoutEnlargement: true })
    .toColourspace("srgb").png({ palette: false, progressive: false }).toBuffer();
  // The Harness PNG normalizer retains the critical image chunks and discards ancillary metadata.
  const chunks: Buffer[] = [png.subarray(0, 8)];
  for (let offset = 8; offset < png.length;) {
    const end = offset + 12 + png.readUInt32BE(offset);
    if (["IHDR", "IDAT", "IEND"].includes(png.toString("ascii", offset + 4, offset + 8))) chunks.push(png.subarray(offset, end));
    offset = end;
  }
  const bytes = Buffer.concat(chunks);
  if (bytes.length > uploadLimit) throw new ServiceError("BODY_TOO_LARGE");
  return bytes;
}

export function newComputeExpiry() { return new Date(Date.now() + ttl); }

export async function advanceComputeJob(job: ComputeJob) {
  const now = new Date();
  const leaseUntil = new Date(now.getTime() + 120_000);
  const where = { id: job.id, leaseUntil, status: job.status };
  const changed = await prisma.computeJob.updateMany({ where: { id: job.id, status: job.status,
    OR: [{ leaseUntil: null }, { leaseUntil: { lte: now } }] }, data: { leaseUntil } });
  if (!changed.count) return;
  const finish = async (value: string, result?: z.infer<typeof vision> | z.infer<typeof embedding>) => {
    await prisma.$transaction(async (tx) => {
      const finished = await tx.computeJob.updateMany({ where, data: { status: value, leaseUntil: null, ...(result ? { result, needsCleanup: true } : {}) } });
      if (finished.count) await audit(tx, { tenantId: job.tenantId, actorId: job.userId, runId: job.id, resourceId: job.imageId,
        operation: "compute.finish", reason: value });
    });
  };
  try {
    const row = await prisma.computePairing.findUnique({ where: { tenantId: job.tenantId } });
    if (!row || row.id !== job.pairingId || row.actorId !== job.userId || row.projectId !== job.projectId ||
      !row.scopes.includes(job.operation) || row.status === "REVOKED" || !row.expiresAt || row.expiresAt <= now) {
      return await finish("UNAVAILABLE");
    }
    const credential = await activeComputeCredential(row);
    function acceptMissing(error: unknown) {
      if (!(error instanceof ComputeHttpError) || ![404, 410].includes(error.status)) throw error;
    }
    const cleanup = async () => {
      await callCompute(credential, `/artifact-grants/${job.id}/close`, "POST", cleaned, { version: 1 }).catch(acceptMissing);
    };
    if (job.needsCleanup) {
      await cleanup();
      await prisma.computeJob.updateMany({ where, data: { needsCleanup: false } });
      return;
    }
    if (job.status === "CANCEL_REQUESTED" || job.expiresAt <= now) {
      if (job.remoteId) await callCompute(credential, `/jobs/${job.remoteId}/cancel`, "POST", jobReceipt, {}).catch(acceptMissing);
      await cleanup();
      return await finish(job.expiresAt <= now ? "EXPIRED" : "CANCELLED");
    }
    const asset = await currentAsset(row, job, leaseUntil);
    if (!asset) {
      await prisma.computeJob.updateMany({ where, data: { status: "CANCEL_REQUESTED" } });
      return;
    }
    const operation = computeScope.parse(job.operation);
    const contract = computeContractFor(operation);
    if (!job.remoteId) {
      const settings = await prisma.integrationSetting.findUnique({ where: { tenantId: job.tenantId } });
      if (!settings?.aiEnabled || settings.pauseNewJobs) return;
      const capabilities = await callCompute(credential, "/capabilities", "GET", computeCapabilities);
      if (!capabilities.available.includes(contract)) return;
      const preview = asset.variants[0];
      if (!preview || preview.mimeType !== "image/webp" || preview.byteSize > BigInt(uploadLimit)) return await finish("UNAVAILABLE");
      const bytes = await normalizedComputeImage(await readAssetObject(preview.objectKey, preview.byteSize, preview.mimeType));
      const hash = digest(bytes);
      if (job.transferHash && job.transferHash !== hash) {
        await cleanup();
        return await finish("CONFLICT");
      }
      if (!await currentAsset(row, job, leaseUntil)) return;
      const assigned = await prisma.computeJob.updateMany({ where, data: { transferHash: hash } });
      if (!assigned.count) return;
      const expiresAt = new Date(Math.min(job.expiresAt.getTime(), Date.now() + transferTtl));
      const binding = { version: 1, id: job.id, audience: env.HARNESS_COMPUTE_AUDIENCE, clientId: credential.serviceId,
        tenant: job.tenantId, subject: job.userId, project: job.projectId, assetId: job.imageId,
        assetRevision: job.assetRevision, assetHash: job.contentHash, purpose: operation, sha256: hash,
        mimeType: "image/png", bytes: bytes.length, dataPolicy: "LOCAL_ONLY" };
      const bindingHash = digest(JSON.stringify(binding));
      if (job.transferHash) {
        const existing = await callCompute(credential, `/artifact-grants/${job.id}`, "GET", recoveredGrant)
          .catch((error: unknown) => { if (error instanceof ComputeHttpError && error.status === 404) return null; throw error; });
        if (existing && (existing.id !== job.id || existing.bindingHash !== bindingHash)) throw new ComputeHttpError(409);
        if (existing?.jobId) {
          await prisma.computeJob.updateMany({ where: { id: job.id, leaseUntil }, data: { remoteId: existing.jobId } });
          return;
        }
      }
      const grant = await callCompute(credential, `/artifact-grants/${job.id}`, "PUT", grantSchema, { ...binding, expiresAt: expiresAt.toISOString() });
      if (grant.id !== job.id || grant.bindingHash !== bindingHash || Date.parse(grant.expiresAt) > expiresAt.getTime() ||
        Date.parse(grant.expiresAt) <= Date.now()) throw new ComputeHttpError(502);
      if (!await currentAsset(row, job, leaseUntil)) return;
      const receipt = await callCompute(credential, `/assets/${job.id}`, "PUT", refSchema, bytes, hash);
      if (receipt.id !== job.id || receipt.sha256 !== hash) throw new ComputeHttpError(502);
      if (!await currentAsset(row, job, leaseUntil)) return;
      const image = { id: receipt.id, revision: receipt.revision, sha256: receipt.sha256 };
      const remote = await callCompute(credential, "/jobs", "POST", jobReceipt, { contract, purpose: operation,
        tenant: job.tenantId, project: job.projectId, subject: job.userId, item: job.id,
        ...(operation === "design-library-tagging" ? { image } : { value: { modality: "image", image } }) });
      // Record the returned ID even if cancellation was requested during the remote submit.
      await prisma.computeJob.updateMany({ where: { id: job.id, leaseUntil }, data: { remoteId: remote.id } });
      return;
    }
    const answer = await callCompute(credential, `/jobs/${job.remoteId}`, "GET", remoteJob);
    if (answer.id !== job.remoteId) throw new ComputeHttpError(502);
    if (pending.includes(answer.status)) {
      await prisma.computeJob.updateMany({ where, data: { status: answer.status } });
      return;
    }
    if (answer.status === "SUCCEEDED") {
      const result = operation === "design-library-tagging" ? vision.safeParse(answer.result) : embedding.safeParse(answer.result);
      if (!result.success || !await currentAsset(row, job, leaseUntil)) {
        await cleanup();
        return await finish("UNAVAILABLE");
      }
      // Persist before cleanup so an interrupted cleanup cannot lose a successful result.
      await finish("SUCCEEDED", result.data);
    } else {
      await cleanup();
      await finish(answer.status);
    }
  } catch (error) {
    if (job.needsCleanup) return;
    if (error instanceof ComputeHttpError && [400, 403, 409, 410, 413].includes(error.status)) {
      if (job.status !== "CANCEL_REQUESTED" && job.expiresAt > now) {
        await prisma.computeJob.updateMany({ where, data: { status: "CANCEL_REQUESTED" } });
      } else if (job.expiresAt <= now) await finish("EXPIRED");
    } else if (job.expiresAt <= now) await finish("EXPIRED");
  } finally {
    await prisma.computeJob.updateMany({ where: { id: job.id, leaseUntil }, data: { leaseUntil: null } });
  }
}


export async function maintainComputeJobs() {
  if (!computeConfigured) return;
  const now = new Date();
  const jobs = await prisma.computeJob.findMany({ where: { AND: [{ OR: [{ status: { in: pending } }, { needsCleanup: true }] },
    { OR: [{ leaseUntil: null }, { leaseUntil: { lte: now } }] }] }, orderBy: [{ touchedAt: "asc" }, { id: "asc" }], take: 4 });
  await Promise.all(jobs.map(advanceComputeJob));
  await prisma.computeJob.deleteMany({ where: { status: { notIn: pending }, createdAt: { lt: new Date(Date.now() - 7 * 86_400_000) } } });
}
