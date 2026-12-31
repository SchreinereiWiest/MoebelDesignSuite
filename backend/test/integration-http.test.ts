import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID, randomBytes, generateKeyPairSync, sign, createHash, X509Certificate } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { createServer as createHttpsServer, request as httpsRequest } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getCACertificates, setDefaultCACertificates } from "node:tls";
import test from "node:test";

const testUrl = process.env.MDS_TEST_DATABASE_URL;
const testValkey = process.env.MDS_TEST_VALKEY_URL;
const capabilities = "integration.capabilities";
const verifyConnection = "integration.connection.verify";
const cancelRun = "integration.run.cancel";
const audience = "urn:example:mds:test";
const csrf = "synthetic-csrf-token";
const tenant = { id: randomUUID(), name: "Synthetic Workshop A", slug: "synthetic-a", status: "active" };
const otherTenant = { id: randomUUID(), name: "Synthetic Workshop B", slug: "synthetic-b", status: "active" };
const adminId = randomUUID();
const otherAdminId = randomUUID();
const memberId = randomUUID();
const hash = (bytes: string) => createHash("sha256").update(bytes).digest("hex");

async function listen(server: Server) {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return `127.0.0.1:${address.port}`;
}
function close(server: Server) {
  return new Promise<void>((resolve) => server.close(() => resolve()));
}

test("browser administration and private service API on PostgreSQL", { skip: !testUrl, timeout: 60_000 }, async (t) => {
  const target = new URL(testUrl!);
  assert.match(target.pathname, /^\/[A-Za-z0-9_-]*test[A-Za-z0-9_-]*$/i, "Use a dedicated test database");
  assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(target.hostname));

  const dir = await mkdtemp(join(tmpdir(), "mds-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const keyPath = join(dir, "key.pem");
  const certPath = join(dir, "cert.pem");
  execFileSync("openssl", [
    "req", "-x509", "-nodes", "-newkey", "ed25519", "-days", "1", "-subj", "/CN=MDS Fixture",
    "-addext", "subjectAltName=IP:127.0.0.1", "-keyout", keyPath, "-out", certPath,
  ], { stdio: "ignore" });
  const cert = await readFile(certPath, "utf8");
  const key = await readFile(keyPath);
  const issuerKeyPath = join(dir, "issuer.key");
  const issuerCertPath = join(dir, "issuer.pem");
  const issuerCsrPath = join(dir, "issuer.csr");
  const issuerExtensions = join(dir, "issuer.ext");
  await writeFile(issuerExtensions, "basicConstraints=critical,CA:TRUE,pathlen:0\nkeyUsage=critical,keyCertSign,cRLSign\n");
  execFileSync("openssl", ["req", "-new", "-nodes", "-newkey", "ed25519", "-subj", "/CN=MDS Fixture Issuer",
    "-keyout", issuerKeyPath, "-out", issuerCsrPath], { stdio: "ignore" });
  execFileSync("openssl", ["x509", "-req", "-in", issuerCsrPath, "-CA", certPath, "-CAkey", keyPath,
    "-days", "30", "-set_serial", "100", "-extfile", issuerExtensions, "-out", issuerCertPath], { stdio: "ignore" });
  const identityTokenFile = join(dir, "fixture-token");
  await writeFile(identityTokenFile, "fixture-identity-token");
  const trusted = getCACertificates("default");
  setDefaultCACertificates([...trusted, cert]);
  t.after(() => setDefaultCACertificates(trusted));

  const externalIssuer = process.env.MDS_TEST_EXTERNAL_ISSUER === "1";
  const issuerToken = randomBytes(32).toString("base64url");
  const issuerTokenFile = join(dir, "issuer-token");
  await writeFile(issuerTokenFile, issuerToken, { mode: 0o600 });
  let issuerRequests = 0;
  let memberActive = true;
  let providerOffline = false;
  let slowLicense = false;
  let features = ["design-service-api", "moodboards", "public-content"];
  const objects = new Map<string, { bytes: Buffer; type: string }>();
  const dependency = createHttpsServer({ key, cert, ca: cert, requestCert: true, rejectUnauthorized: false }, async (req, res) => {
    const respond = (status: number, data: unknown) =>
      res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(data));
    if (req.url === "/api/auth/me") {
      const session = req.headers.cookie?.split("=")[1];
      if (!session || !["admin", "member", "other"].includes(session)) return respond(401, {});
      return respond(200, {
        ...(session === "other" ? { tenant: otherTenant, id: otherAdminId } :
          { tenant, id: session === "member" ? memberId : adminId }),
        email: "fixture@example.test", login: session, role: session === "member" ? "user" : "admin",
      });
    }
    const objectPath = decodeURIComponent((req.url ?? "").split("?")[0]!);
    if (objectPath.startsWith("/fixture-bucket/")) {
      const objectKey = objectPath.slice("/fixture-bucket/".length);
      if (req.method === "PUT") {
        const parts = [];
        for await (const part of req) parts.push(part);
        objects.set(objectKey, { bytes: Buffer.concat(parts), type: req.headers["content-type"]! });
        return res.writeHead(200).end();
      }
      if (req.method === "DELETE") {
        objects.delete(objectKey);
        return res.writeHead(204).end();
      }
      const object = objects.get(objectKey);
      if (!object) return respond(404, {});
      res.writeHead(200, { "content-type": object.type, "content-length": object.bytes.byteLength });
      return res.end(req.method === "HEAD" ? undefined : object.bytes);
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const input = JSON.parse(Buffer.concat(chunks).toString());
    if (externalIssuer && req.url === "/v1/test-design/sign/design-client") {
      assert.equal(req.headers["x-vault-token"], issuerToken);
      assert.equal(input.ttl, "168h");
      assert.equal(input.common_name, "design-client.fixture.test");
      assert.equal(input.exclude_cn_from_sans, true);
      assert.match(input.uri_sans, /^urn:mds:service:[a-f0-9-]{36}$/);
      const stem = join(dir, "remote-leaf-" + ++issuerRequests);
      await writeFile(stem + ".csr", input.csr);
      await writeFile(stem + ".ext", "basicConstraints=CA:FALSE\nkeyUsage=digitalSignature\nextendedKeyUsage=clientAuth\nsubjectAltName=URI:" + input.uri_sans);
      const certificate = execFileSync("openssl", [
        "x509", "-req", "-in", stem + ".csr", "-CA", issuerCertPath, "-CAkey", issuerKeyPath, "-days", "7",
        "-set_serial", String(issuerRequests), "-subj", "/CN=design-client.fixture.test", "-extfile", stem + ".ext",
      ], { stdio: ["ignore", "pipe", "ignore"] }).toString();
      return respond(200, { data: { certificate } });
    }
    if (req.url === "/membership" || req.url === "/api/identity/v1/membership") {
      assert.equal(req.headers.authorization, "Bearer fixture-identity-token");
      if (req.url.startsWith("/api/identity")) {
        assert.equal((req.socket as import("node:tls").TLSSocket).authorized, true);
        assert.match(String(req.headers["x-cp-request-time"]), /^\d{10}$/);
        assert.match(String(req.headers["x-cp-request-nonce"]), /^[A-Za-z0-9_-]{24}$/);
      }
      if (providerOffline) return respond(503, {});
      if (!memberActive || input.tenantId !== tenant.id || input.userId !== memberId) return respond(404, { error: { code: "MEMBERSHIP_UNAVAILABLE" } });
      return respond(200, { tenantId: tenant.id, userId: memberId, role: "user", active: true, policyVersion: 1 });
    }
    if (req.url !== "/api/v1/licenses/validate") return respond(404, {});
    assert.equal(req.headers.authorization, "Bearer synthetic-license-key");
    if (slowLicense) {
      await new Promise<void>((resolve) => {
        const timeout = setTimeout(resolve, 6_000);
        res.once("close", () => { clearTimeout(timeout); resolve(); });
      });
      if (res.destroyed) return;
    }
    const company = input.installation.tenantId === tenant.id ? tenant : otherTenant;
    if (req.headers["x-license-api-version"] !== "1" || company.id !== input.installation.tenantId) return respond(404, {});
    return respond(200, { license: { tenantId: company.id, companyName: company.name, status: "active", features } });
  });
  const fixture = `https://${await listen(dependency)}`;
  t.after(() => close(dependency));
  if (testValkey) {
    const cache = new URL(testValkey);
    assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(cache.hostname), "Use an isolated local Valkey");
  }
  const vaultKeyFile = join(dir, "compute-vault-key");
  const computeFixture = process.env.MDS_TEST_HARNESS === "1" && await (await import("./harness-compute-fixture.js")).harnessComputeFixture({
    dir, key, cert, issuerKey: issuerKeyPath, issuerCert: issuerCertPath,
  });
  if (computeFixture) {
    t.after(() => close(computeFixture.server));
    await writeFile(vaultKeyFile, randomBytes(32).toString("hex"), { mode: 0o600 });
  }
  Object.assign(process.env, {
    ...(computeFixture ? { HARNESS_COMPUTE_URL: "https://127.0.0.1:5444", HARNESS_COMPUTE_AUDIENCE: computeFixture.audience,
      HARNESS_COMPUTE_CA_FILE: certPath, HARNESS_COMPUTE_BOOTSTRAP_CERT_FILE: certPath,
      HARNESS_COMPUTE_BOOTSTRAP_KEY_FILE: keyPath, HARNESS_COMPUTE_VAULT_KEY_FILE: vaultKeyFile } : {}),
    ...(testValkey ? { VALKEY_URL: testValkey } : {}),
    DATABASE_URL: testUrl, NODE_ENV: "test", CARPENTERS_API_URL: fixture, LICENSE_SERVER_URL: fixture,
    LICENSE_SERVER_API_KEY: "synthetic-license-key", SERVICE_API_ENABLED: "true", SERVICE_API_AUDIENCE: audience,
    SERVICE_API_TLS_KEY_FILE: keyPath, SERVICE_API_TLS_CERT_FILE: certPath, SERVICE_API_CLIENT_CA_FILE: certPath,
    SERVICE_PAIRING_BOOTSTRAP_SHA256: createHash("sha256").update(new X509Certificate(cert).raw).digest("hex"),
    SERVICE_PAIRING_ISSUER_CERT_FILE: issuerCertPath,
    ...(externalIssuer ? { SERVICE_PAIRING_ISSUER_ORIGIN: fixture, SERVICE_PAIRING_ISSUER_MOUNT: "test-design",
      SERVICE_PAIRING_ISSUER_ROLE: "design-client", SERVICE_PAIRING_ISSUER_COMMON_NAME: "design-client.fixture.test",
      SERVICE_PAIRING_ISSUER_TRANSPORT_CA_FILE: certPath, SERVICE_PAIRING_ISSUER_TOKEN_FILE: issuerTokenFile }
      : { SERVICE_PAIRING_ISSUER_KEY_FILE: issuerKeyPath }),
    ...(computeFixture ? { SERVICE_IDENTITY_URL: fixture + "/api/identity/v1/membership", SERVICE_IDENTITY_TLS_CA_FILE: certPath,
      SERVICE_IDENTITY_TLS_CERT_FILE: certPath, SERVICE_IDENTITY_TLS_KEY_FILE: keyPath } : { SERVICE_IDENTITY_URL: fixture + "/membership" }),
    SERVICE_IDENTITY_TOKEN_FILE: identityTokenFile,
    CORS_ORIGIN: "https://suite.example.test", S3_ENDPOINT: fixture, S3_PUBLIC_ENDPOINT: fixture, S3_BUCKET: "fixture-bucket",
    S3_ACCESS_KEY_ID: "synthetic", S3_SECRET_ACCESS_KEY: "synthetic", S3_FORCE_PATH_STYLE: "true",
  });
  const { app } = await import("../src/app.js");
  const { createServiceApp } = await import("../src/integrations/service.js");
  const { prisma } = await import("../src/db/prisma.js");
  t.after(async () => {
    const companyIds = [tenant.id, otherTenant.id];
    await prisma.collection.deleteMany({ where: { tenantId: { in: companyIds } } });
    await prisma.image.deleteMany({ where: { ownerTenantId: { in: companyIds } } });
    await prisma.assetProject.deleteMany({ where: { tenantId: { in: companyIds } } });
    await prisma.serviceRunCancellation.deleteMany({ where: { tenantId: { in: companyIds } } });
    await prisma.serviceNonce.deleteMany({ where: { accountId: { in: (await prisma.serviceAccount.findMany({
      where: { tenantId: { in: companyIds } }, select: { id: true },
    })).map(({ id }) => id) } } });
    await prisma.serviceAccount.deleteMany({ where: { tenantId: { in: companyIds } } });
    await prisma.servicePairing.deleteMany({ where: { tenantId: { in: companyIds } } });
    await prisma.integrationDraft.deleteMany({ where: { tenantId: { in: companyIds } } });
    await prisma.integrationAudit.deleteMany({ where: { tenantId: { in: companyIds } } });
    await prisma.computeJob.deleteMany({ where: { tenantId: { in: companyIds } } });
    await prisma.computePairing.deleteMany({ where: { tenantId: { in: companyIds } } });
    await prisma.integrationSetting.deleteMany({ where: { tenantId: { in: companyIds } } });
    await prisma.$disconnect();
  });

  const browserServer = createServer(app);
  const browserOrigin = `http://${await listen(browserServer)}`;
  t.after(() => close(browserServer));
  const options = { key, cert, ca: cert, requestCert: true, rejectUnauthorized: true };
  let svc = createHttpsServer(options, createServiceApp());
  let serviceOrigin = `https://${await listen(svc)}`;
  t.after(() => close(svc));

  const browser = (path: string, method = "GET", data?: unknown, session = "admin", proof: string | null = csrf) =>
    fetch(browserOrigin + "/api" + path, { method,
      headers: { cookie: `mds-session=${session}; MDS-XSRF-TOKEN=${csrf}`,
        ...(proof ? { "x-xsrf-token": proof, origin: "https://suite.example.test" } : {}),
        ...(data !== undefined ? { "content-type": "application/json" } : {}) },
      ...(data !== undefined ? { body: JSON.stringify(data) } : {}),
    });
  const manage = (path: string, method = "GET", data?: unknown, session = "admin") =>
    browser("/settings/integrations" + path, method, data, session);
  const service = (path: string, secret: string, data?: string, delegation?: string, clientCert = true, extra?: Record<string, string>, identity = { key, cert }) =>
    new Promise<{ status: number; body: Record<string, unknown>; headers: Record<string, unknown> }>((resolve, reject) => {
      const req = httpsRequest(serviceOrigin + "/api/service/v1" + path, {
        ca: cert, ...(clientCert ? identity : {}), method: data === undefined ? "GET" : "POST", agent: false,
        headers: { ...(secret ? { authorization: `Bearer ${secret}` } : {}), ...(data !== undefined ? { "content-type": "application/json" } : {}),
          ...(delegation ? { "x-mds-delegation": delegation } : {}), ...extra },
      }, async (res) => {
        const parts = [];
        for await (const part of res) parts.push(part);
        resolve({ status: res.statusCode!, body: JSON.parse(Buffer.concat(parts).toString()), headers: { ...res.headers } });
      });
      req.on("error", reject);
      req.end(data);
    });
  async function expectJson(response: Promise<Response>, status: number) {
    const res = await response;
    const body = await res.json();
    assert.equal(res.status, status, JSON.stringify(body));
    return body;
  }
  async function expectStatus(response: Promise<Response>, status: number) {
    const res = await response;
    assert.equal(res.status, status, res.status === status ? undefined : await res.text());
  }
  async function createAccount(mode: string, scopes: string[], rateLimit = 120) {
    return expectJson(manage("/accounts", "POST", { name: "Fixture", purpose: "Contract test", mode, scopes, rateLimit }), 201);
  }
  const issue = (id: string, scopes: string[], rateLimit = 120) => expectJson(
    manage(`/accounts/${id}/tokens`, "POST", { label: "Fixture token", days: 1, scopes, rateLimit }), 201);
  const config = await expectJson(manage("/configuration"), 200);
  assert.deepEqual(config.provider, { status: computeFixture ? "UNPAIRED" : "UNAVAILABLE", capabilities: [] });
  assert.equal(config.settings.pauseNewJobs, true);
  await expectStatus(manage("/configuration", "PUT", { ...config.settings, aiEnabled: true }), 404);
  await expectJson(manage("/configuration", "PUT", { ...config.settings, maxBatchImages: 247 }), 200);
  assert.equal((await expectJson(manage("/configuration"), 200)).settings.maxBatchImages, 247);

  const allAccount = await createAccount("MACHINE", [capabilities, verifyConnection]);
  const limitedAccount = await createAccount("MACHINE", [capabilities]);
  const complete = await issue(allAccount.id, [capabilities, verifyConnection]);
  const restricted = await issue(limitedAccount.id, [capabilities]);
  const activate = (account: { id: string; grantVersion: number }) =>
    expectJson(manage(`/accounts/${account.id}`, "PATCH", { active: true, grantVersion: account.grantVersion }), 200);
  assert.equal(allAccount.active, false);
  assert.equal((await service("/capabilities", complete.secret)).status, 401);
  const activated = await activate(allAccount);
  await activate(limitedAccount);
  await expectStatus(manage(`/accounts/${allAccount.id}`, "GET", undefined, "other"), 404);
  await expectStatus(manage("/accounts", "GET", undefined, "member"), 403);
  await expectStatus(browser("/settings/integrations/accounts", "POST", {}, "admin", null), 403);
  await expectStatus(browser("/service/v1/capabilities"), 404);
  assert.equal((await fetch(browserOrigin + "/api/settings/integrations", { headers: { authorization: `Bearer ${complete.secret}` } })).status, 401);
  assert.equal((await service("/capabilities", complete.secret.replace(tenant.id, otherTenant.id))).status, 401);
  await assert.rejects(service("/capabilities", complete.secret, undefined, undefined, false));
  const discovery = await service("/capabilities", restricted.secret);
  assert.equal(discovery.status, 200, JSON.stringify(discovery.body));
  assert.equal(JSON.stringify(discovery.body).includes(verifyConnection), false);
  assert.equal(discovery.headers["cache-control"], "no-store");
  slowLicense = true;
  const timedOut = await service("/capabilities", restricted.secret);
  slowLicense = false;
  assert.equal(timedOut.body.error, "DEADLINE_EXCEEDED");
  assert.ok(timedOut.headers["x-request-id"]);
  assert.equal((await service("/connection/verify", restricted.secret, "{}")).status, 403);
  assert.equal((await service("/connection/verify", complete.secret, '{"unknown":true}')).status, 400);
  assert.equal((await service("/capabilities?extra=1", complete.secret)).status, 400);
  assert.equal((await service("/library/search", complete.secret)).body.error, "NOT_AVAILABLE");
  assert.equal((await service("/capabilities", complete.secret, undefined, undefined, true, { "content-length": "1" })).status, 400);
  const verified = await service("/connection/verify", complete.secret, "{}");
  assert.equal(verified.status, 200, JSON.stringify(verified.body));
  const oldStored = await prisma.apiToken.findUniqueOrThrow({ where: { id: complete.token.id } });
  assert.notEqual(oldStored.verifier, complete.secret);
  assert.equal(oldStored.verifier, hash(complete.secret));
  const tokenList = await expectJson(manage(`/accounts/${allAccount.id}/tokens`), 200);
  assert.equal(JSON.stringify(tokenList).includes(oldStored.verifier), false);
  assert.equal(JSON.stringify(tokenList).includes(complete.secret), false);
  assert.ok(tokenList.data[0].lastVerifiedAt);

  const elapsed = Date.now() % 60_000;
  if (elapsed > 58_000) await new Promise((resolve) => setTimeout(resolve, 60_000 - elapsed + 50));
  const onePerMinute = await issue(allAccount.id, [capabilities], 1);
  assert.equal((await service("/capabilities", onePerMinute.secret)).status, 200);
  const limited = await service("/capabilities", onePerMinute.secret);
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers["retry-after"]) > 0);
  const rotated = await expectJson(manage(`/accounts/${allAccount.id}/tokens/${complete.token.id}/rotate`, "POST", {
    days: 1, overlapMinutes: 1,
  }), 201);
  assert.notEqual(rotated.secret, complete.secret);
  assert.equal((await service("/capabilities", complete.secret)).status, 200);
  await expectStatus(manage(`/accounts/${allAccount.id}/tokens/${complete.token.id}/revoke`, "POST", {}), 204);
  await close(svc);
  svc = createHttpsServer(options, createServiceApp());
  serviceOrigin = `https://${await listen(svc)}`;
  assert.equal((await service("/capabilities", complete.secret)).status, 401);
  assert.equal((await service("/capabilities", rotated.secret)).status, 200);
  await prisma.apiToken.update({ where: { id: rotated.token.id }, data: { expiresAt: new Date(0) } });
  assert.equal((await service("/capabilities", rotated.secret)).status, 401);
  await expectJson(manage(`/accounts/${allAccount.id}`, "PATCH", { active: false, grantVersion: activated.grantVersion }), 200);

  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const delegated = await createAccount("DELEGATED", [capabilities, verifyConnection, cancelRun]);
  const dtoken = await issue(delegated.id, [capabilities, verifyConnection, cancelRun]);
  await expectStatus(manage(`/accounts/${delegated.id}`, "PATCH", { active: true, grantVersion: delegated.grantVersion }), 409);
  await expectJson(manage(`/accounts/${delegated.id}`, "PATCH", { grantVersion: delegated.grantVersion,
    trust: { issuer: "test-gateway", publicKey: publicKey.export({ type: "spki", format: "pem" }) },
  }), 200);
  await expectStatus(manage(`/accounts/${delegated.id}/bindings`, "POST", { subject: "wrong", userId: otherAdminId, confirmed: true }), 404);
  const binding = await expectJson(manage(`/accounts/${delegated.id}/bindings`, "POST", { subject: "subject-1", userId: memberId, confirmed: true }), 201);
  const account = await activate(await expectJson(manage(`/accounts/${delegated.id}`), 200));
  const run = randomUUID();
  function grant(operation: string, body: string, values: object = {}) {
    const now = Math.floor(Date.now() / 1000);
    const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const claims = { iss: "test-gateway", aud: audience, sub: "subject-1", service: account.id, tenant: tenant.id,
      token: dtoken.token.id, run, step: randomUUID(), iat: now, nbf: now, exp: now + 45, policyVersion: 1,
      serviceGrantVersion: account.grantVersion, tokenGrantVersion: dtoken.token.grantVersion, operation,
      bodyHash: hash(body), jti: randomBytes(16).toString("base64url"), ...values };
    const payload = `${encode({ alg: "EdDSA", typ: "mds-delegation+jwt", kid: account.keyId })}.${encode(claims)}`;
    return payload + "." + sign(null, Buffer.from(payload), privateKey).toString("base64url");
  }
  assert.equal((await service("/connection/verify", dtoken.secret, "{ }", grant(verifyConnection, "{}"))).status, 403);
  assert.equal((await service("/capabilities", dtoken.secret)).status, 403);
  providerOffline = true;
  assert.equal((await service("/capabilities", dtoken.secret, undefined, grant(capabilities, ""))).status, 503);
  providerOffline = false;
  memberActive = false;
  assert.equal((await service("/capabilities", dtoken.secret, undefined, grant(capabilities, ""))).status, 403);
  memberActive = true;
  features = ["moodboards", "public-content"];
  assert.equal((await service("/capabilities", dtoken.secret, undefined, grant(capabilities, ""))).status, 403);
  await expectStatus(manage("/configuration"), 403);
  features.push("design-service-api");
  const proof = grant(capabilities, "");
  const duplicate = await Promise.all([service("/capabilities", dtoken.secret, undefined, proof), service("/capabilities", dtoken.secret, undefined, proof)]);
  assert.deepEqual(duplicate.map(({ status }) => status).sort(), [200, 409], JSON.stringify(duplicate));
  assert.equal(duplicate.find(({ status }) => status === 409)?.body.error, "REPLAY");
  const effective = await expectJson(manage(`/accounts/${account.id}/tokens/${dtoken.token.id}/effective?bindingId=${binding.id}`), 200);
  assert.deepEqual(effective.operations, [capabilities, verifyConnection, cancelRun]);
  assert.equal(effective.role, "user");
  assert.equal((await service("/runs/cancel", dtoken.secret, "{}", grant(cancelRun, "{}"))).status, 200);
  assert.equal((await service("/capabilities", dtoken.secret, undefined, grant(capabilities, ""))).body.error, "RUN_CANCELLED");
  await expectStatus(manage(`/accounts/${account.id}/bindings/${binding.id}/revoke`, "POST", {}), 204);
  assert.equal((await service("/capabilities", dtoken.secret, undefined, grant(capabilities, "", { run: randomUUID() }))).status, 401);

  const projectA = await expectJson(browser("/settings/asset-projects", "POST", { name: "A" }), 201);
  const projectB = await expectJson(browser("/settings/asset-projects", "POST", { name: "B" }), 201);
  await expectStatus(browser(`/settings/asset-projects/${projectA.id}/grants/${adminId}`, "PUT", { access: "manage" }), 204);
  await expectStatus(browser(`/settings/asset-projects/${projectA.id}/grants/${memberId}`, "PUT", { access: "view" }), 204);
  await expectStatus(browser(`/settings/asset-projects/${projectA.id}/grants/${otherAdminId}`, "PUT", { access: "manage" }, "other"), 404);
  const first = await prisma.image.create({ data: {
    ownerTenantId: tenant.id, ownerUserId: adminId, objectKey: randomUUID(), title: "fixture-library", originalName: "fixture.png",
    status: "READY", mimeType: "image/png", byteSize: 4,
  } });
  const projectHidden = await prisma.image.create({ data: {
    ownerTenantId: tenant.id, ownerUserId: adminId, assetScope: "PROJECT", projectId: projectB.id, dataClass: "SECRET",
    objectKey: randomUUID(), originalName: "project-b.png", mimeType: "image/png", status: "READY",
  } });
  const foreign = await prisma.image.create({ data: {
    ownerTenantId: otherTenant.id, ownerUserId: otherAdminId, objectKey: randomUUID(), originalName: "other.png",
    mimeType: "image/png", status: "READY", byteSize: 5, contentHash: hash("other"),
  } });
  const staged = await prisma.image.create({ data: {
    ownerTenantId: tenant.id, ownerUserId: adminId, assetScope: "STAGING", objectKey: randomUUID(), originalName: "staged.png",
    mimeType: "image/png", status: "READY",
  } });
  const variety = await prisma.imageVariant.create({ data: {
    imageId: first.id, objectKey: randomUUID(), mimeType: "image/webp", byteSize: 4, width: 1, height: 1, kind: "PREVIEW",
  } });
  objects.set(variety.objectKey, { bytes: Buffer.from("test"), type: "image/webp" });
  objects.set(first.objectKey, { bytes: Buffer.from("test"), type: "image/png" });
  let images = await expectJson(browser("/images"), 200);
  assert.deepEqual(images.data.map(({ id }: { id: string }) => id), [first.id]);
  for (const hidden of [projectHidden.id, foreign.id, staged.id]) {
    await expectStatus(browser(`/images/${hidden}`), 404);
    await expectStatus(browser(`/images/${hidden}/url`), 404);
  }
  const legacyLink = await expectJson(browser(`/images/${first.id}/url`), 200);
  assert.equal(legacyLink.expiresIn, 60);
  assert.equal(new URL(legacyLink.url).searchParams.get("X-Amz-Expires"), "60");

  const policy = { expectedRevision: first.policyRevision, scope: "SHARED", dataClass: "INTERNAL", visibility: "RESTRICTED",
    projectId: null, displayAllowed: true, analysisAllowed: false, exportAllowed: true,
    sourceRef: "fixture-source", rightsEvidence: "fixture-rights", confirmed: true };
  await expectStatus(browser(`/images/${first.id}/policy`, "PUT", { ...policy, scope: "PROJECT", projectId: projectA.id }), 400);
  await expectJson(browser(`/images/${first.id}/policy`, "PUT", policy), 200);
  const shared = await expectJson(browser(`/images/${first.id}`, "GET", undefined, "other"), 200);
  assert.equal(shared.imageUrl, `/api/images/${first.id}/content/preview`);
  await expectStatus(browser(`/images/${first.id}/url`, "GET", undefined, "other"), 404);
  await expectStatus(browser(`/images/${first.id}/content/preview`, "GET", undefined, "other"), 200);
  const browseBoard = await expectJson(browser("/collections", "POST", { name: "Fixture Moodboard" }, "other"), 201);
  await expectJson(browser(`/collections/${browseBoard.id}/items`, "POST", { imageId: first.id }, "other"), 201);
  const publishedBoard = await expectJson(browser(`/collections/${browseBoard.id}/presentation`, "GET", undefined, "other"), 200);
  assert.deepEqual(publishedBoard.items.map(({ imageId }: { imageId: string }) => imageId), [first.id]);
  const privatePolicy = { ...policy, expectedRevision: 2, scope: "PROJECT", dataClass: "CONFIDENTIAL", visibility: "PRIVATE",
    projectId: projectA.id, exportAllowed: false };
  await expectJson(browser(`/images/${first.id}/policy`, "PUT", privatePolicy), 200);
  await expectStatus(browser(`/images/${first.id}/policy`, "PUT", { ...policy, expectedRevision: 3 }), 409);
  await expectStatus(browser(`/images/${first.id}/content/preview`, "GET", undefined, "other"), 404);
  await expectStatus(browser(`/images/${first.id}/content/preview`, "GET", undefined, "member"), 200);
  const after = await expectJson(browser(`/collections/${browseBoard.id}`, "GET", undefined, "other"), 200);
  assert.equal(after.hasUnavailableItems, true);
  assert.deepEqual(after.items, []);
  assert.equal(JSON.stringify(after).includes(first.id), false);
  const covers = await expectJson(browser("/collections", "GET", undefined, "other"), 200);
  assert.equal(covers.data[0].itemCount, 0);
  assert.deepEqual(covers.data[0].covers, []);
  const presentation = await expectJson(browser(`/collections/${browseBoard.id}/presentation`, "GET", undefined, "other"), 200);
  assert.deepEqual(presentation.items, []);
  const projectList = await expectJson(browser(`/images?scope=PROJECT&projectId=${projectA.id}`, "GET", undefined, "member"), 200);
  assert.deepEqual(projectList.data.map(({ id }: { id: string }) => id), [first.id]);
  assert.equal((await expectJson(browser("/images", "GET", undefined, "member"), 200)).total, 0);
  assert.equal((await expectJson(browser(`/images?scope=PROJECT&projectId=${projectB.id}`), 200)).total, 0);
  const projects = await expectJson(browser("/settings/asset-projects?access=manage"), 200);
  assert.deepEqual(projects.data.map(({ id }: { id: string }) => id), [projectA.id]);
  const privateUpload = { filename: "fixture-project.png", contentType: "image/png", size: 12, scope: "PROJECT", projectId: projectA.id };
  await expectStatus(browser("/images/presign", "POST", { ...privateUpload, projectId: projectB.id }), 404);
  await expectStatus(browser("/images/presign", "POST", { ...privateUpload, visibility: "PUBLIC", rightsConfirmed: true }), 400);
  const protectedUpload = await expectJson(browser("/images/presign", "POST", privateUpload), 201);
  const pendingProject = await prisma.image.findUniqueOrThrow({ where: { id: protectedUpload.imageId } });
  assert.equal(pendingProject.projectId, projectA.id);
  assert.equal(pendingProject.dataClass, "CONFIDENTIAL");
  await expectStatus(browser(`/images/${pendingProject.id}`, "GET", undefined, "other"), 404);
  await expectStatus(browser(`/images/${pendingProject.id}`, "PATCH", { visibility: "PUBLIC", rightsConfirmed: true }), 409);
  await expectStatus(browser(`/settings/asset-projects/${projectA.id}/grants/${memberId}`, "PUT", { access: "revoke" }), 204);
  images = await expectJson(browser(`/images?scope=PROJECT&projectId=${projectA.id}`, "GET", undefined, "member"), 200);
  assert.equal(images.total, 0);
  await expectStatus(browser(`/images/${first.id}/content/preview`, "GET", undefined, "member"), 404);

  const png = await (await import("sharp")).default({
    create: { width: 4, height: 4, channels: 3, background: "#663322" },
  }).png().toBuffer();
  const presign = await expectJson(browser("/images/presign", "POST", {
    filename: "fixture-upload.png", contentType: "image/png", size: png.byteLength,
  }), 201);
  assert.equal(presign.objectKey, undefined);
  const putUrl = new URL(presign.uploadUrl);
  assert.match(putUrl.searchParams.get("X-Amz-SignedHeaders")!, /content-length;content-type;host/);
  const put = await fetch(putUrl, { method: "PUT", headers: presign.headers, body: png });
  assert.equal(put.status, 200);
  const upload = await prisma.image.findUniqueOrThrow({ where: { id: presign.imageId } });
  assert.equal(upload.source, "UPLOAD");
  const { processImage } = await import("../src/workers/process-image.js");
  async function waitForImage(id: string) {
    for (let attempt = 0; attempt < 50; attempt++) {
      const current = await prisma.image.findUniqueOrThrow({ where: { id } });
      if (current.status === "READY") return;
      if (current.status === "FAILED") throw new Error(current.errorMessage ?? "Fixture processing failed");
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error("Image processing did not finish");
  }
  if (testValkey) {
    const { Worker } = await import("bullmq");
    const { createWorkerConnection, queueConnection } = await import("../src/lib/redis.js");
    const { closeImageProcessingQueue, IMAGE_PROCESSING_QUEUE } = await import("../src/queues/image-processing.js");
    const connection = createWorkerConnection();
    const worker = new Worker(IMAGE_PROCESSING_QUEUE, processImage, { connection, concurrency: 1 });
    t.after(async () => {
      await worker.close();
      await closeImageProcessingQueue();
      await connection.quit();
      await queueConnection.quit();
    });
    const completed = await expectJson(browser(`/images/${upload.id}/complete`, "POST", {}), 202);
    assert.equal(completed.status, "QUEUED");
    await waitForImage(upload.id);
    assert.equal(objects.has(upload.objectKey), false);
    assert.match((await prisma.image.findUniqueOrThrow({ where: { id: upload.id } })).objectKey, /^images\//);
  } else {
    await prisma.image.update({ where: { id: upload.id }, data: { status: "QUEUED" } });
    await processImage({ data: { imageId: upload.id } } as never);
  }
  const processed = await prisma.image.findUniqueOrThrow({ where: { id: upload.id }, include: { variants: true } });
  assert.equal(processed.status, "READY");
  assert.equal(processed.contentHash, createHash("sha256").update(png).digest("hex"));
  assert.equal(processed.variants.length, 2);
  assert.ok(processed.variants.every(({ sourceContentHash }) => sourceContentHash === processed.contentHash));
  const tagList = await expectJson(browser("/tags"), 200);
  assert.ok(tagList.data.some(({ slug, imageCount }: { slug: string; imageCount: number }) => slug === "quadratisch" && imageCount === 1));
  assert.equal((await expectJson(browser("/tags", "GET", undefined, "other"), 200)).data
    .find(({ slug }: { slug: string }) => slug === "quadratisch")?.imageCount, 0);
  await expectStatus(browser("/backups/export", "GET", undefined, "member"), 403);
  const backup = await browser("/backups/export");
  assert.equal(backup.status, 200);
  const zip = await backup.arrayBuffer();
  const archive = await (await import("unzipper")).default.Open.buffer(Buffer.from(zip));
  const manifest = JSON.parse((await archive.files.find((entry) => entry.path === "manifest.json")!.buffer()).toString());
  assert.deepEqual(manifest.images.map(({ originalName }: { originalName: string }) => originalName), ["fixture-upload.png"]);
  assert.equal(manifest.images[0].metadata, null);
  if (testValkey) {
    const restore = () => fetch(browserOrigin + "/api/backups/import", { method: "POST",
      headers: { "content-type": "application/zip", origin: "https://suite.example.test", "x-xsrf-token": csrf,
        cookie: `mds-session=other; MDS-XSRF-TOKEN=${csrf}` }, body: zip });
    assert.equal((await expectJson(restore(), 201)).imported, 1);
    const restored = await prisma.image.findFirstOrThrow({ where: { ownerTenantId: otherTenant.id, source: "BACKUP" } });
    assert.deepEqual(objects.get(restored.objectKey)?.bytes, png);
    await waitForImage(restored.id);
    assert.equal(restored.visibility, "PRIVATE");
    assert.equal(restored.rightsConfirmedAt, null);
    assert.equal((await expectJson(restore(), 201)).skippedDuplicates, 1);
  }

  await expectStatus(browser(`/settings/asset-projects/${projectA.id}/grants/${memberId}`, "PUT", { access: "view" }), 204);
  await t.test("pairing pins the issued certificate, rotates and revokes", async () => {
    const { proofBytes, pairingChallenge } = await import("../src/integrations/pairing-contract.js");
    const harnessCheckout = process.env.AI_HARNESS_CHECKOUT;
    const harness = harnessCheckout ? await import(harnessCheckout + "/apps/backend/src/modules/security/pairing/design-protocol.ts") : null;
    const { normalizeKey } = await import("../src/integrations/credentials.js");
    const bootstrap = { key, cert };
    async function begin(previous = "", identity = bootstrap) {
      const code = randomBytes(32).toString("base64url");
      const filename = join(dir, randomUUID());
      const csr = execFileSync("openssl", ["req", "-new", "-nodes", "-newkey", "ed25519", "-subj", "/CN=Fixture",
        "-keyout", filename], { stdio: ["ignore", "pipe", "ignore"] }).toString();
      const keypair = generateKeyPairSync("ed25519");
      const delegationKey = keypair.publicKey.export({ type: "spki", format: "pem" }).toString();
      const input = { version: 1 as const, tenantId: tenant.id, peer: "fixture-peer", audience,
        purpose: "design-service-api" as const, codeHash: hash(code), csr,
        scopes: [capabilities, "library.read.metadata", "library.search"], projectIds: [projectA.id], delegationKey };
      const start = await service("/pairing/begin", previous, JSON.stringify(input), undefined, true, undefined, identity);
      assert.equal(start.status, 200, JSON.stringify(start.body));
      const challenge = pairingChallenge.parse(start.body);
      assert.deepEqual((await service("/pairing/begin", previous, JSON.stringify(input), undefined, true, undefined, identity)).body, start.body);
      const tlsKey = await readFile(filename, "utf8");
      const transcript = proofBytes(input, challenge);
      if (harness) assert.deepEqual(harness.designProofBytes(input, challenge), transcript);
      const body = { version: 1, code, exchangeId: challenge.exchangeId,
        proof: sign(null, transcript, tlsKey).toString("base64url"),
        delegationProof: sign(null, transcript, keypair.privateKey).toString("base64url") };
      return { challenge, tlsKey, keypair, delegationKey,
        exchange: (changed = {}) => service("/pairing/exchange", previous, JSON.stringify({ ...body, ...changed }), undefined, true, undefined, identity) };
    }
    const oldAccount = await createAccount("DELEGATED", [capabilities, "library.read.metadata", "library.search"]);
    const oldKey = generateKeyPairSync("ed25519");
    await expectJson(manage(`/accounts/${oldAccount.id}`, "PATCH", { grantVersion: oldAccount.grantVersion,
      trust: { issuer: "fixture-peer", publicKey: oldKey.publicKey.export({ type: "spki", format: "pem" }) } }), 200);
    const subject = "fixture-subject";
    await expectJson(manage(`/accounts/${oldAccount.id}/bindings`, "POST", { subject, userId: memberId, confirmed: true }), 201);
    const oldToken = await issue(oldAccount.id, [capabilities]);
    await activate(await expectJson(manage(`/accounts/${oldAccount.id}`), 200));
    const initial = await begin();
    assert.equal((await initial.exchange({ code: randomBytes(32).toString("base64url") })).status, 403);
    assert.equal((await initial.exchange()).body.status, "PENDING");
    const path = `/pairings/${initial.challenge.pairingId}`;
    const approval = { confirmed: true, fingerprint: initial.challenge.fingerprint, subject, userId: memberId, existingAccountId: oldAccount.id };
    await expectStatus(manage(`${path}/approve`, "POST", approval, "other"), 404);
    await expectStatus(manage(`${path}/approve`, "POST", approval), 204);
    const first = await initial.exchange();
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.equal(first.body.serviceId, oldAccount.id);
    assert.ok((await prisma.apiToken.findUniqueOrThrow({ where: { id: oldToken.token.id } })).revokedAt);
    assert.equal((await initial.exchange()).status, 409);
    const firstIdentity = { key: initial.tlsKey, cert: first.body.certificate as string };
    const firstToken = first.body.token as string;
    assert.equal((await service("/capabilities", firstToken)).status, 401);
    const outsiderKey = join(dir, "outsider-key.pem");
    const outsiderCert = execFileSync("openssl", ["req", "-x509", "-nodes", "-newkey", "ed25519", "-days", "1",
      "-subj", "/CN=MDS Fixture Outsider", "-keyout", outsiderKey], { stdio: ["ignore", "pipe", "ignore"] }).toString();
    await assert.rejects(service("/capabilities", firstToken, undefined, undefined, true, undefined,
      { key: await readFile(outsiderKey, "utf8"), cert: outsiderCert }));
    function library(enrollment: typeof initial, grant: Record<string, unknown>, identity: typeof firstIdentity, projectId: string, query?: string) {
      const body = JSON.stringify({ projectId, ...(query ? { query } : {}) });
      const operation = query ? "library.search" : "library.read.metadata";
      const route = query ? "/library/search" : "/library/images";
      const current = Math.floor(Date.now() / 1000);
      const payload = (data: unknown) => Buffer.from(JSON.stringify(data)).toString("base64url");
      const claims = { iss: "fixture-peer", aud: audience, sub: "fixture-subject", tenant: tenant.id,
        service: grant.serviceId, token: grant.tokenId, run: randomUUID(), step: randomUUID(),
        serviceGrantVersion: grant.serviceGrantVersion, tokenGrantVersion: grant.tokenGrantVersion, policyVersion: 1,
        operation, bodyHash: hash(body), iat: current, nbf: current, exp: current + 30,
        jti: randomBytes(16).toString("base64url") };
      const prefix = `${payload({ alg: "EdDSA", typ: "mds-delegation+jwt", kid: normalizeKey(enrollment.delegationKey)!.keyId })}.${payload(claims)}`;
      const proof = `${prefix}.${sign(null, Buffer.from(prefix), enrollment.keypair.privateKey).toString("base64url")}`;
      const verified = harness ? harness.designDelegation({
        issuer: claims.iss, audience: claims.aud, tenant: claims.tenant,
        service: claims.service, token: claims.token, serviceGrantVersion: claims.serviceGrantVersion,
        tokenGrantVersion: claims.tokenGrantVersion,
      }, enrollment.keypair.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
      claims.sub, claims.run, claims.step, operation, body) : proof;
      return service(route, grant.token as string, body, verified, true, undefined, identity);
    }
    await close(svc);
    svc = createHttpsServer(options, createServiceApp());
    serviceOrigin = `https://${await listen(svc)}`;
    assert.equal((await library(initial, first.body, firstIdentity, projectA.id)).status, 200);
    assert.equal((await library(initial, first.body, firstIdentity, projectB.id)).status, 403);
    assert.equal((await library(initial, first.body, firstIdentity, projectA.id, "Fixture")).status, 200);
    assert.equal((await library(initial, first.body, firstIdentity, projectB.id, "Fixture")).status, 403);
    const next = await begin(firstToken, firstIdentity);
    const updated = await next.exchange();
    assert.equal(updated.status, 200, JSON.stringify(updated.body));
    assert.equal(updated.body.generation, 2);
    const nextIdentity = { key: next.tlsKey, cert: updated.body.certificate as string };
    assert.equal((await library(next, updated.body, nextIdentity, projectA.id)).status, 200);
    assert.equal((await library(initial, first.body, firstIdentity, projectA.id)).status, 200);
    assert.equal((await library(initial, first.body, nextIdentity, projectA.id)).status, 401);
    assert.equal((await service("/pairing/revoke", firstToken, "{}", undefined, true, undefined, firstIdentity)).status, 403);
    assert.equal((await service("/pairing/revoke", updated.body.token as string, "{}", undefined, true, undefined, nextIdentity)).body.status, "REVOKED");
    assert.equal((await library(next, updated.body, nextIdentity, projectA.id)).status, 401);
    assert.equal(JSON.stringify(await expectJson(manage("/pairings"), 200)).includes(firstToken), false);
    if (externalIssuer) assert.equal(issuerRequests, 2);
  });

  if (computeFixture) await t.test("compute pairing validates asset grants and reconciles a lost submit response", async () => {
    const { maintainComputeJobs } = await import("../src/integrations/compute-jobs.js");
    await prisma.image.update({ where: { id: processed.id }, data: { projectId: projectA.id, assetScope: "PROJECT",
      dataClass: "INTERNAL", analysisAllowed: true, rightsConfirmedAt: new Date(), rightsConfirmedBy: adminId,
      policyRevision: 2 } });
    const request = { projectId: projectA.id, actorId: memberId, scopes: ["design-library-tagging"], confirmed: true };
    await expectStatus(manage("/compute/approve", "POST", { ...request, projectId: projectB.id }), 403);
    const pending = await expectJson(manage("/compute/approve", "POST", request), 202);
    assert.equal(pending.status, "PENDING");
    assert.equal((await expectJson(manage("/compute/check", "POST", {}), 200)).status, "PENDING");
    computeFixture.state.allow = true;
    const paired = await expectJson(manage("/compute/check", "POST", {}), 200);
    assert.equal(paired.status, "READY");
    assert.ok(paired.fingerprint);
    assert.equal("certificate" in paired || "token" in paired || "key" in paired, false);
    const sealed = await prisma.computePairing.findUniqueOrThrow({ where: { tenantId: tenant.id } });
    assert.ok(sealed.envelope && !sealed.envelope.includes("PRIVATE KEY"));
    await expectJson(manage("/configuration", "PUT", { ...config.settings, aiEnabled: true, pauseNewJobs: false }), 200);
    const runId = randomUUID();
    const input = { runId, projectId: projectA.id, imageId: processed.id, contentHash: processed.contentHash,
      assetRevision: 2, operation: "design-library-tagging" };
    const queue = (body: object, actor = "member") => browser("/compute/library/jobs", "POST", body, actor);
    await expectStatus(queue({ ...input, assetRevision: 1 }), 404);
    await expectStatus(queue({ ...input, contentHash: "0".repeat(64) }), 404);
    await expectStatus(queue(input, "other"), 404);
    await expectJson(queue(input), 202);
    await expectJson(queue(input), 202);
    computeFixture.state.providerAvailable = false;
    await maintainComputeJobs();
    assert.equal(computeFixture.state.submits, 0);
    computeFixture.state.providerAvailable = true;
    computeFixture.state.failSubmitResponse = true;
    await maintainComputeJobs();
    await maintainComputeJobs();
    await prisma.computePairing.update({ where: { tenantId: tenant.id }, data: { expiresAt: new Date(Date.now() + 60_000) } });
    assert.equal((await expectJson(manage("/compute/check", "POST", {}), 200)).generation, 2);
    await maintainComputeJobs();
    await maintainComputeJobs();
    assert.equal(computeFixture.state.submits, 1);
    assert.equal(computeFixture.state.cleaned, 1);
    const result = await expectJson(browser(`/compute/library/jobs/${runId}`, "GET", undefined, "member"), 200);
    assert.equal(result.status, "SUCCEEDED");
    assert.equal(result.result.observations[0].label, "Blau");
    assert.equal(result.provenance.harnessJobId, computeFixture.harnessJob);
    assert.equal(result.provenance.contentHash, input.contentHash);
    const cancelledRun = randomUUID();
    await expectJson(queue({ ...input, runId: cancelledRun }), 202);
    await expectStatus(browser(`/compute/library/jobs/${cancelledRun}/cancel`, "POST", {}, "member"), 204);
    await maintainComputeJobs();
    assert.equal((await expectJson(browser(`/compute/library/jobs/${cancelledRun}`, "GET", undefined, "member"), 200)).status, "CANCELLED");
    assert.equal(computeFixture.state.cleaned, 2);
    const expiredRun = randomUUID();
    await expectJson(queue({ ...input, runId: expiredRun }), 202);
    await prisma.computeJob.update({ where: { id: expiredRun }, data: { expiresAt: new Date(0) } });
    await maintainComputeJobs();
    assert.equal((await expectJson(browser(`/compute/library/jobs/${expiredRun}`, "GET", undefined, "member"), 200)).status, "EXPIRED");
    assert.equal(computeFixture.state.submits, 1);
    memberActive = false;
    await expectStatus(browser(`/compute/library/jobs/${runId}`, "GET", undefined, "member"), 404);
    memberActive = true;
    await expectStatus(manage("/compute/revoke", "POST", { id: paired.id }), 204);
    await expectJson(manage("/compute/check", "POST", {}), 200);
    assert.equal(computeFixture.state.revoked, true);
    await expectStatus(browser(`/compute/library/jobs/${runId}`, "GET", undefined, "member"), 404);
  });

  const audit = await expectJson(manage(`/audit?accountId=${account.id}`), 200);
  assert.ok(audit.data.some(({ operation, actorId }: { operation: string; actorId: string }) => operation === cancelRun && actorId === memberId));
  assert.ok(audit.data.some(({ reason }: { reason: string }) => reason === "REPLAY"));
  const auditExport = await expectJson(manage("/audit/export"), 200);
  const auditText = JSON.stringify(auditExport);
  for (const secret of [dtoken.secret, rotated.secret, "fixture-source", "fixture-rights", first.objectKey]) {
    assert.equal(auditText.includes(secret), false);
  }
  const otherAudit = await expectJson(manage(`/audit?accountId=${account.id}`, "GET", undefined, "other"), 200);
  assert.equal(otherAudit.data.length, 0);
});
