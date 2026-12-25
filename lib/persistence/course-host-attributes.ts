/**
 * What a host attached to a course when it admitted its creation
 * (`courses.authorizeCreate`, `lib/server/persistence-hooks/types.ts`).
 *
 * Written once, in the transaction that creates the course, so a row exists
 * exactly when the course does and the host attached something. Core never
 * reads it: the host does, on a connection of its own, to find the courses
 * whose `onCreated` it missed. Keyed by the course alone, so a claim of the
 * owner moves nothing here; read the current owner from `stage_meta`.
 */
import type { Queryable } from '@openmaic/storage/document/pg';
import { applySchemaMigrations, type SchemaMigrationSet } from '@openmaic/storage/pg-migrations';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS course_host_attributes (
  stage_id TEXT PRIMARY KEY REFERENCES stage_meta (stage_id) ON DELETE CASCADE,
  attributes JSONB NOT NULL CHECK (jsonb_typeof(attributes) = 'object'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
`;

export const COURSE_HOST_ATTRIBUTE_MIGRATIONS: SchemaMigrationSet = {
  store: 'course-host-attributes',
  migrations: [{ version: 1, name: 'baseline', up: SCHEMA, transaction: false }],
};

export async function ensureCourseHostAttributeSchema(queryable: Queryable): Promise<void> {
  await applySchemaMigrations(queryable, COURSE_HOST_ATTRIBUTE_MIGRATIONS);
}

export async function insertCourseHostAttributes(
  tx: Queryable,
  courseId: string,
  attributes: Readonly<Record<string, string>>,
): Promise<void> {
  await tx.query(
    'INSERT INTO course_host_attributes (stage_id, attributes) VALUES ($1, $2::jsonb)',
    [courseId, JSON.stringify(attributes)],
  );
}
