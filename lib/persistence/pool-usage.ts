/**
 * What holds an owner's share of the asset pool, split by what names the bytes.
 *
 * The quota check sums every live entry of the owner's partition
 * (`ownerLibraryUsage` reads the same figure). This splits that sum three ways,
 * and each entry lands in one part only:
 *
 * - a course of the owner that references it (`document_asset_refs`),
 * - else a material of the owner that roots it (`asset_root_refs`),
 * - else the rest: an allocation no document has named yet, a reference from a
 *   root of another kind, or a course the host added without an ownership row.
 *
 * An asset two courses share is part of each course's row, so the course rows
 * can add up to more than the total. `otherBytes` keeps the books balanced: it
 * counts every entry that no course names.
 *
 * Nothing is stored. The quota check reads a live total, and a stored breakdown
 * would drift from it on every edit, regeneration, delete and expiry.
 */
import type { Queryable } from '@openmaic/storage/document/pg';

import { MATERIAL_ROOT_KIND } from '@/lib/persistence/material-roots';

export interface PoolUsageCourse {
  courseId: string;
  name: string;
  bytes: number;
  /** Live assets of the pool the course references. */
  mediaCount: number;
}

export interface OwnerPoolUsage {
  /** The figure the quota check reads: live bytes of the owner's partition. */
  usedBytes: number;
  /** Largest first. Courses with equal bytes sort by name, then id. */
  courses: PoolUsageCourse[];
  /** Pool bytes held by the owner's materials: originals and what they were parsed into. */
  materials: { count: number; bytes: number };
  /** Live bytes that no course of the owner names and no material of the owner roots. */
  otherBytes: number;
}

interface UsageRow extends Record<string, unknown> {
  used: string;
  course_bytes: string | null;
  material_count: string;
  material_bytes: string;
  courses: Array<{ id: string; name: string; bytes: string; media: string }>;
}

/**
 * One statement, so the parts and the total come from one snapshot. The two
 * owner filters are both needed: entries are keyed by the owner's asset
 * principal, courses and materials by the owner id.
 */
const BREAKDOWN_SQL = `
WITH live AS (
  SELECT entries.id, blobs.byte_size
    FROM asset_entries AS entries
    JOIN asset_blobs AS blobs ON blobs.content_hash = entries.content_hash
   WHERE entries.principal = $1 AND entries.unreferenced_at IS NULL
), course_ref AS (
  SELECT DISTINCT refs.stage_id, refs.asset_id
    FROM document_asset_refs AS refs
    JOIN stage_meta AS meta ON meta.stage_id = refs.stage_id
   WHERE meta.owner_id = $2 AND meta.deleted_at IS NULL
), by_course AS (
  SELECT stages.id, stages.name, SUM(live.byte_size) AS bytes, COUNT(*)::text AS media
    FROM course_ref
    JOIN live ON live.id = course_ref.asset_id
    JOIN document_stages AS stages ON stages.id = course_ref.stage_id
   GROUP BY stages.id, stages.name
)
SELECT (SELECT COALESCE(SUM(byte_size), 0)::text FROM live) AS used,
       (SELECT COALESCE(SUM(byte_size), 0)::text FROM live
         WHERE id IN (SELECT asset_id FROM course_ref)) AS course_bytes,
       (SELECT COUNT(*)::text FROM live
         WHERE id NOT IN (SELECT asset_id FROM course_ref)
           AND EXISTS (
             SELECT 1 FROM asset_root_refs AS roots
                   JOIN owner_material AS material ON material.id = roots.root_id
              WHERE roots.root_kind = $3 AND roots.asset_id = live.id
                AND material.owner_id = $2 AND material.deleted_at IS NULL)) AS material_count,
       (SELECT COALESCE(SUM(byte_size), 0)::text FROM live
         WHERE id NOT IN (SELECT asset_id FROM course_ref)
           AND EXISTS (
             SELECT 1 FROM asset_root_refs AS roots
                   JOIN owner_material AS material ON material.id = roots.root_id
              WHERE roots.root_kind = $3 AND roots.asset_id = live.id
                AND material.owner_id = $2 AND material.deleted_at IS NULL)) AS material_bytes,
       (SELECT COALESCE(json_agg(
                json_build_object('id', course.id, 'name', course.name,
                                  'bytes', course.bytes::text, 'media', course.media)
                ORDER BY course.bytes DESC, course.name, course.id), '[]'::json)
          FROM by_course AS course) AS courses
`;

export async function ownerPoolUsage(
  queryable: Queryable,
  ownerId: string,
  principalKey: string,
): Promise<OwnerPoolUsage> {
  const result = await queryable.query<UsageRow>(BREAKDOWN_SQL, [
    principalKey,
    ownerId,
    MATERIAL_ROOT_KIND,
  ]);
  const row = result.rows[0];
  const usedBytes = Number(row?.used ?? 0);
  const courseBytes = Number(row?.course_bytes ?? 0);
  const materialBytes = Number(row?.material_bytes ?? 0);
  return {
    usedBytes,
    courses: (row?.courses ?? []).map((course) => ({
      courseId: course.id,
      name: course.name,
      bytes: Number(course.bytes),
      mediaCount: Number(course.media),
    })),
    materials: { count: Number(row?.material_count ?? 0), bytes: materialBytes },
    otherBytes: Math.max(0, usedBytes - courseBytes - materialBytes),
  };
}
