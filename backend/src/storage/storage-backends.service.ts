import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { AlertLevel } from '../common/entities/alert.entity';
import { AlertEngineService } from '../alert/alert-engine.service';
import {
  GDriveBackendConfig,
  RemoteStorageBackendType,
  S3BackendConfig,
  StorageBackend,
  StorageBackendConfigPayload,
  WebDavBackendConfig,
} from '../common/entities/storage-backend.entity';
import { isDatabaseUniqueViolation } from '../database/database-types';
import { maskIdentifier } from '../telegram-accounts/telegram-account-view';
import { StorageAccountSchedulerService, StorageAttemptSample } from './storage-account-scheduler.service';
import { StorageCredentialService } from './storage-credential.service';
import { GDriveOAuthStore } from './gdrive-oauth-store.service';
import { StorageDriverRegistry } from './storage-driver.registry';
import { StorageAccountContext, StorageAccountError, StorageQuota } from './storage.types';
import { assertEndpointResolvesSafely } from './storage-endpoint-dns';

/** 健康字段持久化节流：同一账号最多 30s 写一次（状态迁移除外，必须立即落库） */
const HEALTH_PERSIST_THROTTLE_MS = 30_000;

export interface CreateStorageBackendInput {
  type: RemoteStorageBackendType;
  name: string;
  config: StorageBackendConfigPayload;
  credential: Record<string, unknown>;
  weight?: number;
  maxInflight?: number;
  enabled?: boolean;
  note?: string;
}

export interface UpdateStorageBackendInput {
  name?: string;
  config?: StorageBackendConfigPayload;
  weight?: number;
  maxInflight?: number;
  enabled?: boolean;
  note?: string;
}

/** 脱敏视图：绝不包含 credentialCiphertext / 明文凭据 */
export interface StorageBackendView {
  id: string;
  type: RemoteStorageBackendType;
  name: string;
  status: string;
  enabled: boolean;
  weight: number;
  maxInflight: number;
  config: StorageBackendConfigPayload | null;
  hasCredential: boolean;
  quotaTotalBytes: number | null;
  quotaUsedBytes: number | null;
  lastQuotaCheckAt: Date | null;
  lastHealthCheckAt: Date | null;
  lastSuccessAt: Date | null;
  lastFailureAt: Date | null;
  lastFailureCode: string | null;
  lastFailureSummary: string | null;
  note: string | null;
  createdAt: Date;
  updatedAt: Date;
}

/** 按后端类型校验非敏感配置（入口 400，绝不把非法配置落库） */
/**
 * C-06：存储端点 SSRF 纵深防御。
 *
 * 端点仅 SUPER_ADMIN 可配，但管理员会话被劫持后可借「连通性测试」探测云元数据
 * （169.254.169.254）或内网服务。此前只校验 http(s) 协议，地址完全不设限。
 *
 * 分级处理，避免误伤合法部署：
 * - 链路本地 / 云元数据地址**始终拒绝**（没有任何合法存储后端在这些地址上）；
 * - 环回 / 私网 / 唯一本地地址默认拒绝，但内网 MinIO、局域网 WebDAV 是真实部署形态，
 *   显式设置 STORAGE_ALLOW_PRIVATE_ENDPOINT=true 后放行。
 *
 * 局限：这里只做字面量 IP 与已知元数据主机名判定。指向内网 IP 的**域名**需要异步
 * DNS 解析才能识别，而本函数是同步校验；DNS rebinding 属残留风险，需在发起请求处
 * 另行固定解析结果才能彻底关闭。
 */
/** 解析 IPv4 点为 4 个八位组；非法返回 null */
function parseIpv4Literal(rawHost: string): number[] | null {
  const host = rawHost.replace(/^\[|\]$/g, '');
  const parts = host.split('.');
  if (parts.length !== 4) return null;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const value = Number(part);
    if (value < 0 || value > 255) return null;
    octets.push(value);
  }
  return octets;
}

/** 展开 IPv6 字面量（含 :: 压缩，URL 已转为小写压缩形式）为 8 个 16-bit 组 */
function parseIpv6Literal(rawHost: string): number[] | null {
  const host = rawHost.replace(/^\[|\]$/g, '');
  if (!host.includes(':')) return null;
  const [left, right, extra] = host.split('::');
  if (extra !== undefined) return null;
  const parseGroups = (part: string): number[] | null => {
    if (!part) return [];
    const groups: number[] = [];
    for (const piece of part.split(':')) {
      if (!/^[0-9a-f]{1,4}$/i.test(piece)) return null;
      groups.push(parseInt(piece, 16));
    }
    return groups;
  };
  const leftGroups = parseGroups(left ?? '');
  const rightGroups = parseGroups(right ?? '');
  if (!leftGroups || !rightGroups) return null;
  if (host.includes('::')) {
    if (leftGroups.length + rightGroups.length > 7) return null;
    const zeros = 8 - leftGroups.length - rightGroups.length;
    return [...leftGroups, ...Array<number>(zeros).fill(0), ...rightGroups];
  }
  return [...leftGroups, ...rightGroups].length === 8 ? [...leftGroups, ...rightGroups] : null;
}

function ipv4FromGroups(high: number, low: number): number[] {
  return [high >> 8, high & 0xff, low >> 8, low & 0xff];
}

function ipv4IsLinkLocal(octets: number[]): boolean {
  return octets[0] === 169 && octets[1] === 254;
}

function ipv4IsLoopback(octets: number[]): boolean {
  return octets[0] === 127;
}

function ipv4IsPrivate(octets: number[]): boolean {
  return octets[0] === 10
    || (octets[0] === 192 && octets[1] === 168)
    || (octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31)
    // 100.64.0.0/10：CGNAT / Tailscale / 云厂商 metadata 网段（如 100.100.100.200）
    || (octets[0] === 100 && octets[1] >= 64 && octets[1] <= 127);
}

function ipv4IsCloudMetadata(octets: number[]): boolean {
  return octets[0] === 100 && octets[1] === 100 && octets[2] === 100 && octets[3] === 200;
}

function ipv4IsUnspecified(octets: number[]): boolean {
  // 0.0.0.0/8 整体视为未指定/保留地址：Linux 上 0.0.0.1-0.255.255.255 可能路由到回环
  return octets[0] === 0;
}

export function assertEndpointNotInternal(rawUrl: string, label: string): void {
  let host: string;
  try {
    host = new URL(rawUrl).hostname.toLowerCase().replace(/^\[|\]$/g, '');
  } catch {
    throw new BadRequestException(`${label} 不是合法 URL`);
  }
  // FQDN 尾点等价于不带尾点（127.0.0.1. / localhost. 仍会解析到同一地址），先归一化
  host = host.replace(/\.+$/, '');
  const metadataHosts = new Set(['metadata.google.internal', 'metadata', 'instance-data']);
  if (metadataHosts.has(host)) {
    throw new BadRequestException(`${label} 不得指向云元数据服务`);
  }

  // 先尝试把字面量解析成 IP；IPv4 直接判定，IPv6 同时覆盖 IPv4-mapped（::ffff:a.b.c.d）
  // 与完整 fe80::/10 区间。域名仍走同步路径（DNS rebinding 由驱动层解析校验补强）。
  let ipv4: number[] | null = parseIpv4Literal(host);
  let isLinkLocal = false;
  let isLoopback = false;
  let isPrivate = false;
  let isUnspecified = false;
  const ipv6 = ipv4 ? null : parseIpv6Literal(host);
  if (ipv6) {
    const allZero = ipv6.every((group) => group === 0);
    const loopbackV6 = ipv6.slice(0, 7).every((group) => group === 0) && ipv6[7] === 1;
    // ::ffff:0:0/96 与 ::a.b.c.d（已废弃但系统仍可能按 IPv4 解释）
    if (ipv6[0] === 0 && ipv6[1] === 0 && ipv6[2] === 0 && ipv6[3] === 0 && ipv6[4] === 0
      && (ipv6[5] === 0xffff || (ipv6[5] === 0 && !loopbackV6 && !allZero))) {
      ipv4 = ipv4FromGroups(ipv6[6], ipv6[7]);
    }
    // NAT64 64:ff9b::/96 与 6to4 2002::/16：解码内嵌 IPv4 后按同一私网/元数据策略判定
    if (!ipv4 && ipv6[0] === 0x0064 && ipv6[1] === 0xff9b && ipv6[2] === 0 && ipv6[3] === 0
      && ipv6[4] === 0 && ipv6[5] === 0) {
      ipv4 = ipv4FromGroups(ipv6[6], ipv6[7]);
    } else if (!ipv4 && ipv6[0] === 0x2002) {
      ipv4 = ipv4FromGroups(ipv6[1], ipv6[2]);
    }
    // fe80::/10: 前 10 位固定为 1111111010
    const linkLocalV6 = (ipv6[0] & 0xffc0) === 0xfe80;
    // fc00::/7 唯一本地地址
    const uniqueLocalV6 = (ipv6[0] & 0xfe00) === 0xfc00;
    isUnspecified = allZero || isUnspecified;
    isLoopback = loopbackV6 || isLoopback;
    isLinkLocal = linkLocalV6 || isLinkLocal;
    isPrivate = uniqueLocalV6 || isPrivate;
    if (linkLocalV6) {
      throw new BadRequestException(`${label} 不得指向链路本地/云元数据地址（169.254.0.0/16、fe80::/10）`);
    }
  }
  if (ipv4) {
    isUnspecified = ipv4IsUnspecified(ipv4);
    isLinkLocal = ipv4IsLinkLocal(ipv4);
    isLoopback = ipv4IsLoopback(ipv4);
    isPrivate = ipv4IsPrivate(ipv4);
    if (ipv4IsCloudMetadata(ipv4)) {
      throw new BadRequestException(`${label} 不得指向云元数据服务`);
    }
    if (isUnspecified) {
      throw new BadRequestException(`${label} 不得指向未指定/保留地址（0.0.0.0/8、::）`);
    }
    if (isLinkLocal) {
      throw new BadRequestException(`${label} 不得指向链路本地/云元数据地址（169.254.0.0/16、fe80::/10）`);
    }
  }
  if (isUnspecified) {
    throw new BadRequestException(`${label} 不得指向未指定地址（0.0.0.0/::）`);
  }
  if (host === 'localhost' || isLoopback || isPrivate) {
    if (process.env.STORAGE_ALLOW_PRIVATE_ENDPOINT === 'true') return;
    throw new BadRequestException(
      `${label} 指向环回/私网地址。内网 MinIO 或局域网 WebDAV 属合法部署，`
      + '请显式设置 STORAGE_ALLOW_PRIVATE_ENDPOINT=true 后重试',
    );
  }
}

export function validateBackendConfig(type: RemoteStorageBackendType, config: unknown): StorageBackendConfigPayload {
  if (!config || typeof config !== 'object') throw new BadRequestException('config 不能为空');
  const obj = config as Record<string, unknown>;
  if (type === 's3') {
    const bucket = String(obj.bucket ?? '').trim();
    const region = String(obj.region ?? '').trim();
    if (!bucket) throw new BadRequestException('S3 配置缺少 bucket');
    if (!region) throw new BadRequestException('S3 配置缺少 region');
    const endpoint = obj.endpoint === undefined || obj.endpoint === null ? '' : String(obj.endpoint).trim();
    if (endpoint && !/^https?:\/\//i.test(endpoint)) throw new BadRequestException('S3 endpoint 必须以 http(s):// 开头');
    if (endpoint) assertEndpointNotInternal(endpoint, 'S3 endpoint');
    const result: S3BackendConfig = { bucket, region };
    if (endpoint) result.endpoint = endpoint;
    if (obj.forcePathStyle !== undefined) result.forcePathStyle = Boolean(obj.forcePathStyle);
    if (obj.prefix !== undefined && obj.prefix !== null) {
      result.prefix = String(obj.prefix).replace(/^\/+|\/+$/g, '');
    }
    return result;
  }
  if (type === 'webdav') {
    const url = String(obj.url ?? '').trim();
    if (!/^https?:\/\//i.test(url)) throw new BadRequestException('WebDAV url 必须以 http(s):// 开头');
    assertEndpointNotInternal(url, 'WebDAV url');
    const result: WebDavBackendConfig = { url: url.replace(/\/+$/, '') };
    if (obj.rootPath !== undefined && obj.rootPath !== null) {
      result.rootPath = String(obj.rootPath).replace(/^\/+|\/+$/g, '');
    }
    return result;
  }
  if (type === 'gdrive') {
    const result: GDriveBackendConfig = {};
    if (obj.rootFolderId) result.rootFolderId = String(obj.rootFolderId);
    if (obj.email) result.email = String(obj.email);
    return result;
  }
  throw new BadRequestException(`不支持的存储后端类型: ${type}`);
}

/** 按后端类型校验凭据载荷完整性（只校验存在性，错误信息不回显凭据值） */
export function validateBackendCredential(type: RemoteStorageBackendType, credential: unknown): Record<string, unknown> {
  if (!credential || typeof credential !== 'object') throw new BadRequestException('credential 不能为空');
  const obj = credential as Record<string, unknown>;
  const requireFields = (fields: string[]) => {
    for (const field of fields) {
      if (typeof obj[field] !== 'string' || !(obj[field] as string).trim()) {
        throw new BadRequestException(`凭据缺少必填字段 ${field}`);
      }
    }
  };
  if (type === 's3') requireFields(['accessKeyId', 'secretAccessKey']);
  else if (type === 'webdav') requireFields(['username', 'password']);
  else if (type === 'gdrive') requireFields(['refreshToken']);
  else throw new BadRequestException(`不支持的存储后端类型: ${type}`);
  return obj;
}

/**
 * 存储后端账号管理（事实来源 = storage_backends 表）。
 *
 * 职责：CRUD + 凭据加密托管 + 连通性测试 + 运行时上下文解析 + 健康/配额持久化。
 * 选号调度在 StorageAccountSchedulerService，传输编排在 StorageRouterService。
 *
 * 安全口径与 telegram-accounts 一致：创建即测试（失败不落库）、凭据只存密文、
 * 所有视图脱敏、撤销只清凭据停任务不删行（存量文件引用保持可诊断）。
 */
@Injectable()
export class StorageBackendsService implements OnModuleInit {
  private readonly logger = new Logger(StorageBackendsService.name);
  /** 解密上下文缓存（CRUD/轮换时失效；解密本身廉价，缓存只为省 DB 往返） */
  private readonly contextCache = new Map<string, StorageAccountContext>();
  private readonly healthPersistedAt = new Map<string, number>();

  constructor(
    @InjectRepository(StorageBackend)
    private readonly repo: Repository<StorageBackend>,
    private readonly credential: StorageCredentialService,
    private readonly scheduler: StorageAccountSchedulerService,
    private readonly registry: StorageDriverRegistry,
    private readonly oauthStore: GDriveOAuthStore,
    // 告警引擎（可选依赖）：存储池容量耗尽时复用全站告警体系（与 BOT_POOL_* 同一模式）
    @Optional() private readonly alertEngine?: AlertEngineService,
  ) {}

  async onModuleInit(): Promise<void> {
    await this.refresh();
  }

  /** 以 DB 事实同步调度器注册表（CRUD / 启停 / 撤销后必须调用） */
  async refresh(): Promise<void> {
    const rows = await this.repo.find();
    this.scheduler.syncAccounts(rows);
    this.contextCache.clear();
  }

  async list(type?: RemoteStorageBackendType): Promise<StorageBackendView[]> {
    const rows = await this.repo.find({
      where: type ? { type } : {},
      order: { createdAt: 'ASC' },
    });
    return rows.map((row) => this.toView(row));
  }

  async detail(id: string): Promise<StorageBackendView> {
    return this.toView(await this.findOrFail(id));
  }

  async findById(id: string): Promise<StorageBackend | null> {
    return this.repo.findOne({ where: { id } });
  }

  /** 创建即连通性测试（与 TG 账号「创建即 getMe，失败不落库」同口径） */
  async create(input: CreateStorageBackendInput, adminId: string, oauthRevision?: string): Promise<StorageBackendView> {
    if (!this.credential.isAvailable()) {
      throw new BadRequestException(
        '未配置 STORAGE_ENCRYPTION_KEY（32 字节 base64/hex），无法加密保存凭据，拒绝创建存储账号',
      );
    }
    const driver = this.registry.get(input.type);
    if (!driver) throw new BadRequestException(`存储驱动未装配: ${input.type}`);
    const config = validateBackendConfig(input.type, input.config);
    await this.assertConfiguredEndpointResolves(input.type, config);
    const credentialPayload = validateBackendCredential(input.type, input.credential);
    const ciphertext = this.credential.encryptCredential(credentialPayload);
    if (!ciphertext) throw new BadRequestException('凭据加密失败，拒绝创建存储账号');

    const name = String(input.name ?? '').trim();
    if (!name || name.length > 64) throw new BadRequestException('name 必填且不超过 64 字符');

    // 先用明文上下文做连通性测试（此时尚未落库）；失败直接 400，不产生半成品账号
    const probeCtx: StorageAccountContext = {
      accountId: 'pending',
      type: input.type,
      config,
      credential: credentialPayload,
    };
    const revision = input.type === 'gdrive' ? oauthRevision ?? (await this.oauthStore.settings()).revision : null;
    const probe = await driver.probeAccount(probeCtx);
    if (!probe.ok) {
      throw new BadRequestException(`存储端点连通性测试失败：${probe.error || '未知错误'}`);
    }

    const row = this.repo.create({
      type: input.type,
      name,
      config,
      status: 'active',
      enabled: input.enabled !== false,
      weight: Math.max(1, Math.floor(input.weight ?? 1)),
      maxInflight: Math.max(1, Math.floor(input.maxInflight ?? 8)),
      credentialCiphertext: ciphertext,
      credentialVersion: this.credential.cipherVersion(),
      lastHealthCheckAt: new Date(),
      lastSuccessAt: new Date(),
      note: input.note?.slice(0, 255) ?? null,
      createdBy: adminId,
      updatedBy: adminId,
    });
    try {
      const saved = revision ? await this.oauthStore.saveAccount(row, revision) : await this.repo.save(row);
      await this.refresh();
      // GDrive 创建成功后立即拉一次配额（个人账号 15GB，调度硬准入依赖它）
      if (input.type === 'gdrive') {
        await this.refreshQuota(saved.id).catch(() => {});
      }
      return this.toView(saved);
    } catch (error) {
      if (isDatabaseUniqueViolation(error)) {
        throw new BadRequestException('同一后端类型下已存在同名账号');
      }
      throw error;
    }
  }

  async update(id: string, input: UpdateStorageBackendInput, adminId: string): Promise<StorageBackendView> {
    const row = await this.findOrFail(id);
    if (row.status === 'revoked') throw new BadRequestException('账号已撤销，请先轮换凭据重新启用');
    if (input.name !== undefined) {
      const name = String(input.name).trim();
      if (!name || name.length > 64) throw new BadRequestException('name 必填且不超过 64 字符');
      row.name = name;
    }
    if (input.config !== undefined) {
      const nextConfig = validateBackendConfig(row.type, input.config);
      await this.assertConfiguredEndpointResolves(row.type, nextConfig);
      if (this.storageLocationChanged(row.type, row.config ?? {}, nextConfig)) {
        throw new BadRequestException('不能在现有账号上更改存储位置；请新建存储账号并迁移对象');
      }
      row.config = row.type === 'gdrive'
        ? {
          ...((row.config as GDriveBackendConfig | null) ?? {}),
          ...(nextConfig as GDriveBackendConfig),
        }
        : nextConfig;
    }
    if (input.weight !== undefined) row.weight = Math.max(1, Math.floor(input.weight));
    if (input.maxInflight !== undefined) row.maxInflight = Math.max(1, Math.floor(input.maxInflight));
    if (input.note !== undefined) row.note = input.note?.slice(0, 255) ?? null;
    if (input.enabled !== undefined) {
      row.enabled = Boolean(input.enabled);
      // 启停与状态机联动：停用 → disabled；重新启用且原因为停用 → active
      if (!row.enabled) row.status = 'disabled';
      else if (row.status === 'disabled') row.status = 'active';
    }
    row.updatedBy = adminId;
    try {
      const saved = await this.repo.save(row);
      await this.refresh();
      // 停用账号必须同步驱逐驱动层缓存的客户端/连接池，避免停用后仍复用旧连接
      if (!saved.enabled) {
        this.registry.get(saved.type)?.evictAccount?.(id);
        this.contextCache.delete(id);
      }
      return this.toView(saved);
    } catch (error) {
      if (isDatabaseUniqueViolation(error)) {
        throw new BadRequestException('同一后端类型下已存在同名账号');
      }
      throw error;
    }
  }

  /** 已有文件只保存账号 ID 和相对对象引用，不能在原账号上改变实际存储位置。 */
  private storageLocationChanged(
    type: RemoteStorageBackendType,
    previousConfig: StorageBackendConfigPayload | Record<string, unknown>,
    nextConfig: StorageBackendConfigPayload,
  ): boolean {
    if (type === 's3') {
      const previous = previousConfig as Partial<S3BackendConfig>;
      const next = nextConfig as S3BackendConfig;
      const normalizeEndpoint = (value?: string) => (value ?? '').trim().replace(/\/+$/, '');
      const normalizePrefix = (value?: string) => (value ?? '').replace(/^\/+|\/+$/g, '');
      return previous.bucket !== next.bucket
        || previous.region !== next.region
        || normalizeEndpoint(previous.endpoint) !== normalizeEndpoint(next.endpoint)
        || normalizePrefix(previous.prefix) !== normalizePrefix(next.prefix);
    }
    if (type === 'webdav') {
      const previous = previousConfig as Partial<WebDavBackendConfig>;
      const next = nextConfig as WebDavBackendConfig;
      return previous.url !== next.url || (previous.rootPath ?? '') !== (next.rootPath ?? '');
    }
    return false;
  }

  /** 轮换凭据（撤销账号凭此重新启用）；同样先测试后落库 */
  async rotateCredential(id: string, credentialPayload: Record<string, unknown>, adminId: string, oauthRevision?: string, email?: string): Promise<StorageBackendView> {
    if (!this.credential.isAvailable()) {
      throw new BadRequestException('未配置 STORAGE_ENCRYPTION_KEY，无法加密保存凭据，拒绝轮换');
    }
    const row = await this.findOrFail(id);
    const driver = this.registry.get(row.type);
    if (!driver) throw new BadRequestException(`存储驱动未装配: ${row.type}`);
    const validated = validateBackendCredential(row.type, credentialPayload);
    const revision = row.type === 'gdrive' ? oauthRevision ?? (await this.oauthStore.settings()).revision : null;
    const probe = await driver.probeAccount({
      accountId: row.id,
      type: row.type,
      config: row.config ?? {},
      credential: validated,
    });
    if (!probe.ok) throw new BadRequestException(`新凭据连通性测试失败：${probe.error || '未知错误'}`);
    const ciphertext = this.credential.encryptCredential(validated);
    if (!ciphertext) throw new BadRequestException('凭据加密失败，拒绝轮换');
    row.credentialCiphertext = ciphertext;
    row.credentialVersion = this.credential.cipherVersion();
    if (row.status === 'revoked') {
      row.enabled = true;
      row.status = 'active';
    } else if (row.status === 'disabled' || !row.enabled) {
      row.enabled = false;
      row.status = 'disabled';
    } else {
      row.status = 'active';
    }
    row.lastFailureCode = null;
    row.lastFailureSummary = null;
    row.updatedBy = adminId;
    const saved = revision ? await this.oauthStore.saveAccount(row, revision, email) : await this.repo.save(row);
    await this.refresh();
    // 凭据轮换后立即驱逐旧客户端缓存与上下文，后续请求必须用新凭据重建
    this.registry.get(row.type)?.evictAccount?.(id);
    this.contextCache.delete(id);
    this.scheduler.clearCooldown(id);
    return this.toView(saved);
  }

  /**
   * 撤销账号：清空凭据、停止参与新任务，但**保留行**——存量文件仍引用该账号，
   * 回源侧按 fail-closed 返回可诊断失败（绝不跨账号猜测，也绝不静默丢文件）。
   */
  async revoke(id: string, adminId: string): Promise<StorageBackendView> {
    const row = await this.findOrFail(id);
    row.status = 'revoked';
    row.enabled = false;
    row.credentialCiphertext = null;
    row.updatedBy = adminId;
    const saved = await this.repo.save(row);
    await this.refresh();
    this.registry.get(row.type)?.evictAccount?.(id);
    return this.toView(saved);
  }

  /** 连通性测试（结论写入健康字段；GDrive 顺带刷新配额） */
  async test(id: string): Promise<{ view: StorageBackendView; probe: { ok: boolean; latencyMs?: number; error?: string } }> {
    const row = await this.findOrFail(id);
    const driver = this.registry.get(row.type);
    if (!driver) throw new BadRequestException(`存储驱动未装配: ${row.type}`);
    const ctx = await this.resolveContext(id);
    if (!ctx) {
      await this.markDegraded(id, 'credential_unavailable', '凭据不可解密（根密钥缺失或已变更）');
      throw new BadRequestException('凭据不可用：请检查 STORAGE_ENCRYPTION_KEY 或轮换凭据');
    }
    await this.assertConfiguredEndpointResolves(row.type, ctx.config);
    const probe = await driver.probeAccount(ctx);
    const now = new Date();
    row.lastHealthCheckAt = now;
    if (probe.ok) {
      row.lastSuccessAt = now;
      if (row.status === 'degraded') row.status = 'active';
    } else {
      row.lastFailureAt = now;
      row.lastFailureCode = 'probe_failed';
      row.lastFailureSummary = (probe.error || '未知错误').slice(0, 500);
    }
    await this.repo.save(row);
    await this.refresh();
    if (probe.ok) this.scheduler.clearCooldown(id);
    if (probe.ok && row.type === 'gdrive') {
      await this.refreshQuota(id).catch(() => {});
    }
    return { view: this.toView(await this.findOrFail(id)), probe };
  }

  /**
   * 解析账号执行上下文（含解密凭据）。凭据不可用时返回 null 并把账号标记 degraded，
   * 调用方按「凭据不可用」处理（fail-closed，绝不抛可泄露信息的异常）。
   */
  async resolveContext(accountId: string): Promise<StorageAccountContext | null> {
    const cached = this.contextCache.get(accountId);
    if (cached) return cached;
    const row = await this.repo.findOne({
      where: { id: accountId },
      select: { id: true, type: true, config: true, status: true, credentialCiphertext: true },
    });
    if (!row || row.status === 'revoked' || !row.credentialCiphertext) return null;
    const credential = this.credential.decryptCredential<Record<string, unknown>>(row.credentialCiphertext);
    if (!credential) {
      await this.markDegraded(accountId, 'credential_unavailable', '凭据解密失败（根密钥变更或密文损坏）');
      return null;
    }
    const ctx: StorageAccountContext = {
      accountId: row.id,
      type: row.type,
      config: row.config ?? {},
      credential,
    };
    this.contextCache.set(accountId, ctx);
    return ctx;
  }

  /** 刷新账号配额（驱动支持时），写 DB + 调度器 */
  async refreshQuota(accountId: string): Promise<StorageQuota | null> {
    const row = await this.findById(accountId);
    if (!row) return null;
    const driver = this.registry.get(row.type);
    if (!driver?.getQuota) return null;
    const ctx = await this.resolveContext(accountId);
    if (!ctx) return null;
    const quota = await driver.getQuota(ctx);
    this.scheduler.updateQuota(accountId, quota);
    await this.repo.update(accountId, {
      quotaTotalBytes: quota.totalBytes,
      quotaUsedBytes: quota.usedBytes,
      lastQuotaCheckAt: new Date(),
    });
    return quota;
  }

  /**
   * 传输结果持久化（节流 30s；auth 失败立即转 degraded 并落库）。
   * 由 StorageRouterService 在每次尝试结束后调用，best-effort 绝不影响传输结论。
   */
  async recordOutcome(accountId: string, sample: StorageAttemptSample): Promise<void> {
    try {
      const now = Date.now();
      const isAuthFailure = !sample.ok && sample.failureKind === 'auth';
      const last = this.healthPersistedAt.get(accountId) ?? 0;
      if (!isAuthFailure && now - last < HEALTH_PERSIST_THROTTLE_MS) return;
      this.healthPersistedAt.set(accountId, now);
      if (sample.ok) {
        await this.repo.update(accountId, { lastSuccessAt: new Date() });
        return;
      }
      const patch: Partial<StorageBackend> = {
        lastFailureAt: new Date(),
        lastFailureCode: sample.failureKind ?? 'other',
        lastFailureSummary: this.safeSummary(sample.errorMessage),
      };
      if (isAuthFailure) {
        patch.status = 'degraded';
        await this.repo.update({ id: accountId, status: 'active' }, patch);
        await this.refresh();
        this.logger.warn(`存储账号 ${maskIdentifier(accountId)} 凭据类失败，已转 degraded（需管理员检查/轮换）`);
        return;
      }
      await this.repo.update(accountId, patch);
    } catch (error) {
      this.logger.debug(`存储账号健康持久化失败（不影响传输）：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** 驱动侧配置回填（如 GDrive 首次上传创建的根文件夹 ID）；best-effort，失败不影响传输 */
  async patchConfig(accountId: string, patch: Record<string, unknown>): Promise<void> {
    try {
      const row = await this.findById(accountId);
      if (!row) return;
      row.config = { ...(row.config ?? {}), ...patch } as StorageBackendConfigPayload;
      await this.repo.save(row);
      // 同步内存上下文（resolveContext 缓存与 DB 保持一致）
      const cached = this.contextCache.get(accountId);
      if (cached) cached.config = row.config as StorageAccountContext['config'];
    } catch (error) {
      this.logger.debug(`存储账号配置回填失败（不影响传输）：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /**
   * 配额定时刷新（每 30 分钟）：GDrive 个人账号 15GB，调度硬准入依赖最新剩余空间；
   * 其它账号在 Drive 侧删除文件释放的空间也能被及时发现。失败只告警不阻断。
   */
  @Cron('0 */30 * * * *')
  async refreshQuotaCron(): Promise<void> {
    const rows = await this.repo.find({ where: { type: 'gdrive', enabled: true } });
    for (const row of rows) {
      if (row.status !== 'active') continue;
      try {
        await this.refreshQuota(row.id);
      } catch (error) {
        const isAuth = (error instanceof StorageAccountError && error.kind === 'auth')
          || /invalid_grant/i.test(error instanceof Error ? error.message : String(error));
        if (isAuth) {
          this.logger.warn(`GDrive 账号 ${maskIdentifier(row.id)} 巡检凭据失效，转 degraded 状态`);
          await this.recordOutcome(row.id, {
            ok: false,
            failureKind: 'auth',
            errorMessage: '巡检凭据失效（需重新授权）',
          });
        } else {
          this.logger.warn(
            `GDrive 账号 ${maskIdentifier(row.id)} 配额刷新失败：${error instanceof Error ? error.message.slice(0, 120) : String(error)}`,
          );
        }
      }
    }
    // 全部可用账号配额耗尽告警（上传侧会返回可重试 503，这里保证管理端可感知）
    const active = this.scheduler.activeAccountIds('gdrive');
    if (rows.length > 0 && active.length > 0) {
      const schedulable = this.scheduler.select('gdrive', Date.now(), { requiredBytes: 1 });
      if (!schedulable) {
        this.logger.warn('GDrive 存储池当前无可用容量（全部账号配额耗尽或冷却），新上传将返回可重试 503，请扩容账号或清理空间');
        await this.raiseCapacityExhaustedAlert('gdrive', active.length);
      }
    }
  }

  /**
   * 存储池容量耗尽告警（复用 AlertEngineService，与 BOT_POOL_ALL_UNAVAILABLE 同一模式）。
   * 引擎内置原子冷却去重（30 分钟），重复触发不会刷屏；best-effort，失败只告警不阻断。
   */
  async raiseCapacityExhaustedAlert(backendType: string, activeAccounts: number): Promise<void> {
    if (!this.alertEngine) return;
    try {
      await this.alertEngine.createAlerts([{
        ruleId: 'STORAGE_CAPACITY_EXHAUSTED',
        level: AlertLevel.CRITICAL,
        title: '存储池容量耗尽',
        message: `${backendType} 存储池当前无可用容量（${activeAccounts} 个启用账号全部配额耗尽或冷却），新上传将返回可重试 503；请添加账号扩容或清理远端空间`,
        context: { backendType, activeAccounts },
      }]);
    } catch (error) {
      this.logger.warn(`存储容量告警创建失败（忽略）：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** 管理端总览：各类型账号计数 + 调度快照（脱敏） */
  async overview(): Promise<{
    accounts: StorageBackendView[];
    scheduler: ReturnType<StorageAccountSchedulerService['snapshot']>;
    driverTypes: RemoteStorageBackendType[];
    credentialAvailable: boolean;
  }> {
    return {
      accounts: await this.list(),
      scheduler: this.scheduler.snapshot(),
      driverTypes: this.registry.types(),
      credentialAvailable: this.credential.isAvailable(),
    };
  }

  toView(row: StorageBackend): StorageBackendView {
    const config = row.config ? { ...row.config } as StorageBackendConfigPayload : null;
    // GDrive 邮箱脱敏（保留首字符与域名）
    if (config && row.type === 'gdrive' && (config as GDriveBackendConfig).email) {
      const email = (config as GDriveBackendConfig).email!;
      const [local, domain] = email.split('@');
      (config as GDriveBackendConfig).email = domain
        ? `${local.slice(0, 1)}***@${domain}`
        : '***';
    }
    return {
      id: row.id,
      type: row.type,
      name: row.name,
      status: row.status,
      enabled: row.enabled,
      weight: row.weight,
      maxInflight: row.maxInflight,
      config,
      // 密文列 select:false 默认不加载；撤销时已清空凭据，故以状态判定
      hasCredential: row.status !== 'revoked',
      quotaTotalBytes: row.quotaTotalBytes === null ? null : Number(row.quotaTotalBytes),
      quotaUsedBytes: row.quotaUsedBytes === null ? null : Number(row.quotaUsedBytes),
      lastQuotaCheckAt: row.lastQuotaCheckAt,
      lastHealthCheckAt: row.lastHealthCheckAt,
      lastSuccessAt: row.lastSuccessAt,
      lastFailureAt: row.lastFailureAt,
      lastFailureCode: row.lastFailureCode,
      lastFailureSummary: row.lastFailureSummary,
      note: row.note,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }

  private async findOrFail(id: string): Promise<StorageBackend> {
    const row = await this.repo.findOne({ where: { id } });
    if (!row) throw new NotFoundException('存储账号不存在');
    return row;
  }

  /** 保存/测试前解析存储端点，拒绝域名指向内网或元数据地址。 */
  private async assertConfiguredEndpointResolves(
    type: RemoteStorageBackendType,
    config: StorageBackendConfigPayload | null | undefined,
  ): Promise<void> {
    if (!config) return;
    if (type === 's3') {
      const endpoint = (config as S3BackendConfig).endpoint;
      if (endpoint) await assertEndpointResolvesSafely(endpoint, 'S3 endpoint');
      return;
    }
    if (type === 'webdav') {
      const url = (config as WebDavBackendConfig).url;
      if (url) await assertEndpointResolvesSafely(url, 'WebDAV url');
    }
  }

  private async markDegraded(accountId: string, code: string, summary: string): Promise<void> {
    await this.repo.update({ id: accountId, status: 'active' }, {
      status: 'degraded',
      lastFailureAt: new Date(),
      lastFailureCode: code,
      lastFailureSummary: summary.slice(0, 500),
    });
    await this.refresh();
  }

  /** 失败摘要安全化：去控制字符、限长（调用方已保证不含凭据，这里兜底） */
  private safeSummary(message?: string): string | null {
    if (!message) return null;
    return message
      .replace(/[\u0000-\u001F\u007F]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 500) || null;
  }
}
