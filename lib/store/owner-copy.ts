/**
 * What a persisted store remembers of the server's side of its values: whose
 * they are, and what the server had when it was last heard. It is stored with
 * the values themselves, so a load can tell a change that was never saved from
 * one made on another device (`lib/owner-settings/sync.ts`).
 */
export interface OwnerCopy<Values> {
  /** `deviceOwnerKey()`: a digest, never the key itself. */
  owner: string;
  /** Absent: this owner's values are only in this browser. */
  saved?: { seq: number; values: Values };
}
