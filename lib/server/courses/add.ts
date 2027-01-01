/**
 * A course that comes with its content: the guide course, a course an earlier
 * version kept in the browser. It is written once, under an id its author
 * chose, and never over a course that is there.
 */
import { DSL_VERSION, dslVersionOf, migrate, needsMigration } from '@openmaic/dsl';
import { DocumentVersionError } from '@openmaic/storage';
import { encodeJson } from '@openmaic/storage/pg-json';

import type { AppDocument } from '@/lib/document-store/persistence-types';
import { validateAppScene, validateAppStage } from '@/lib/document-store/validators';
import { isStorableText } from '@/lib/persistence/owner-bound-document-store';
import type { AcceptedCommand } from '@/lib/persistence/runtime-commands';
import type { OwnerPrincipal } from '@/lib/server/identity/types';
import type { AddCourseBody } from '@/runtime/contract';

import { createCourseWithIdOnce } from './keyed-commands';

/** The content is not that of a course, or of another one than it is sent for. */
export class InvalidCourseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidCourseError';
  }
}

function assertValid(
  what: string,
  check: { valid: true } | { valid: false; errors: readonly { path: string; message: string }[] },
): void {
  if (check.valid) return;
  const { path, message } = check.errors[0]!;
  throw new InvalidCourseError(`${what}${path}: ${message}`);
}

/** The course as the store takes it, in the current format, or {@link InvalidCourseError}. */
export function checkNewCourse(courseId: string, body: AddCourseBody): AppDocument {
  if (!isStorableText(courseId)) throw new InvalidCourseError('the course id cannot be stored');
  if (!needsMigration(body) && dslVersionOf(body) !== DSL_VERSION) {
    throw new DocumentVersionError(
      courseId,
      'future',
      body.dslVersion,
      'The content is in a format this version does not know',
    );
  }
  // What PostgreSQL cannot hold in a text becomes U+FFFD, as in an edit.
  const { outline, ...content } = JSON.parse(encodeJson(body, 'course')) as AddCourseBody;
  let document: AppDocument;
  try {
    document = migrate(content) as unknown as AppDocument;
  } catch (error) {
    throw new InvalidCourseError(error instanceof Error ? error.message : String(error));
  }
  assertValid('stage', validateAppStage(document.stage));
  if (document.stage.id !== courseId) throw new InvalidCourseError('stage.id is another course');
  const ids = new Set<string>();
  document.scenes.forEach((scene, index) => {
    assertValid(`scenes[${index}]`, validateAppScene(scene));
    if (scene.stageId !== courseId) {
      throw new InvalidCourseError(`scenes[${index}] belongs to another course`);
    }
    if (ids.has(scene.id)) throw new InvalidCourseError('a page is named twice');
    ids.add(scene.id);
  });
  return outline
    ? { ...document, outline: outline as unknown as AppDocument['outline'] }
    : document;
}

export async function addCourseOnce(
  principal: OwnerPrincipal,
  key: string,
  courseId: string,
  body: AddCourseBody,
): Promise<AcceptedCommand> {
  return createCourseWithIdOnce(principal, key, checkNewCourse(courseId, body), body);
}
