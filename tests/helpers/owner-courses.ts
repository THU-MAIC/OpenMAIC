/**
 * Saves and deletes courses in the database, for tests about something else
 * than how a course is written. `headers` are those of the owner's requests.
 * The modules are loaded per call, as tests reset them.
 */
async function documentsOf(headers: Record<string, string>) {
  const { authenticateRequestOwner } = await import('@/lib/server/identity/with-owner');
  const { getOwnerScopedDocumentStore } =
    await import('@/lib/server/agent-runtime/owner-scoped-documents');
  const owner = await authenticateRequestOwner(new Request('http://localhost/', { headers }));
  if (!owner.ok) throw new Error(`the owner was refused: ${owner.response.status}`);
  return getOwnerScopedDocumentStore(owner.principal);
}

export async function saveCourseAs(
  headers: Record<string, string>,
  document: unknown,
): Promise<void> {
  await (await documentsOf(headers)).saveDocument(document as never);
}

export async function deleteCourseAs(
  headers: Record<string, string>,
  courseId: string,
): Promise<void> {
  await (await documentsOf(headers)).deleteDocument(courseId);
}
