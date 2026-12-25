/** What `/api/v1/sessions/**` answers a command. */
export const sessionReceipt = (id: string, extra: object = {}): Response =>
  Response.json(
    {
      idempotencyKey: 'key',
      duplicate: false,
      resource: { type: 'session', id },
      seq: 1,
      ...extra,
    },
    { status: 202 },
  );

export const runtimeRefusal = (status: number, code: string, message = code): Response =>
  Response.json({ error: { code, message } }, { status });
