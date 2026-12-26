/**
 * The jobs of the Runtime whose end this browser has not told the user yet,
 * also after a reload.
 */
export function untoldJobs(storageKey: string) {
  const all = (): string[] => {
    try {
      const ids: unknown = JSON.parse(localStorage.getItem(storageKey) ?? '[]');
      return Array.isArray(ids) ? ids.filter((id) => typeof id === 'string') : [];
    } catch {
      return [];
    }
  };
  const write = (ids: string[]) => {
    try {
      localStorage.setItem(storageKey, JSON.stringify(ids));
    } catch {
      // Without storage a reloaded page does not say how the job ended.
    }
  };
  return {
    all,
    add: (id: string) => write([...all().filter((other) => other !== id), id]),
    remove: (id: string) => write(all().filter((other) => other !== id)),
  };
}
