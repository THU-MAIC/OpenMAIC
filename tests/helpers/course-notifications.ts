/**
 * The server side of the course sync, as the suites that drive it fake it: the
 * Runtime's course reads, and the owner's notifications on a faked stream.
 */
interface FakeStream {
  readonly listeners: Map<string, ((event: { data?: string }) => void)[]>;
}

export const isSnapshotRead = (url: string) => /\/api\/v1\/courses\/[^/]+\/snapshot$/.test(url);
export const isScenesRead = (url: string) => /\/api\/v1\/courses\/[^/]+\/scenes\?/.test(url);

/** `GET /v1/courses/:id/snapshot` for these revs. */
export function snapshotBody(
  manifest: { rev: number; scenes: readonly { id: string; order: number; rev: number }[] },
  course: { id?: string; name?: string; owned?: boolean } = {},
) {
  return {
    id: 'stage-a',
    name: 'Course',
    owned: true,
    seq: manifest.rev,
    scenes: manifest.scenes.map(({ id, order, rev }) => ({
      id,
      order,
      seq: rev,
      title: '',
      type: 'slide',
    })),
    ...course,
  };
}

/** `GET /v1/courses/:id/scenes` for these scenes. */
export function scenesBody(scenes: readonly unknown[], remaining: readonly string[] = []) {
  return {
    scenes: scenes.map((content) => ({ id: (content as { id: string }).id, seq: 1, content })),
    remaining,
  };
}

function emit(stream: FakeStream, type: string, data: object): void {
  for (const listener of stream.listeners.get(type) ?? []) listener({ data: JSON.stringify(data) });
}

const attached = new WeakSet<FakeStream>();

/** The stream is up, for the first time or again, and says so once per connection. */
export function catchUp(stream: FakeStream): void {
  attached.add(stream);
  emit(stream, 'caught_up', { type: 'caught_up', from: 0, seq: 0 });
}

/** The server says the course moved: by catching up on a new connection, else by naming it. */
export function announceCourse(stream: FakeStream, rev = 0, id = 'stage-a'): void {
  if (!attached.has(stream)) {
    catchUp(stream);
    return;
  }
  emit(stream, 'resource_changed', {
    type: 'resource_changed',
    seq: 1,
    resource: { type: 'course', id },
    resourceSeq: rev,
  });
}
