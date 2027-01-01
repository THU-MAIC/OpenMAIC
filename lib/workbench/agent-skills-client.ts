/**
 * The skills of the agent as the browser calls them: the `skills` of the
 * Runtime contract, which the web server forwards under `/api/v1`. A refusal is
 * the SDK's `RuntimeApiError`.
 */
import {
  createRuntimeClient,
  operationUrl,
  type SkillListItem,
} from '@/runtime/contract/generated/sdk';
import { sendCommand } from '@/lib/utils/runtime-command';

const RUNTIME_BASE_URL = '/api';

/** No token: the web server resolves the owner from the page's own identity. */
const runtime = createRuntimeClient({
  baseUrl: RUNTIME_BASE_URL,
  fetch: (url, init) => fetch(url, { ...init, cache: 'no-store' }),
});

/** The built-in skills and the owner's own. */
export async function fetchAgentSkills(): Promise<SkillListItem[]> {
  return (await runtime.listSkills()).skills;
}

/** The text of one of the owner's skills; the built-in ones have none to read. */
export async function fetchSkillContent(id: string): Promise<string> {
  return (await runtime.getSkill({ id })).content;
}

/**
 * The text of a skill that ships with the product. The API has no such text to
 * read, but gives the skill as a zip like any other: it is the SKILL.md in it.
 */
export async function fetchBuiltinSkillContent(id: string): Promise<string> {
  const response = await fetch(skillDownloadUrl(id), { cache: 'no-store' });
  if (!response.ok) throw new Error(`The skill answered HTTP ${response.status}`);
  const { default: JSZip } = await import('jszip');
  const zip = await JSZip.loadAsync(await response.arrayBuffer());
  const file = zip.file(`${id}/SKILL.md`) ?? zip.file(/(^|\/)SKILL\.md$/)[0];
  if (!file) throw new Error('The skill has no SKILL.md');
  const text = (await file.async('string')).replace(/\r\n?/g, '\n');
  return text.replace(/^---\n[\s\S]*?\n---\n/, '').trim();
}

/** Where any skill is downloaded as a zip. */
export function skillDownloadUrl(id: string): string {
  return operationUrl(RUNTIME_BASE_URL, 'downloadSkill', { id });
}

/** The contract's limit on `fileName`. Its end says whether it is a zip. */
const MAX_FILE_NAME_LENGTH = 255;

/** Add a skill from an exported zip or a bare SKILL.md. */
export async function uploadSkill(file: File): Promise<void> {
  const body = {
    fileName: file.name.slice(-MAX_FILE_NAME_LENGTH),
    content: toBase64(new Uint8Array(await file.arrayBuffer())),
  };
  await sendCommand('add-skill', (idempotencyKey) => runtime.addSkill({ idempotencyKey, body }));
}

export async function deleteSkill(id: string): Promise<void> {
  await sendCommand('delete-skill', (idempotencyKey) =>
    runtime.deleteSkill({ id, idempotencyKey }),
  );
}

function toBase64(bytes: Uint8Array): string {
  let binary = '';
  // In parts: a call takes only so many arguments.
  for (let at = 0; at < bytes.length; at += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
  }
  return btoa(binary);
}
