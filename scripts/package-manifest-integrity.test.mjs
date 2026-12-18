import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { duplicateJsonKeys } from "./package-manifest-integrity.mjs";

const packageJsonText = await readFile(new URL("../package.json", import.meta.url), "utf8");
const packageLockText = await readFile(new URL("../package-lock.json", import.meta.url), "utf8");
const capabilityRegistryText = await readFile(new URL("../docs/architecture/interoperability-capabilities.json", import.meta.url), "utf8");

test("duplicateJsonKeys identifies repeats without flagging separate objects", () => {
  assert.deepEqual(duplicateJsonKeys('{"dependencies":{"a":"1","a":"2"}}'), ["dependencies.a"]);
  assert.deepEqual(duplicateJsonKeys('{"a":{"x":1},"b":{"x":2}}'), []);
});


test("interoperability capability registry contains no duplicate JSON keys", () => {
  assert.deepEqual(duplicateJsonKeys(capabilityRegistryText), []);
});

test("package.json contains no duplicate JSON keys", () => {
  assert.deepEqual(duplicateJsonKeys(packageJsonText), []);
});

test("package-lock.json contains no duplicate JSON keys", () => {
  assert.deepEqual(duplicateJsonKeys(packageLockText), []);
});

test("package-lock root manifest matches package.json dependencies", () => {
  const manifest = JSON.parse(packageJsonText);
  const lock = JSON.parse(packageLockText);
  assert.deepEqual(lock.packages?.[""]?.dependencies ?? {}, manifest.dependencies ?? {});
  assert.deepEqual(lock.packages?.[""]?.devDependencies ?? {}, manifest.devDependencies ?? {});
});

test("duplicateJsonKeys handles escaped quotes and backslashes in values", () => {
  const source = "{\"value\":\"escaped quote: \\\" and slash: \\\\\",\"value\":\"second\"}";
  assert.deepEqual(duplicateJsonKeys(source), ["value"]);
});

test("standalone build entry points run package integrity and relevant prebuild checks", () => {
  const manifest = JSON.parse(packageJsonText);
  const sharedPrebuild = "npm run test:package-manifest-integrity && npm run test:brand-assets";
  assert.equal(
    manifest.scripts?.["prebuild:android"],
    sharedPrebuild,
    "build:android must run package manifest integrity and brand asset gates before building",
  );
  assert.equal(
    manifest.scripts?.["prebuild:server"],
    sharedPrebuild + " && npm run test:intelligence-report-json",
    "server builds must run package integrity, brand asset, and intelligence JSON regression gates before building",
  );
  assert.equal(
    manifest.scripts?.prebuildFrontend,
    undefined,
    "frontend prebuild must use the canonical npm lifecycle key",
  );
  assert.equal(
    manifest.scripts?.["prebuild:frontend"],
    "npm run test:sonarcloud-main-findings && " + sharedPrebuild + " && npm run test:service-worker-cache && npm run test:firebase-hosting-config && npm run test:picomatch-redos && npm run test:dependency-security-exceptions && npm run test:linear-string-normalization && npm run test:accessible-dialog && npm run test:neural-openapi-drift && npm run test:public-knowledge",
    "frontend builds must verify retired service-worker cache cleanup, Firebase Hosting configuration, and Neural adapter contract drift",
  );
  assert.equal(
    manifest.scripts?.["test:sonarcloud-main-findings"],
    "node --test scripts/sonarcloud-main-findings.test.mjs",
    "the SonarCloud remediation contract test must be runnable independently",
  );
  assert.equal(
    manifest.scripts?.["test:service-worker-cache"],
    "node --test scripts/service-worker-cache.test.mjs",
    "the service-worker cache migration test must be runnable independently",
  );
  assert.equal(
    manifest.scripts?.["test:picomatch-redos"],
    "node --test scripts/picomatch-redos-regression.test.mjs",
    "the locally patched Picomatch ReDoS regression test must be runnable independently",
  );
  assert.equal(
    manifest.scripts?.["test:firebase-hosting-config"],
    "node --test scripts/firebase-hosting-config.test.mjs",
    "the Firebase Hosting config test must be runnable independently",
  );
});

test("rimraf override follows its direct dependency spec", () => {
  const manifest = JSON.parse(packageJsonText);
  assert.equal(manifest.dependencies?.rimraf, "6.1.4");
  assert.equal(manifest.overrides?.rimraf?.["."], "$rimraf");
});

test("duplicateJsonKeys detects duplicates inside nested arrays", () => {
  assert.deepEqual(
    duplicateJsonKeys('{"items":[{"name":"first","name":"second"}]}'),
    ["items[0].name"],
  );
});

test("duplicateJsonKeys rejects malformed JSON", () => {
  assert.throws(() => duplicateJsonKeys('{"value": truX}'), SyntaxError);
});

test("local Picomatch override is explicit, locked, disclosed, and excluded from the npm tarball", async () => {
  const manifest = JSON.parse(packageJsonText);
  const lock = JSON.parse(packageLockText);
  const patchDocumentation = await readFile(
    new URL("../vendor/picomatch/SECURITY-PATCH.md", import.meta.url),
    "utf8",
  );

  assert.equal(manifest.overrides?.picomatch, "file:vendor/picomatch");
  assert.equal(manifest.devDependencies?.picomatch, "file:vendor/picomatch");
  assert.equal(lock.packages?.[""]?.devDependencies?.picomatch, "file:vendor/picomatch");
  assert.equal(lock.packages?.["node_modules/picomatch"]?.resolved, "file:vendor/picomatch");
  assert.ok(patchDocumentation.includes("not an official Picomatch release"));
  assert.ok(!manifest.files?.includes("vendor/picomatch"), "the local fork must not be shipped in the npm tarball");
});


function assertProtectedDependencyFloors(packages, minimum) {
  for (const [name, floor] of Object.entries(minimum)) {
    const root = "node_modules/" + name;
    assert.ok(Object.hasOwn(packages, root), "Missing locked dependency: " + name);
    const matches = Object.entries(packages).filter(([path, entry]) =>
      path === root || path.endsWith("/" + root) ||
      (entry.name === name && /(?:^|\/)node_modules\/(?:@[^/]+\/)?[^/]+$/.test(path)));
    for (const [path, entry] of matches) {
      assert.ok(entry.name === undefined || entry.name === name, "Unexpected package identity: " + path);
    }
    for (const [path, entry] of matches) {
      assert.match(entry.version, /^\d+\.\d+\.\d+$/, path);
      const version = entry.version.split(".").map(Number);
      const firstDifference = version.findIndex((part, index) => part !== floor[index]);
      assert.ok(firstDifference === -1 || version[firstDifference] > floor[firstDifference],
        path + " must not regress below " + floor.join("."));
      assert.match(entry.integrity, /^sha512-[A-Za-z0-9+/]{86}==$/, path);
      const tarballName = name.split("/").at(-1);
      assert.equal(entry.resolved, "https://registry.npmjs.org/" + name + "/-/" + tarballName + "-" + entry.version + ".tgz", path);
    }
  }
}

test("December 2026 security remediation maintains patched transitive dependencies", () => {
  const manifest = JSON.parse(packageJsonText);
  const packages = JSON.parse(packageLockText).packages;
  const minimum = {
    minimatch: [11, 0, 10],
    tar: [8, 0, 5],
    "websocket-driver": [0, 8, 3],
    "websocket-extensions": [0, 3, 0],
    ws: [8, 23, 1],
    "fast-xml-parser": [5, 12, 1],
    "fast-xml-builder": [1, 3, 2],
  };
  assertProtectedDependencyFloors(packages, minimum);
  assert.equal(manifest.overrides?.["@capacitor/cli"]?.tar, packages["node_modules/tar"].version);
});

test("dependency security floors reject vulnerable nested copies and invalid registry metadata", () => {
  const floor = { minimatch: [11, 0, 10] };
  const root = "node_modules/minimatch";
  const nested = "node_modules/parent/node_modules/minimatch";
  const good = { version: "11.0.10", integrity: "sha512-" + "A".repeat(86) + "==",
    resolved: "https://registry.npmjs.org/minimatch/-/minimatch-11.0.10.tgz" };
  const vulnerable = { ...good, version: "11.0.5", resolved: "https://registry.npmjs.org/minimatch/-/minimatch-11.0.5.tgz" };
  assert.doesNotThrow(() => assertProtectedDependencyFloors({ [root]: good, [nested]: good }, floor));
  assert.throws(() => assertProtectedDependencyFloors({ [nested]: good }, floor), /Missing locked dependency/);
  assert.throws(() => assertProtectedDependencyFloors({ [root]: good, [nested]: vulnerable }, floor), /must not regress below/);
  assert.throws(() => assertProtectedDependencyFloors({ [root]: good, [nested]: { ...good, integrity: "invalid" } }, floor));
  assert.throws(() => assertProtectedDependencyFloors({ [root]: good, [nested]: { ...good, resolved: "https://example.invalid/pkg.tgz" } }, floor));
  assert.throws(() => assertProtectedDependencyFloors({}, floor), /Missing locked dependency/);
});

test("dependency security floors support scoped registry tarball names", () => {
  const name = "@scope/pkg";
  const path = "node_modules/" + name;
  const floor = { [name]: [1, 2, 3] };
  const entry = { version: "1.2.3", integrity: "sha512-" + "A".repeat(86) + "==",
    resolved: "https://registry.npmjs.org/@scope/pkg/-/pkg-1.2.3.tgz" };
  assert.doesNotThrow(() => assertProtectedDependencyFloors({ [path]: entry }, floor));
  assert.throws(() => assertProtectedDependencyFloors({ [path]: { ...entry,
    resolved: "https://registry.npmjs.org/@scope/pkg/-/@scope/pkg-1.2.3.tgz" } }, floor));
});


test("dependency security floors reject aliased vulnerable versions and metadata", () => {
  const name = "minimatch";
  const root = "node_modules/" + name;
  const floor = { [name]: [11, 0, 10] };
  const good = { version: "11.0.10", integrity: "sha512-" + "A".repeat(86) + "==",
    resolved: "https://registry.npmjs.org/minimatch/-/minimatch-11.0.10.tgz" };
  for (const alias of ["node_modules/mm-alias", "node_modules/parent/node_modules/@scope/mm-alias"]) {
    const entry = { ...good, name };
    assert.doesNotThrow(() => assertProtectedDependencyFloors({ [root]: good, [alias]: entry }, floor));
    assert.throws(() => assertProtectedDependencyFloors({ [root]: good, [alias]: {
      ...entry, version: "11.0.5", resolved: "https://registry.npmjs.org/minimatch/-/minimatch-11.0.5.tgz"
    } }, floor), /must not regress below/);
    assert.throws(() => assertProtectedDependencyFloors({ [root]: good, [alias]: { ...entry, integrity: "invalid" } }, floor));
    assert.throws(() => assertProtectedDependencyFloors({ [root]: good, [alias]: { ...entry, resolved: "https://example.invalid/pkg.tgz" } }, floor));
  }
  assert.throws(() => assertProtectedDependencyFloors({ [root]: { ...good, name: "other-package" } }, floor), /Unexpected package identity/);
});
