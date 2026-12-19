import { BadRequestException } from '@nestjs/common';
import {
  assertEndpointResolvesSafely,
  assertResolvedAddressNotInternal,
  createPinnedLookup,
} from './storage-endpoint-dns';

jest.mock('dns/promises', () => ({
  lookup: jest.fn(),
}));

jest.mock('dns', () => ({
  lookup: jest.fn(),
}));

const dnsPromises = jest.requireMock('dns/promises') as { lookup: jest.Mock };
const dnsCallback = jest.requireMock('dns') as { lookup: jest.Mock };

describe('storage endpoint DNS pin', () => {
  const original = process.env.STORAGE_ALLOW_PRIVATE_ENDPOINT;

  afterEach(() => {
    jest.clearAllMocks();
    if (original === undefined) delete process.env.STORAGE_ALLOW_PRIVATE_ENDPOINT;
    else process.env.STORAGE_ALLOW_PRIVATE_ENDPOINT = original;
  });

  it('解析到云元数据地址时拒绝', async () => {
    dnsPromises.lookup.mockResolvedValue([{ address: '169.254.169.254', family: 4 }]);
    await expect(assertEndpointResolvesSafely('https://evil.example', 'S3 endpoint'))
      .rejects.toBeInstanceOf(BadRequestException);
  });

  it('解析到公网地址时放行', async () => {
    dnsPromises.lookup.mockResolvedValue([{ address: '1.1.1.1', family: 4 }]);
    await expect(assertEndpointResolvesSafely('https://s3.example.com', 'S3 endpoint')).resolves.toBeUndefined();
  });

  it('解析地址复用内网判定', () => {
    delete process.env.STORAGE_ALLOW_PRIVATE_ENDPOINT;
    expect(() => assertResolvedAddressNotInternal('10.0.0.8', 'WebDAV url')).toThrow(BadRequestException);
  });

  it('lookup 的数字 family 参数会传给解析', async () => {
    dnsCallback.lookup.mockImplementation((_host: string, _options: unknown, callback: (...args: unknown[]) => void) => {
      callback(null, [{ address: '1.1.1.1', family: 4 }]);
    });
    const lookup = createPinnedLookup('S3 endpoint');
    await new Promise<void>((resolve, reject) => {
      lookup('s3.example.com', 4 as never, ((err: Error | null, address: string, family: number) => {
        if (err) reject(err);
        else {
          expect(address).toBe('1.1.1.1');
          expect(family).toBe(4);
          resolve();
        }
      }) as never);
    });
    expect(dnsCallback.lookup).toHaveBeenCalledWith(
      's3.example.com',
      expect.objectContaining({ family: 4, all: true, verbatim: true }),
      expect.any(Function),
    );
  });
});
