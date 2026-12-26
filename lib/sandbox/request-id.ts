import { customAlphabet } from 'nanoid';

const hex = customAlphabet('0123456789abcdef');
const variant = customAlphabet('89ab');

/** The sandbox and project preview require lowercase UUIDs, including over HTTP. */
export function newRequestId(): string {
  return `${hex(8)}-${hex(4)}-4${hex(3)}-${variant(1)}${hex(3)}-${hex(12)}`;
}
