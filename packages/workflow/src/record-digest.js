import { createHash } from "node:crypto"

// Existing records bind JSON property order. Canonicalizing it requires a
// versioned migration; changing this helper alone would invalidate old receipts.
export function recordDigest(value) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex")
}
