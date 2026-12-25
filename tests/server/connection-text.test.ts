import { APICallError, RetryError } from 'ai';
import { describe, expect, it } from 'vitest';

import { connectionsOf, hidingConnections, withoutConnections } from '@/lib/server/connection-text';

const connection = { apiKey: 'sk-a/b+c==', baseUrl: 'https://models.example.test:8443/v1/' };

describe('the text of a failed call', () => {
  it('has neither the key nor the address of the call, as written or inside a URL', () => {
    for (const [text, expected] of [
      ['Incorrect API key provided: sk-a/b+c==', 'Incorrect API key provided: [key]'],
      ['GET /x?key=sk-a%2Fb%2Bc%3D%3D failed', 'GET /x?key=[key] failed'],
      ['GET /x?key=sk-a%2fb%2bc%3d%3d failed', 'GET /x?key=[key] failed'],
      ['POST https://models.example.test:8443/v1/chat: 404', 'POST [address]chat: 404'],
      ['to=https%3A%2F%2Fmodels.example.test%3A8443%2Fv1', 'to=[address]'],
      ['getaddrinfo ENOTFOUND models.example.test', 'getaddrinfo ENOTFOUND [address]'],
      ['The model gpt-x does not exist', 'The model gpt-x does not exist'],
    ]) {
      expect(withoutConnections(text!, [connection])).toBe(expected);
    }
  });

  it('covers multi-part credentials, a proxy and every connection a call may use', () => {
    const text = 'id AKID1234 secret s3cr3tvalue via proxy.internal:3128 then sk-second';
    expect(
      withoutConnections(text, [
        {
          credentials: { accessKeyId: 'AKID1234', accessKeySecret: 's3cr3tvalue' },
          proxy: 'http://user:pass1@proxy.internal:3128',
        },
        { apiKey: 'sk-second' },
      ]),
    ).toBe('id [key] secret [key] via [address] then [key]');
  });

  it('leaves words alone that a placeholder key or a short host name is part of', () => {
    expect(
      withoutConnections('Cannot connect to the api', [{ apiKey: 'x', baseUrl: 'http://api:80' }]),
    ).toBe('Cannot connect to the api');
  });

  it('covers the fallback model, and the address a provider has by itself', () => {
    const connections = connectionsOf({
      resolution: {
        registryId: 'openai',
        apiKey: 'sk-first',
        fallback: { registryId: 'custom', apiKey: 'sk-second', baseUrl: 'https://second.test/v1' },
      },
    } as unknown as Parameters<typeof connectionsOf>[0]);
    expect(
      withoutConnections(
        'sk-first at https://api.openai.com/v1, then sk-second at https://second.test/v1',
        connections,
      ),
    ).toBe('[key] at [address], then [key] at [address]');
  });

  it('rewrites the thrown error itself, with the address its socket failed at', async () => {
    const socket = Object.assign(new Error('connect ECONNREFUSED 10.0.0.5:8443'), {
      address: '10.0.0.5',
      port: 8443,
    });
    const call = new APICallError({
      message: 'Cannot connect to API: connect ECONNREFUSED 10.0.0.5:8443',
      url: connection.baseUrl,
      requestBodyValues: {},
      cause: socket,
    });
    const error = new RetryError({
      message: `Failed after 3 attempts. Last error: ${call.message}`,
      reason: 'maxRetriesExceeded',
      errors: [call],
    });
    await expect(hidingConnections([connection], () => Promise.reject(error))).rejects.toBe(error);
    expect(error.message).toBe(
      'Failed after 3 attempts. Last error: Cannot connect to API: connect ECONNREFUSED [address]:8443',
    );
  });
});
