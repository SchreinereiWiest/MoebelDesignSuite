import { z } from "zod";

export const INTEGRATION_FEATURE = "design-service-api";
export const SCHEMA_VERSION = "1.0";
export const POLICY_VERSION = 1;
export const DEADLINE_MS = 5_000;
export const BODY_LIMIT = 4_096;
export const RESPONSE_LIMIT = 16_384;
export const TENANT_RATE = 300;
export const AUDIT_DAYS = 90;
export const uuid = z.uuid();
export const identifier = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,159}$/);

export const operations = [
  { id: "integration.capabilities", method: "GET", path: "/capabilities",
    modes: ["MACHINE", "DELEGATED"], rate: 60, summary: "Discover effective capabilities" },
  { id: "integration.connection.verify", method: "POST", path: "/connection/verify",
    modes: ["MACHINE", "DELEGATED"], rate: 12, summary: "Verify and record this connection" },
  { id: "library.read.metadata", method: "POST", path: "/library/images",
    modes: ["DELEGATED"], rate: 30, summary: "List authorized tenant or project image metadata" },
  { id: "library.search", method: "POST", path: "/library/search",
    modes: ["DELEGATED"], rate: 30, summary: "Search authorized project metadata by title or curated tag" },
  { id: "tags.draft", method: "POST", path: "/drafts/tags",
    modes: ["DELEGATED"], rate: 10, summary: "Stage a project tag proposal for human review" },
  { id: "import.draft", method: "POST", path: "/drafts/import",
    modes: ["DELEGATED"], rate: 10, summary: "Stage a project import manifest for human review" },
  { id: "integration.run.cancel", method: "POST", path: "/runs/cancel",
    modes: ["DELEGATED"], rate: 30, summary: "Cancel the signed run for this binding" },
] as const;

export type Operation = typeof operations[number];
export const emptyBody = z.strictObject({});
export const libraryInput = z.strictObject({ projectId: uuid.optional(), after: uuid.optional(), imageId: uuid.optional() });
const librarySearch = z.strictObject({ projectId: uuid, after: uuid.optional(),
  query: z.string().trim().min(2).max(64).regex(/^[\p{L}\p{N} ,.'-]+$/u) });
const draftHash = z.string().regex(/^[a-f0-9]{64}$/);
const tagDraft = z.strictObject({ projectId: uuid, imageId: uuid, assetRevision: z.int().positive(), contentHash: draftHash,
  tagIds: z.array(uuid).min(1).max(15).refine((value) => new Set(value).size === value.length) });
const importDraft = z.strictObject({ projectId: uuid, items: z.array(z.strictObject({
  name: z.string().trim().min(1).max(100).regex(/^[^/\\:\x00-\x1f]+$/),
  contentHash: draftHash, byteSize: z.int().positive(), mimeType: z.enum(["image/avif", "image/jpeg", "image/png", "image/webp"]),
})).min(1).max(12) });
export const inputSchemas = { "library.read.metadata": libraryInput, "library.search": librarySearch, "tags.draft": tagDraft, "import.draft": importDraft,
  "integration.capabilities": emptyBody, "integration.connection.verify": emptyBody, "integration.run.cancel": emptyBody };
const draftOutput = z.strictObject({ id: uuid, status: z.literal("DRAFT") });

export const capabilitySchema = z.strictObject({
  id: z.string(), method: z.enum(["GET", "POST"]), path: z.string(),
  dataClass: z.literal("INTERNAL"), scope: z.string(),
});
const libraryOutput = z.strictObject({ images: z.array(z.strictObject({ id: uuid,
    title: z.string().nullable(), projectId: uuid.nullable(), policyRevision: z.int() })).max(20), nextCursor: uuid.nullable() });
export const outputs = {
  "tags.draft": draftOutput, "import.draft": draftOutput,
  "library.read.metadata": libraryOutput, "library.search": libraryOutput,
  "integration.capabilities": z.strictObject({
    version: z.literal(SCHEMA_VERSION), policyVersion: z.literal(POLICY_VERSION),
    mode: z.enum(["MACHINE", "DELEGATED"]), capabilities: z.array(capabilitySchema).max(operations.length),
  }),
  "integration.connection.verify": z.strictObject({
    status: z.literal("verified"), verifiedAt: z.iso.datetime(), version: z.literal(SCHEMA_VERSION),
  }),
  "integration.run.cancel": z.strictObject({ status: z.literal("cancelled"), runId: uuid }),
};

export const errors = {
  INVALID_REQUEST: 400,
  UNAUTHENTICATED: 401,
  FORBIDDEN: 403,
  NOT_AVAILABLE: 404,
  REPLAY: 409,
  RUN_CANCELLED: 409,
  BODY_TOO_LARGE: 413,
  UNSUPPORTED_MEDIA_TYPE: 415,
  RATE_LIMITED: 429,
  DEPENDENCY_UNAVAILABLE: 503,
  DEADLINE_EXCEEDED: 504,
} as const;
export type ErrorCode = keyof typeof errors;
export class ServiceError extends Error {
  constructor(public readonly code: ErrorCode, public readonly retryAfter?: number) {
    super(code);
  }
}

export const errorSchema = z.strictObject({
  error: z.enum(Object.keys(errors) as [ErrorCode, ...ErrorCode[]]),
  requestId: uuid,
});

export const reservedScopes = [
  "assets.read.preview", "assets.read.original",
  "import.prepare", "import.upload", "import.commit", "import.cancel",
  "tags.read", "tags.suggest", "tags.write", "tagging.analyze", "tagging.review",
  "embeddings.search", "moodboards.read", "moodboards.draft",
  "assets.export", "assets.share", "assets.delete", "design.carpenters",
] as const;

const connectionScopes = ["integration.capabilities", "integration.connection.verify"];
export const profiles = [
  { id: "reader", name: "Library Reader", scopes: connectionScopes,
    planned: ["library.search", "library.read.metadata", "tags.read", "assets.read.preview"] },
  { id: "import", name: "Import Assistant", scopes: connectionScopes,
    planned: ["import.prepare", "import.upload", "import.commit", "import.cancel", "tagging.analyze"] },
  { id: "manager", name: "Library Manager", scopes: connectionScopes,
    planned: ["tags.suggest", "tags.write", "tagging.review", "moodboards.read"] },
] as const;

export const serviceScopeList = z.array(z.enum(operations.map(({ id }) => id))).max(operations.length)
  .refine((scopes) => new Set(scopes).size === scopes.length, "Doppelte Rechte");
