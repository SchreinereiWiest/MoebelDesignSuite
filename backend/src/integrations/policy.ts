import { readFile } from "node:fs/promises";
import { z } from "zod";
import { getSuiteLicense } from "../auth/licensing.js";
import type { SuiteLicense, TenantRole } from "../auth/types.js";
import { env } from "../config/env.js";
import type { ApiToken, ServiceAccount } from "../generated/prisma/client.js";
import { pairedIdentityTransport, requestCarpentersMembership } from "./carpenters-membership.js";
import { INTEGRATION_FEATURE, operations, POLICY_VERSION, ServiceError, uuid, type Operation } from "./contracts.js";

export const identityAvailable = Boolean(env.SERVICE_IDENTITY_URL && env.SERVICE_IDENTITY_TOKEN_FILE);
type ServiceGrant = Pick<ServiceAccount, "scopes" | "active" | "audience" | "mode" | "policyVersion" | "issuer" | "keyId">;
type TokenGrant = Pick<ApiToken, "scopes" | "expiresAt" | "revokedAt" | "policyVersion">;

export function currentLicenseAllows(license: SuiteLicense, tenantId: string, feature: string) {
  return license.tenantId === tenantId && license.status === "active" && license.features.includes(feature) &&
    (!license.validUntil || Date.parse(license.validUntil) > Date.now());
}

export function validCredential(account: ServiceGrant, token: TokenGrant, audience: string | undefined) {
  return account.active && Boolean(audience) && account.audience === audience && !token.revokedAt &&
    token.expiresAt.getTime() > Date.now() &&
    account.policyVersion === POLICY_VERSION && token.policyVersion === POLICY_VERSION;
}

export function scopeFits(operation: Operation, mode: ServiceGrant["mode"]) {
  return operation.modes.some((allowed) => allowed === mode);
}

export function effectiveOperations(account: ServiceGrant, token: TokenGrant, license: SuiteLicense,
  tenantId: string, role?: TenantRole) {
  if (!env.SERVICE_API_ENABLED || !validCredential(account, token, env.SERVICE_API_AUDIENCE) ||
    !currentLicenseAllows(license, tenantId, INTEGRATION_FEATURE)) return [];
  if (account.mode === "DELEGATED" && (!identityAvailable || !account.issuer || !account.keyId ||
    !role || role === "public")) return [];
  return operations.filter((operation) => scopeFits(operation, account.mode) &&
    account.scopes.includes(operation.id) && token.scopes.includes(operation.id));
}

export function pairingOperations(available: Operation[], pairing: { projectIds: string[] } | null, role?: TenantRole) {
  return available.filter((entry) => entry.id.startsWith("integration.") || (pairing &&
    (entry.id === "library.read.metadata" || (entry.id === "library.search" && pairing.projectIds.length > 0) || (pairing.projectIds.length > 0 && (role === "manager" || role === "admin")))));
}

export async function freshServiceLicense(account: ServiceAccount, signal: AbortSignal) {
  try {
    return await getSuiteLicense({ id: account.tenantId, name: account.tenantName, slug: account.tenantSlug }, true, signal);
  } catch {
    signal.throwIfAborted();
    throw new ServiceError("DEPENDENCY_UNAVAILABLE");
  }
}

const identitySchema = z.object({
  tenantId: uuid,
  userId: uuid,
  role: z.enum(["admin", "manager", "user"]),
  active: z.literal(true),
  policyVersion: z.literal(1).optional(),
});

export async function resolveMembership(tenantId: string, userId: string, signal?: AbortSignal) {
  if (!identityAvailable) throw new ServiceError("NOT_AVAILABLE");
  const deadline = AbortSignal.timeout(2_000);
  const dependencySignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
  try {
    const credential = (await readFile(env.SERVICE_IDENTITY_TOKEN_FILE!, { encoding: "utf8", signal: dependencySignal })).trim();
    if (!credential) throw new Error("Missing identity credential");
    if (pairedIdentityTransport) {
      const result = await requestCarpentersMembership(tenantId, userId, credential, dependencySignal);
      if (result.status === 404 && (result.body as { error?: { code?: string } } | null)?.error?.code === "MEMBERSHIP_UNAVAILABLE") return null;
      if (result.status !== 200) throw new Error("Identity service unavailable");
      const parsed = identitySchema.safeParse(result.body);
      if (!parsed.success || parsed.data.policyVersion !== 1 || parsed.data.tenantId !== tenantId || parsed.data.userId !== userId) return null;
      return parsed.data;
    }
    const result = await fetch(env.SERVICE_IDENTITY_URL!, {
      method: "POST", redirect: "error", signal: dependencySignal,
      headers: { authorization: `Bearer ${credential}`, "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ tenantId, userId }),
    });
    if (result.status === 404 || result.status === 410) return null;
    if (!result.ok) throw new Error("Identity service unavailable");
    const member = identitySchema.safeParse(await result.json());
    if (!member.success || member.data.tenantId !== tenantId || member.data.userId !== userId) return null;
    return member.data;
  } catch {
    signal?.throwIfAborted();
    throw new ServiceError("DEPENDENCY_UNAVAILABLE");
  }
}
