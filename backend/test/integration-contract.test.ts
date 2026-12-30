import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { generateKeyPairSync, randomBytes, randomUUID, sign } from "node:crypto";
import test from "node:test";
import type { ApiToken, ServiceAccount } from "../src/generated/prisma/client.js";
import { emptyBody, operations, POLICY_VERSION, reservedScopes, serviceScopeList } from "../src/integrations/contracts.js";
import { createCredential, digest, matchesCredential, normalizeKey, parseCredential, verifyDelegation } from "../src/integrations/credentials.js";
import { incomingPairingPaths } from "../src/integrations/pairing-contract.js";
import { openapi } from "../src/integrations/openapi.js";

test("published OpenAPI follows the runtime operations and schemas", async () => {
  const stored = JSON.parse(await readFile(new URL("../../docs/integration-api.openapi.json", import.meta.url), "utf8"));
  assert.deepEqual(stored, openapi);
  assert.deepEqual(Object.keys(stored.paths), [...operations.map(({ path }) => path), ...Object.keys(incomingPairingPaths)]);
  assert.equal(emptyBody.safeParse({ id: randomUUID() }).success, false);
  assert.equal(serviceScopeList.safeParse([operations[0].id, operations[0].id]).success, false);
  assert.equal(serviceScopeList.safeParse(["*"]).success, false);
  for (const scope of reservedScopes) assert.equal(serviceScopeList.safeParse([scope]).success, false);
});

test("opaque bearer verification and CP-shaped delegation with exact byte binding", () => {
  const tenantId = randomUUID();
  const generated = createCredential(tenantId);
  assert.deepEqual(parseCredential(`Bearer ${generated.secret}`), {
    secret: generated.secret, id: generated.id, tenantId,
  });
  assert.equal(matchesCredential(generated.secret, generated.verifier), true);
  assert.equal(matchesCredential(createCredential(tenantId).secret, generated.verifier), false);
  assert.throws(() => parseCredential(`Bearer ${generated.secret.replace("mds1", "cp1")}`), /UNAUTHENTICATED/);

  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const key = normalizeKey(publicKey.export({ type: "spki", format: "pem" }).toString());
  assert.ok(key);
  const account = { ...key, id: randomUUID(), tenantId, audience: "urn:fixture:suite", issuer: "fixture", grantVersion: 4 } as ServiceAccount;
  const token = { id: generated.id, grantVersion: 2 } as ApiToken;
  const now = Math.floor(Date.now() / 1000);
  const bytes = Buffer.from("{}");
  const claims = {
    iss: account.issuer, aud: account.audience, sub: "example-subject",
    tenant: tenantId, service: account.id, token: token.id, run: randomUUID(), step: randomUUID(),
    operation: "integration.connection.verify", bodyHash: digest(bytes), iat: now, nbf: now, exp: now + 60,
    serviceGrantVersion: account.grantVersion, tokenGrantVersion: token.grantVersion, policyVersion: POLICY_VERSION,
    jti: randomBytes(16).toString("base64url"),
  };
  const b64 = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const jws = (input: Partial<typeof claims> = {}) => {
    const data = `${b64({ alg: "EdDSA", typ: "mds-delegation+jwt", kid: key.keyId })}.${b64({ ...claims, ...input })}`;
    return `${data}.${sign(null, Buffer.from(data), privateKey).toString("base64url")}`;
  };

  assert.deepEqual(verifyDelegation(jws(), account, token, claims.operation, bytes, now * 1000), claims);
  for (const change of [{ aud: "urn:other" }, { tenant: randomUUID() }, { run: "injected" }, { sub: "with spaces" },
    { token: randomUUID() }, { exp: now + 61 }, { exp: now }, { serviceGrantVersion: 3 }, { tokenGrantVersion: 1 }]) {
    assert.equal(verifyDelegation(jws(change), account, token, claims.operation, bytes, now * 1000), null);
  }
  assert.equal(verifyDelegation(jws(), account, token, "integration.run.cancel", bytes, now * 1_000), null);
  assert.equal(verifyDelegation(jws(), account, token, claims.operation, Buffer.from("{ }"), now * 1_000), null);
  assert.equal(verifyDelegation(jws() + "A", account, token, claims.operation, bytes, now * 1_000), null);
});
