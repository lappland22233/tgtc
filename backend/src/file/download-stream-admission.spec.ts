import { DownloadResourceCoordinatorService, DOWNLOAD_ERROR_CODES, DownloadResourceException } from './download-resource-coordinator.service';

describe('DownloadResourceCoordinatorService 活跃流租约', () => {
  it('全局硬上限拒绝新流，已持有租约的流不受影响', () => {
    const service = new DownloadResourceCoordinatorService();
    service.configure({ maxActiveStreams: 2, maxActiveStreamsPerUser: 2, maxActiveStreamsPerIp: 2 });
    const first = service.acquireStreamLease({ ownerKey: 'user:a', ip: '1.1.1.1', kind: 'cached' });
    const second = service.acquireStreamLease({ ownerKey: 'user:b', ip: '1.1.1.2', kind: 'follower' });
    expect(service.activeStreamCount).toBe(2);

    expect(() => service.acquireStreamLease({ ownerKey: 'user:c', ip: '1.1.1.3' })).toThrow(DownloadResourceException);
    try {
      service.acquireStreamLease({ ownerKey: 'user:c', ip: '1.1.1.3' });
    } catch (error) {
      expect((error as DownloadResourceException).errorCode).toBe(DOWNLOAD_ERROR_CODES.STREAM_CAPACITY_EXCEEDED);
      expect((error as DownloadResourceException).getStatus()).toBe(503);
    }
    second.release();
    second.release();
    expect(service.activeStreamCount).toBe(1);
    expect(service.getSnapshot().activeStreamsByKind).toMatchObject({ cached: 1, follower: 0 });
    first.release();
    expect(service.activeStreamCount).toBe(0);
  });

  it('每用户与匿名每 IP 桶隔离，用户 A 达到上限后用户 B 仍能申请', () => {
    const service = new DownloadResourceCoordinatorService();
    service.configure({ maxActiveStreams: 10, maxActiveStreamsPerUser: 1, maxActiveStreamsPerIp: 1 });
    const a = service.acquireStreamLease({ ownerKey: 'user:a', ip: '198.51.100.1' });
    expect(() => service.acquireStreamLease({ ownerKey: 'user:a', ip: '198.51.100.1' })).toThrow(/当前账号/);
    const b = service.acquireStreamLease({ ownerKey: 'user:b', ip: '198.51.100.1' });
    const anon = service.acquireStreamLease({ ip: '203.0.113.9' });
    expect(() => service.acquireStreamLease({ ip: '203.0.113.9' })).toThrow(/当前网络/);
    expect(service.getSnapshot().streamCapacityRejections).toBe(2);
    a.release();
    b.release();
    anon.release();
    expect(service.getSnapshot().activeStreamOwners).toEqual({});
    expect(service.getSnapshot().activeStreamIps).toEqual({});
  });

  it('公开媒体可豁免匿名每 IP 桶但仍计入全局上限', () => {
    const service = new DownloadResourceCoordinatorService();
    service.configure({ maxActiveStreams: 1, maxActiveStreamsPerUser: 1, maxActiveStreamsPerIp: 1 });
    const media = service.acquireStreamLease({ ip: '203.0.113.5', kind: 'media', enforcePerIp: false });
    expect(service.getSnapshot().activeStreamsByKind.media).toBe(1);
    expect(() => service.acquireStreamLease({ ownerKey: 'user:a', ip: '203.0.113.6' })).toThrow(/服务器同时下载连接过多/);
    media.release();
  });

  it('取流方式确定后可重分类 kind，释放时只扣当前分类', () => {
    const service = new DownloadResourceCoordinatorService();
    const lease = service.acquireStreamLease({ ownerKey: 'user:a', ip: '198.51.100.1', kind: 'cached' });
    expect(service.getSnapshot().activeStreamsByKind).toMatchObject({ cached: 1, follower: 0 });
    lease.reclassify('follower');
    lease.reclassify('follower');
    expect(lease.kind).toBe('follower');
    expect(service.getSnapshot().activeStreamsByKind).toMatchObject({ cached: 0, follower: 1 });
    lease.release();
    expect(service.activeStreamCount).toBe(0);
    expect(service.getSnapshot().activeStreamsByKind.follower).toBe(0);
  });
});
