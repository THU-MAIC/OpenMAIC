import { describe, expect, it } from 'vitest';
import { resolveSafeClientAliDocMindEndpoint } from '@/lib/server/alidocmind-endpoint';

const REJECTED_ENDPOINTS = [
  'http://127.0.0.1:8080',
  'internal.example.test',
  'https://docmind-api.oss-cn-hangzhou.aliyuncs.com',
  'https://docmind-api.cn-hangzhou.aliyuncs.com.example.test',
  'http://docmind-api.cn-hangzhou.aliyuncs.com',
  'https://docmind-api.cn-hangzhou.aliyuncs.com:8443',
  'https://docmind-api.cn-hangzhou.aliyuncs.com/proxy',
  'https://user@docmind-api.cn-hangzhou.aliyuncs.com',
];

describe('resolveSafeClientAliDocMindEndpoint', () => {
  it.each([
    ['docmind-api.cn-hangzhou.aliyuncs.com', 'docmind-api.cn-hangzhou.aliyuncs.com'],
    ['https://docmind-api.cn-hangzhou.aliyuncs.com/', 'docmind-api.cn-hangzhou.aliyuncs.com'],
    [' DOCMIND-API.ap-southeast-1.aliyuncs.com ', 'docmind-api.ap-southeast-1.aliyuncs.com'],
  ])('accepts %s', (input, host) => {
    expect(resolveSafeClientAliDocMindEndpoint(input)).toBe(host);
  });

  it.each(REJECTED_ENDPOINTS)('rejects %s', (input) => {
    expect(resolveSafeClientAliDocMindEndpoint(input)).toBeNull();
  });
});
