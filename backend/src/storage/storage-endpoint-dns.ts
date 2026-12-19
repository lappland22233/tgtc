import { lookup as dnsLookup, type LookupAddress, type LookupOptions } from 'dns';
import { lookup as dnsLookupPromise } from 'dns/promises';
import type { LookupFunction } from 'net';
import { BadRequestException } from '@nestjs/common';

function assertEndpointNotInternal(rawUrl: string, label: string): void {
  // 延迟加载，避免与 storage-backends.service 形成初始化环
  const guards = require('./storage-backends.service') as typeof import('./storage-backends.service');
  guards.assertEndpointNotInternal(rawUrl, label);
}

function urlForResolvedAddress(address: string): string {
  return address.includes(':') ? `http://[${address}]/` : `http://${address}/`;
}

/** 对 DNS 解析出的地址复用字面量内网/元数据判定。 */
export function assertResolvedAddressNotInternal(address: string, label: string): void {
  assertEndpointNotInternal(urlForResolvedAddress(address), label);
}

/**
 * 保存/测试存储配置时解析主机名，拒绝解析到内网或元数据地址的域名。
 * 字面量校验仍由 assertEndpointNotInternal 先行完成。
 */
export async function assertEndpointResolvesSafely(rawUrl: string, label: string): Promise<void> {
  assertEndpointNotInternal(rawUrl, label);
  let host: string;
  try {
    host = new URL(rawUrl).hostname.replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  } catch {
    throw new BadRequestException(`${label} 不是合法 URL`);
  }
  let records: Array<{ address: string }>;
  try {
    records = await dnsLookupPromise(host, { all: true, verbatim: true });
  } catch {
    throw new BadRequestException(`${label} 无法解析主机名`);
  }
  if (records.length === 0) {
    throw new BadRequestException(`${label} 无法解析主机名`);
  }
  for (const record of records) {
    assertResolvedAddressNotInternal(record.address, label);
  }
}

/**
 * 请求期自定义 DNS lookup：每次建连重新解析并复检，把连接钉在当次通过校验的地址上。
 * 解析结果若漂到内网/元数据地址则失败，关闭 DNS rebinding 窗口。
 */
function normalizeLookupOptions(options: LookupOptions | number | undefined): LookupOptions {
  if (typeof options === 'number') return { family: options };
  if (options && typeof options === 'object') return options;
  return {};
}

export function createPinnedLookup(label: string): LookupFunction {
  return ((hostname: string, options: LookupOptions | number, callback: (...args: unknown[]) => void) => {
    const normalized = normalizeLookupOptions(options);
    dnsLookup(hostname, { ...normalized, all: true, verbatim: true }, (err, addresses) => {
      if (err) {
        callback(err);
        return;
      }
      const list = (Array.isArray(addresses) ? addresses : []) as LookupAddress[];
      try {
        if (list.length === 0) {
          throw new Error(`${label} 无法解析主机名`);
        }
        for (const item of list) {
          assertResolvedAddressNotInternal(item.address, label);
        }
      } catch (error) {
        callback(error);
        return;
      }
      if (normalized.all) {
        callback(null, list);
        return;
      }
      const chosen = list[0];
      callback(null, chosen.address, chosen.family);
    });
  }) as LookupFunction;
}
