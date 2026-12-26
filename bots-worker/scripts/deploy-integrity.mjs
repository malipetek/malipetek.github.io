/** Deploy identity checks for the operator CLI (B2R low #12). */
import { createHash } from "node:crypto";

export function deployIdFor(manifestText) {
  return createHash("sha256").update(manifestText).digest("hex").slice(0, 32);
}

/**
 * Recompute the deploy id from the manifest bytes and check its slug/files
 * shape. New deploys are 32 hex; 16-hex ids from B2/B3 are still accepted.
 */
export function verifyDeployManifest(slug, manifestText, deployId) {
  let manifest;
  try {
    manifest = JSON.parse(manifestText);
  } catch {
    throw new Error(`deploy ${deployId} for ${slug} is not valid JSON`);
  }
  if (!manifest || manifest.slug !== slug) throw new Error(`deploy ${deployId} says slug "${manifest?.slug}" not "${slug}"`);
  if (!manifest.files || typeof manifest.files !== "object" || Array.isArray(manifest.files) || Object.keys(manifest.files).length === 0) {
    throw new Error(`deploy ${deployId} has no files`);
  }
  const digest = createHash("sha256").update(manifestText).digest("hex");
  if (deployId !== digest.slice(0, 32) && deployId !== digest.slice(0, 16)) {
    throw new Error(`deploy id ${deployId} does not match the manifest bytes (want ${digest.slice(0, 32)})`);
  }
  for (const [path, entry] of Object.entries(manifest.files)) {
    if (!entry || typeof entry.sha !== "string" || !/^[0-9a-f]{64}$/.test(entry.sha) || typeof entry.size !== "number" || entry.size < 0) {
      throw new Error(`deploy ${deployId} has a bad file entry: ${path}`);
    }
  }
  return manifest;
}

export function missingBlobShas(manifest, exists) {
  // exists(sha) is supplied by the caller (network or an in-memory test);
  // return the unique shas to check. Kept tiny and pure for unit tests.
  const shas = [...new Set(Object.values(manifest.files).map((entry) => entry.sha))];
  return exists ? shas.filter((sha) => !exists(sha)) : shas;
}

export function blobKey(slug, sha) {
  return `bots/${slug}/blobs/${sha}`;
}
