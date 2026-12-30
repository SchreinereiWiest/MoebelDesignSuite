import { z } from "zod";
import {
  BODY_LIMIT, DEADLINE_MS, INTEGRATION_FEATURE, RESPONSE_LIMIT, SCHEMA_VERSION, POLICY_VERSION, errors, errorSchema, operations, outputs, inputSchemas,
} from "./contracts.js";
import { incomingPairingPaths } from "./pairing-contract.js";

function json(schema: z.ZodType) {
  return { "application/json": { schema: z.toJSONSchema(schema, { target: "openapi-3.0" }) } };
}

const errorResponses = Object.fromEntries([...new Set(Object.values(errors))].sort().map((status) =>
  [status, { $ref: status === 429 ? "#/components/responses/RateLimit" : "#/components/responses/Error" }]));
const pairingPaths = Object.fromEntries(Object.entries(incomingPairingPaths).map(([path, operation]) => [path, {
  [operation.method]: {
    operationId: path.slice(1).replace("/", "."),
    description: "Private Harness pairing v1. Renewal also requires the current bearer on begin and exchange.",
    security: [{ clientCertificate: [] }, { clientCertificate: [], serviceToken: [] }],
    ...(operation.input ? { requestBody: { required: true, content: json(operation.input) } } : {}),
    responses: { "200": { description: "Pairing response", content: json(operation.response) }, ...errorResponses },
  },
}]));

export const openapi = {
  openapi: "3.1.0",
  info: { title: "MöbelDesignSuite Integration API", version: SCHEMA_VERSION },
  servers: [{ url: "https://mds.example.test:3443/api/service/v1" }],
  "x-policy-version": POLICY_VERSION,
  "x-transport": { tls: "Mutual TLS with a dedicated private listener", requestBodyBytes: BODY_LIMIT,
    responseBodyBytes: RESPONSE_LIMIT, deadlineMilliseconds: DEADLINE_MS, queryParameters: "none", pagination: "none" },
  paths: { ...Object.fromEntries(operations.map((operation) => [operation.path, { [operation.method.toLowerCase()]: {
    operationId: operation.id,
    summary: operation.summary,
    security: [{ clientCertificate: [], serviceToken: [] }],
    "x-scope": operation.id,
    "x-license-feature": INTEGRATION_FEATURE,
    "x-data-class": "INTERNAL",
    "x-resource-boundary": operation.id.startsWith("integration.")
      ? operation.id === "integration.run.cancel" ? "tenant, account, binding, signed run" : "tenant and token"
      : "tenant, registered pairing, verified CP actor and current project ACL",
    "x-actor": operation.modes,
    "x-delegated-roles": operation.modes.includes("DELEGATED") ? ["user", "manager", "admin"] : [],
    "x-operation-requests-per-token-minute": operation.rate,
    "x-idempotency": operation.id === "integration.run.cancel"
      ? "Run cancellation is idempotent for 90 days. Generate a new signed nonce on each retry."
      : operation.method === "GET" ? "Read-only except metering and audit. Use a fresh delegated nonce on retry."
        : "Repeated connection verification updates the timestamp. Use a fresh delegated nonce on retry.",
    parameters: [{ $ref: "#/components/parameters/Delegation" }],
    ...(operation.method === "POST" ? { requestBody: { required: true, content: json(inputSchemas[operation.id]) } } : {}),
    responses: {
      "200": { description: "Success", headers: { "X-Request-ID": { $ref: "#/components/headers/RequestId" } },
        content: json(outputs[operation.id]) },
      ...errorResponses,
    },
  } }])), ...pairingPaths },
  components: {
    securitySchemes: {
      serviceToken: { type: "http", scheme: "bearer", bearerFormat: "mds1" },
      clientCertificate: { type: "mutualTLS" },
    },
    parameters: {
      Delegation: { in: "header", name: "X-MDS-Delegation", required: false,
        description: "Required for delegated accounts and forbidden in machine mode. See the integration protocol.",
        schema: { type: "string", maxLength: 3_072 } },
    },
    headers: { RequestId: { schema: { type: "string", format: "uuid" } } },
    responses: {
      Error: { description: "Stable error code and correlation ID",
        headers: { "X-Request-ID": { $ref: "#/components/headers/RequestId" } }, content: json(errorSchema) },
      RateLimit: { description: "Rate limit exceeded",
        headers: { "X-Request-ID": { $ref: "#/components/headers/RequestId" },
          "Retry-After": { schema: { type: "integer", minimum: 1 } } }, content: json(errorSchema) },
    },
  },
};
