import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";

const expectedSha256 = "6d76341a1a892d05d7c4162176e69e3741f0eda1ae4765fd8ceb8b345e85b790";
const canonicalCid = "bafkreidnoy2bugujfuc5prawef3onhrxihyo3inoi5s73dhlrm2f5bnxsa";
const legacyAvatarFingerprint = "2debdba15d0c08ab78691048092e465dc74c530e3447e3f584a23e7165272c33";
const appPath = "glorifier-services-official-logo-001.png";
const read = (path, encoding) => readFile(new URL(path, import.meta.url), encoding);
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

const [sourcePng, appPng, brandRecord, header, indexHtml, manifestText, policy, projectPage, appIcon] =
  await Promise.all([
    read("../GLORIFIER SERVICES.png"),
    read("../public/" + appPath),
    read("../src/lib/brand-assets.ts", "utf8"),
    read("../src/components/Header.tsx", "utf8"),
    read("../index.html", "utf8"),
    read("../public/manifest.webmanifest", "utf8"),
    read("../BRAND_ASSET_POLICY.md", "utf8"),
    read("../public/project.html", "utf8"),
    read("../public/glorifier-app-icon.svg", "utf8"),
  ]);

test("app-served logo is the byte-identical Ethereum ERC-721 token image", () => {
  assert.equal(sourcePng.length, 55886);
  assert.equal(appPng.length, 55886);
  assert.equal(sha256(sourcePng), expectedSha256);
  assert.equal(sha256(appPng), expectedSha256);
  assert.deepEqual(appPng, sourcePng);
  assert.equal(appPng.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
  assert.equal(appPng.readUInt32BE(16), 500);
  assert.equal(appPng.readUInt32BE(20), 500);
});

test("shared brand record identifies the minted ERC-721 token image", () => {
  assert.match(brandRecord, /tokenStandard: 'ERC-721'/);
  assert.match(brandRecord, /tokenId: '1'/);
  assert.match(brandRecord, new RegExp(canonicalCid));
  assert.match(brandRecord, new RegExp(expectedSha256));
  assert.match(brandRecord, new RegExp(appPath));
  assert.doesNotMatch(brandRecord, /QmVHCtutYvhWxAsqjTCzB5ySjqA1yenAyhDAWxE2Wa91Sv/);
});

test("app header consumes the centralized local artwork path", () => {
  assert.match(header, /GLORIFIER_OFFICIAL_BRAND_ASSET/);
  assert.match(header, /import\.meta\.env\.BASE_URL/);
  assert.match(header, /object-contain/);
  assert.ok(!header.includes(legacyAvatarFingerprint));
  assert.ok(!header.includes("QmVHCtutYvhWxAsqjTCzB5ySjqA1yenAyhDAWxE2Wa91Sv"));
});

test("browser and installed-app icons use the same canonical PNG", () => {
  assert.match(indexHtml, new RegExp("%BASE_URL%" + appPath));
  assert.match(indexHtml, new RegExp(canonicalCid));
  const manifest = JSON.parse(manifestText);
  assert.equal(manifest.icons.length, 1);
  assert.equal(manifest.icons[0].src, appPath);
  assert.equal(manifest.icons[0].type, "image/png");
  assert.equal(manifest.icons[0].sizes, "500x500");
  for (const source of [indexHtml, manifestText]) {
    assert.ok(!source.includes(legacyAvatarFingerprint));
    assert.ok(!source.includes("QmVHCtutYvhWxAsqjTCzB5ySjqA1yenAyhDAWxE2Wa91Sv"));
  }
});

test("the project page and compatibility SVG use the same canonical artwork", () => {
  assert.ok(projectPage.includes(appPath));
  assert.match(projectPage, /autonomous AI enterprise/i);
  assert.ok(!projectPage.includes(legacyAvatarFingerprint));
  assert.ok(!projectPage.includes('<span class="mark" aria-hidden="true">G</span>'));
  assert.ok(appIcon.includes(appPath));
  assert.ok(!appIcon.includes(legacyAvatarFingerprint));
});

test("brand policy records the NFT-matched asset and historical hash distinction", () => {
  assert.match(policy, new RegExp(expectedSha256));
  assert.match(policy, new RegExp(canonicalCid));
  assert.match(policy, /ERC-721/);
  assert.match(policy, /0a0d5b0e485dbd4a5ed7383a7bfd288c893b22d8834680b641475c33dd9c8513/);
});

test("local brand image links in the master emblem document resolve", async () => {
  const doc = new URL("../docs/assets/master-emblem.md", import.meta.url);
  const text = await readFile(doc, "utf8");
  const links = [...text.matchAll(/\]\((\.\.?\/[^)]+\.(?:png|jpe?g))(?:[?#][^)]*)?\)/gi)];
  assert.ok(links.length >= 2, "expected both master-emblem artwork links");
  for (const [, path] of links) {
    const target = new URL(path, doc);
    assert.ok((await stat(target)).isFile(), `Missing local image: ${fileURLToPath(target)}`);
  }
});

function canonicalInventoryItems(inventory) {
  assert.ok(inventory && typeof inventory === "object" && !Array.isArray(inventory),
    "NFT image inventory must be an object");
  const fields = ["assets", "other_image_assets"];
  return fields.flatMap((field) => {
    const items = inventory[field];
    assert.ok(Array.isArray(items), `NFT image inventory ${field} must be an array`);
    assert.ok(items.length > 0, `NFT image inventory ${field} must not be empty`);
    for (const [index, item] of items.entries()) {
      const entry = `NFT image inventory ${field}[${index}]`;
      assert.ok(typeof item?.canonical_path === "string" && item.canonical_path.trim(),
        `${entry} must have a non-empty canonical_path`);
      assert.ok(Number.isSafeInteger(item.size_bytes) && item.size_bytes > 0,
        `${entry} must have a positive integer size_bytes`);
    }
    return items;
  });
}

test("malformed NFT inventory cannot silently skip canonical image checks", () => {
  const valid = [{ canonical_path: "image.png", size_bytes: 42 }];
  const baseline = { assets: valid, other_image_assets: valid };
  for (const field of ["assets", "other_image_assets"]) {
    for (const invalid of [undefined, null, {}, "image.png"]) {
      // JSON serialization omits the undefined field, as in a missing JSON key.
      const inventory = JSON.parse(JSON.stringify({ ...baseline, [field]: invalid }));
      assert.throws(() => canonicalInventoryItems(inventory),
        { name: "AssertionError", message: `NFT image inventory ${field} must be an array` });
    }
    assert.throws(() => canonicalInventoryItems({ ...baseline, [field]: [] }),
      { name: "AssertionError", message: `NFT image inventory ${field} must not be empty` });
  }
  assert.throws(() => canonicalInventoryItems(null), /inventory must be an object/);
  assert.throws(() => canonicalInventoryItems({ ...baseline, assets: [null] }),
    /assets\[0\] must have a non-empty canonical_path/);
  assert.throws(() => canonicalInventoryItems({
    ...baseline, other_image_assets: [{ canonical_path: "image.png", size_bytes: "42" }],
  }), /other_image_assets\[0\] must have a positive integer size_bytes/);
  assert.deepEqual(canonicalInventoryItems(baseline), [...valid, ...valid]);
});

const gitBlobSha = (bytes) =>
  createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");

const repositoryRoot = new URL("../", import.meta.url);
const repositoryFile = (root, path) => new URL(path.split("/").map(encodeURIComponent).join("/"), root);

// A relative path of plain segments that resolves to a file strictly inside the checkout.
// Absolute paths, drive or scheme prefixes, backslashes, empty, "." and ".." segments are refused.
function isRepositoryRelativePath(path) {
  if (typeof path !== "string" || path.length === 0 || path.length > 512) return false;
  if (path.startsWith("/") || path.includes("\\") || path.includes(":")) return false;
  if (path.split("/").some((segment) => segment === "" || segment === "." || segment === "..")) return false;
  const resolved = repositoryFile(repositoryRoot, path);
  return resolved.protocol === repositoryRoot.protocol && resolved.href.startsWith(repositoryRoot.href) &&
    resolved.href.length > repositoryRoot.href.length;
}

// The 2026-11-03 inventory stays unchanged as an observation. nft/image-relocations.json
// records canonical images moved since, each with the exact Git blob it must still hold.
function validateRelocations(record, inventory) {
  assert.equal(record?.schema_version, 1);
  assert.ok(Array.isArray(record.relocations), "relocations must be an array");
  const byPath = new Map();
  for (const item of canonicalInventoryItems(inventory)) {
    assert.ok(!byPath.has(item.canonical_path), `Duplicate inventory canonical path: ${item.canonical_path}`);
    byPath.set(item.canonical_path, item);
  }
  const moves = new Map();
  for (const move of record.relocations) {
    const item = byPath.get(move.from);
    assert.ok(item, `Relocation must name an inventory canonical path: ${move.from}`);
    assert.equal(move.git_blob_sha, item.git_blob_sha, `Relocation Git blob must match the inventory: ${move.from}`);
    assert.equal(move.size_bytes, item.size_bytes, `Relocation size must match the inventory: ${move.from}`);
    assert.ok(move.to !== move.from && isRepositoryRelativePath(move.to),
      `Relocation target must be a different path inside the repository: ${move.from}`);
    assert.ok(!moves.has(move.from), `Duplicate relocation: ${move.from}`);
    moves.set(move.from, move);
  }
  return moves;
}

async function readRelocations(inventory) {
  return validateRelocations(JSON.parse(await read("../nft/image-relocations.json", "utf8")), inventory);
}

test("relocation targets must stay inside the repository", async () => {
  const inventory = JSON.parse(await read("../nft/image-inventory-2026-11-03.json", "utf8"));
  const record = JSON.parse(await read("../nft/image-relocations.json", "utf8"));
  const [first] = record.relocations;
  for (const to of ["/tmp/outside.jpg", "../outside.jpg", "assets/../../outside.jpg", "assets//artwork/x.jpg",
    "./assets/artwork/x.jpg", "assets\\artwork\\x.jpg", "C:/outside.jpg", "file:///tmp/outside.jpg", "", first.from]) {
    assert.throws(() => validateRelocations({ ...record, relocations: [{ ...first, to }] }, inventory),
      /inside the repository/, `accepted relocation target ${JSON.stringify(to)}`);
  }
  assert.equal(validateRelocations(record, inventory).size, record.relocations.length);
});

test("historical NFT inventory canonical images still resolve in the checkout", async () => {
  const inventory = JSON.parse(await read("../nft/image-inventory-2026-11-03.json", "utf8"));
  const moves = await readRelocations(inventory);
  const root = repositoryRoot;
  // Aliases describe the frozen observation, not paths required on current main.
  for (const item of canonicalInventoryItems(inventory)) {
    const move = moves.get(item.canonical_path);
    const path = move ? move.to : item.canonical_path;
    const target = repositoryFile(root, path);
    const info = await stat(target);
    assert.ok(info.isFile(), `Not a canonical image file: ${path}`);
    assert.equal(info.size, item.size_bytes, `Canonical image size changed: ${path}`);
    if (move) assert.equal(gitBlobSha(await readFile(target)), item.git_blob_sha, `Relocated image bytes changed: ${path}`);
  }
});

test("relocated canonical images leave no copy at their old path", async () => {
  const inventory = JSON.parse(await read("../nft/image-inventory-2026-11-03.json", "utf8"));
  const root = repositoryRoot;
  for (const move of (await readRelocations(inventory)).values()) {
    await assert.rejects(stat(repositoryFile(root, move.from)), { code: "ENOENT" }, `Old path still present: ${move.from}`);
  }
});
