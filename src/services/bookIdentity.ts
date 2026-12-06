import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
/** Content identities survive renames and device-specific local paths. */
export function bookIdentity(format: string, digest: Uint8Array): string {
    return `book:${format}:${bytesToHex(digest)}`;
}
export function createBookHasher() { return sha256.create(); }
