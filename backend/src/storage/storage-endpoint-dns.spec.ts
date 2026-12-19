import { BadRequestException } from '@nestjs/common';
import { assertEndpointResolvesSafely, assertResolvedAddressNotInternal } from './storage-endpoint-dns';

jest.mock('dns/promises', () => ({
  lookup: jest.fn(),
}));

const dnsPromises = jest.requireMock('dns/promises') as { lookup: jest.Mock };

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
});
