/** How long a host may take to say whether something may be created or done. */
export const HOST_ADMISSION_TIMEOUT_MS = 5_000;

/** The host's answer; rejects when there is none in time. `hook` names it in the error. */
export async function withinAdmissionTimeout<T>(
  answer: () => Promise<T>,
  hook: string,
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`${hook} did not answer within ${HOST_ADMISSION_TIMEOUT_MS} ms`)),
      HOST_ADMISSION_TIMEOUT_MS,
    );
  });
  try {
    return await Promise.race([answer(), expired]);
  } finally {
    clearTimeout(timer);
  }
}
