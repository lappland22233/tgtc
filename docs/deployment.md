# 部署与运维

> 本文档由原 README 拆分而来；文中路径均相对仓库根，省略前缀的源码路径（如 `file/file-cache.service.ts`、`telegram-mirror/*`）相对 `backend/src/`。下载链路的超时分层与反向代理要求见 [download-and-cache.md](download-and-cache.md)，生产环境变量见 [configuration.md](configuration.md)，多实例约束见本文档「部署注意事项」。总索引见 [README](../README.md)。

---

## 环境要求

**最低硬件配置**：

- CPU：2 核
- 内存：4 GB
- 磁盘：缓存卷可用空间 ≥ **最大并发数 × 4 GiB × 2**。「最大并发数」取上游冷回源的并发口径 `FILE_DOWNLOAD_MAX_CONCURRENT_UPSTREAMS`（默认 8；开启自动扩缩容时按有效 Bot 数最多映射到 128），单个并发按 4 GiB 大文件/分卷计，×2 为峰值系数（覆盖「后端缓存 + Bot API workdir」两份本地副本并存）——默认并发下需 **≥ 64 GiB** 可用空间，预算调到 128 时需 **≥ 1024 GiB**。缓存卷与 Bot API workdir 建议分卷部署并分别配置最低余量（`FILE_CACHE_MIN_FREE_DISK_GB` 与 `--workdir-min-free-bytes`）；运行时准入参数见 [configuration.md](configuration.md)，磁盘域说明见 [download-and-cache.md](download-and-cache.md)。

**软件要求**：

- Node.js 26 LTS。开发、CI 和生产使用仓库根目录 `.node-version` 指定的 26.13.1。
- npm 12.2.3。安装 Node.js 后，在所选 Node 环境中运行 `npm install --global npm@12.2.3`。
- PostgreSQL（默认，CI 使用 19.0），或 SQLite 3（单实例，须设置 `DB_TYPE=sqlite`）
- Redis（两种数据库模式均需要，CI 使用 8.10.3）
- Telegram Bot Token 与用于存储文件的 Chat ID（两种数据库模式均必需，SQLite 只保存元数据）
- 可选：SMTP 服务
- 可选：自建或本项目二次开发的 `telegram-bot-api`

没有 `better-sqlite3` 预编译二进制的平台需要安装 Python 3、make 和 C/C++ 编译器，以便 `npm ci` 构建驱动。


## 快速开始

### 1. 创建数据库

```sql
CREATE DATABASE file_distribution;
\connect file_distribution
CREATE EXTENSION IF NOT EXISTS "uuid-ossp";
```

上述命令在 `psql` 中运行。迁移会尝试创建 `uuid-ossp`。如果运行账号没有创建扩展的权限，请在应用数据库中用有权限的账号预先创建扩展。

PostgreSQL 跨主版本升级时使用 `pg_upgrade`，或先用适配新服务器的客户端导出再恢复到新建数据库。[PostgreSQL 升级说明](https://www.postgresql.org/support/versioning/#upgrading)

给 PostgreSQL 19 实例运行备份和恢复前，确认 `pg_dump --version` 和 `pg_restore --version` 均为 19.x。备份脚本通过 `PATH` 查找这些工具。

SQLite 由应用内的驱动读取数据文件。更换驱动后的第一次启动可以沿用原 `DB_TYPE=sqlite` 和数据文件路径。SQLite 单机首次部署示例：

```env
DB_TYPE=sqlite
DB_DATABASE=./data/tgtc.sqlite
DB_SQLITE_BUSY_TIMEOUT_MS=5000
DB_MIGRATIONS_RUN=false
```

随后在 `backend` 工作目录执行 `npm run migration:run:sqlite`。相对数据库路径按进程当前工作目录解析，因此 systemd/容器/PM2 的工作目录必须固定且与迁移命令一致。

### 2. 配置并启动后端

```bash
cd backend
cp .env.example .env
npm ci
npm run migration:run
npm run start:dev
```

启动前必须编辑 `backend/.env`，至少正确设置：

- `DB_HOST`、`DB_PORT`、`DB_USERNAME`、`DB_PASSWORD`、`DB_DATABASE`
- 长度不少于 32 字符的 `JWT_SECRET`
- `TELEGRAM_BOT_TOKEN`、`TELEGRAM_CHAT_ID`
- `CORS_ORIGINS=http://localhost:5173`

如启用 Bot 入站文件直链（默认**关闭**），还需配置 `TELEGRAM_BOT_UPDATES_ENABLED=true`、`TELEGRAM_BOT_ADMIN_IDS`（初始管理员 TG 用户 ID）、`TELEGRAM_BOT_ENCRYPTION_KEY`（32 字节 base64/hex，用于直链回放），并在后台「Telegram Bot 设置」中确认站点域名。

如果配置了 `SMTP_HOST`，还必须同时配置完整 SMTP 参数以及 `SMTP_ENCRYPTION_KEY`、`SMTP_ENCRYPTION_SALT`；否则启动校验会拒绝启动。暂不使用邮件时，应移除或注释全部 SMTP 配置，并在系统认证配置中关闭依赖邮件的功能。

后端默认监听 `http://127.0.0.1:3000`。

### 3. 启动前端

```bash
cd frontend
npm ci
npm run dev
```

前端默认访问地址为 `http://localhost:5173`，Vite 将 `/api` 代理到 `http://localhost:3000`。

如需修改开发代理目标，在 `frontend/.env` 中设置：

```env
VITE_API_PROXY_TARGET=http://localhost:3000
```

生产前端固定使用同源 `/api`，不读取独立 API 基址。


## 从源码部署 2.2.0

在单独的源码目录构建已经选定的提交。仓库根目录的 `VERSION` 随后端一起部署，`/api/version` 读取该文件。前端产物放在相邻的 `frontend/dist/`。以下示例中的路径需换成实际绝对路径。

```bash
SOURCE=/srv/tgtc-2.2.0
cd "$SOURCE"
test "$(node --version)" = "v$(cat .node-version)"
test "$(npm --version)" = "12.2.3"
bash scripts/release/check-version.sh
(cd frontend && npm ci --include=dev && npm run build)
(cd backend && npm ci --include=dev && npm run build && npm run build:data-migrator)
```

使用自建 Bot API 的实例还需构建本仓库的 C++ 服务。以下 Linux x86_64 示例与 CI 使用相同的 CMake 4.5.1、OpenSSL 4.1.0 和 zlib 1.4。安装 C/C++ 编译器、make、gperf、Perl、curl、pkg-config 和系统 CA 证书后运行。依赖会构建到独立目录，二进制运行时须保留该目录。[原生构建依赖脚本](../scripts/setup-bot-api-build-deps.sh)

```bash
NATIVE_DEPS="$SOURCE/telegram-bot-api/build/native-deps"
bash "$SOURCE/scripts/setup-bot-api-build-deps.sh" "$NATIVE_DEPS"
"$NATIVE_DEPS/cmake/bin/cmake" -S "$SOURCE/telegram-bot-api" -B "$SOURCE/telegram-bot-api/build" \
  -DCMAKE_BUILD_TYPE=Release -DBUILD_TESTING=OFF \
  -DOPENSSL_ROOT_DIR="$NATIVE_DEPS/libs" -DZLIB_ROOT="$NATIVE_DEPS/libs"
"$NATIVE_DEPS/cmake/bin/cmake" --build "$SOURCE/telegram-bot-api/build" --target telegram-bot-api --parallel 1
```

后端服务工作目录决定相对 SQLite 路径和 `tmp/` 的位置。首次部署可将 `backend/.env.example` 复制到工作目录的 `.env` 后填写。设置 `NODE_ENV=production`、`DB_SYNCHRONIZE=false`，用下面的命令手工迁移时可设置 `DB_MIGRATIONS_RUN=false`。从既有实例升级时应保留原配置与工作目录。

```bash
SOURCE=/srv/tgtc-2.2.0
APP_WORKDIR=/var/lib/tgtc/backend
APP_ENV="$APP_WORKDIR/.env"
NODE=$(command -v node)
cd "$APP_WORKDIR"
DOTENV_CONFIG_PATH="$APP_ENV" "$NODE" -r "$SOURCE/backend/node_modules/dotenv/config" \
  "$SOURCE/backend/node_modules/typeorm/cli.js" migration:run -d "$SOURCE/backend/dist/database/data-source.js"
```

用系统服务启动 `$NODE $SOURCE/backend/dist/main.js`。服务的 `WorkingDirectory` 和 `EnvironmentFile` 应与迁移使用的实际路径相同。进程默认在 127.0.0.1 监听，并通过同源站点提供前端和 `/api`。systemd 部署可运行 `bash "$SOURCE/scripts/release/health-check.sh"` 检查服务、数据库、前端和版本。非默认监听地址请设置 `TGTC_API_URL` 和 `TGTC_FRONTEND_URL`。

`/api/health` 同时探活数据库与 Redis：Redis 不可用时 Bull 的上传、镜像、指标与告警任务会全部静默停摆，因此探针返回 503 而不是「数据库正常即绿」。`health-check.sh` 会一并断言 `database` 与 `redis` 两个字段。

### 定时备份（必须启用）

只在升级窗口手工备份会让两次升级之间的 RPO 不可控：期间发生数据库损坏或误删将没有近期恢复点。仓库提供 systemd 单元样例，安装后每日自动备份并保留 14 天。

```bash
# 1) 按实际部署修改单元中的 ExecStart 脚本路径（checkout 与 /opt 布局不同）
sudo install -m 0644 "$SOURCE/scripts/release/systemd/tgtc-backup.service" /etc/systemd/system/
sudo install -m 0644 "$SOURCE/scripts/release/systemd/tgtc-backup.timer" /etc/systemd/system/
sudo systemctl edit tgtc-backup.service   # 或直接改 ExecStart 指向实际 $SOURCE

# 2) 配置部署相关变量（缺失时用脚本内默认值）
sudo install -d -m 0700 /etc/tgtc
sudo tee /etc/tgtc/backup.env >/dev/null <<'EOF'
TGTC_INSTALL_ROOT=/opt/tgtc
TGTC_BACKEND_WORKDIR=/opt/tgtc/runtime/backend
TGTC_ENV_FILE=/opt/tgtc/runtime/backend/.env
TGTC_BACKUP_KEEP_DAYS=14
EOF
sudo chmod 0600 /etc/tgtc/backup.env

# 3) 启用并立即验证一次
sudo systemctl daemon-reload
sudo systemctl enable --now tgtc-backup.timer
sudo systemctl start tgtc-backup.service
systemctl list-timers tgtc-backup.timer
journalctl -u tgtc-backup.service -n 50 --no-pager
```

注意事项：

- **PostgreSQL** 分支在线备份（`pg_dump --format=custom` + `pg_restore --list` 校验），不停服。
- **SQLite** 分支需要一致性快照，脚本会自行 `systemctl stop` 目标服务并在退出时恢复；因此单元刻意不绑定 `Requires=tgtc.service`。请把 `OnCalendar` 安排在业务低峰。
- 脚本用 `flock -n` 拒绝并发运维操作，与手工升级窗口撞车时以退出码 5 退让。这是预期行为，但**必须有人看结果**：核对 `systemctl list-timers` 的 LAST/NEXT、`journalctl -u tgtc-backup.service`，以及 `$TGTC_INSTALL_ROOT/.tgtc-ops/history.log` 中的 `backup ok` 记录。
- 备份产物含完整数据库内容，单元以 `UMask=0077` 收紧权限；备份根目录必须位于持久安装根内且不得为符号链接（脚本会校验）。
- **定期做恢复演练**：PostgreSQL 在空库上 `pg_restore --exit-on-error --single-transaction -d 恢复库 database.pg.dump`；SQLite 用备份文件作新库并跑 `PRAGMA integrity_check`，再核对关键表行数。只有演练通过才算备份可用。

### 从 1.x 手工升级

1. 在维护窗口前完成新源码构建。记录现有 `systemctl cat tgtc.service`、Node 路径、旧提交和 `VERSION`。源码原地 checkout 常以旧仓库的 `backend/` 为工作目录，先把新提交构建到旁边的目录，避免尚在运行的进程与 `npm ci` 或重编译共用依赖。旧预编译部署通常从 `/opt/tgtc/current/bin/tgtc` 启动，可用 `readlink -f /opt/tgtc/current` 和 `cat /opt/tgtc/current/VERSION` 确认旧版本。

   **核对发行产物完整性**（自动更新与验签脚本已退役，手工升级必须自行校验，否则完整性只依赖 git 传输安全）：

   ```bash
   git -C "$SOURCE" fetch --tags origin
   git -C "$SOURCE" verify-tag "v$(cat "$SOURCE/VERSION")"   # 签名标签；无签名时改用下一行
   git -C "$SOURCE" rev-parse HEAD                            # 与发布记录/CI 产物指纹逐字核对
   git -C "$SOURCE" status --porcelain                        # 必须为空：部署树不得有本地改动
   (cd "$SOURCE/backend" && npm ci && npm run build)           # 依赖按 package-lock 精确安装
   ```

   若发布方提供 `SHA256SUMS`，先 `sha256sum -c SHA256SUMS` 再构建。核对不通过时停止升级，不要继续迁移。
2. 核对并保留原工作目录、`.env`、上传暂存、缓存、Redis 持久化和 Telegram Bot API 的 `--dir`、`--temp-dir`。历史 `file_id` 依赖原 Bot 工作目录及凭据。先关闭旧更新入口，确认没有进行中的运维任务，再停后端以及其他会写该数据库的进程。
3. 后端停写后运行备份并验证。以下示例针对旧 `/opt` 布局；原地 checkout 请将 `TGTC_BACKEND_WORKDIR` 改为实际旧工作目录，`TGTC_VERSION_FILE` 改为旧源码的 `VERSION`。备份根目录应位于持久安装根内。脚本会输出本次备份的确切路径。

   ```bash
   sudo systemctl stop tgtc.service
   TGTC_INSTALL_ROOT=/opt/tgtc TGTC_BACKEND_WORKDIR=/opt/tgtc/runtime/backend \
     TGTC_VERSION_FILE=/opt/tgtc/current/VERSION bash "$SOURCE/scripts/release/backup.sh"
   (cd "/opt/tgtc/backups/本次备份目录" && sha256sum -c SHA256SUMS)
   ```

4. 在同一停写窗口内，按上节命令对实际数据库运行新源码迁移。旧 `/opt` 实例通常使用 `APP_WORKDIR=/opt/tgtc/runtime/backend`，并保留其中的 `.env` 与 SQLite 文件。先确认迁移命令成功，再调整服务。
5. 对旧预编译部署用 `systemctl edit tgtc.service` 指向源码的后端入口，保留原运行账号和工作路径。示例中的 Node 路径须指向已安装的 Node.js 26。

   ```ini
   [Service]
   WorkingDirectory=/opt/tgtc/runtime/backend
   EnvironmentFile=/opt/tgtc/runtime/backend/.env
   ExecStart=
   ExecStart=/usr/local/bin/node /srv/tgtc-2.2.0/backend/dist/main.js
   ```

   使用本仓库 Bot API 的实例应同时把其单元的可执行文件替换为新构建，保留原有启动参数、目录和凭据。执行 `systemctl daemon-reload`，先重启需要更新二进制的本地 Bot 服务，再启动后端，运行健康检查，确认 `/api/version` 为 `2.2.0`。
6. 迁移、启动或健康检查失败时停止后端并保留日志。2.0.1 调整了授权唯一索引，SQLite 还会归并时间键。恢复到 1.x 时，先从本次备份恢复数据库，再切回原程序及服务配置。PostgreSQL 可在空数据库上运行 `pg_restore --exit-on-error --single-transaction -d 恢复库 database.pg.dump`；SQLite 可用备份文件作新库并运行 `PRAGMA integrity_check`。核对连接配置、数据和版本后再恢复写入。独立 SQLite 备份只会重启它自己停下的服务。

### 退役旧自动更新组件

在已有 1.x 主机上检查 `systemctl list-units --all 'tgtc-update@*.service'` 及相关 timer、cron 和独立更新进程。关闭旧管理入口，确认正在运行的任务已结束并核对当前运行版本，再停用实际存在的专用 timer 或外部调度。保留服务器的历史日志、更新任务记录和备份。

如部署过旧模板，将 `/etc/systemd/system/tgtc-update@.service` 及其专用 drop-in、`/etc/sudoers.d/tgtc-update`、`/etc/polkit-1/rules.d/49-tgtc-update.rules` 移至仅管理员可读的归档目录。若授权规则写在共用 sudoers 文件中，用 `visudo` 仅移除旧更新器的命令授权。随后执行 `visudo -c`、`systemctl daemon-reload` 和 `systemctl mask tgtc-update@.service`，并核对该模板已停用。单独安装过的 updater 脚本可在撤销其调度与权限后归档。数据库中的历史 `update_tasks` 保留供迁移和审计，2.0.1 的服务不会重放这些任务。

### PostgreSQL 转 SQLite

在新源码后端运行 `npm run build:data-migrator`。停止源库业务写入，保留源数据库备份，从旧服务的工作目录运行工具。目标必须是新的 SQLite 文件。

```bash
cd "$APP_WORKDIR"
DOTENV_CONFIG_PATH="$APP_WORKDIR/.env" MIGRATION_TARGET="$APP_WORKDIR/data/converted.sqlite" \
  "$NODE" "$SOURCE/backend/dist-migrator/build-data-migrator.js"
```

核对目标旁边的 `.migration-report.json` 中的逐表行数、结构和完整性检查。将后端的 `DB_TYPE` 与 `DB_DATABASE` 指向已验证的 SQLite，启动后再次检查健康状态、版本和关键业务数据。


## 部署注意事项

1. **持久化目录**：后端需要对工作目录下的 `tmp/` 有读写权限。该目录包含：
   - `tmp/Cache`：下载缓存
   - `tmp/uploads`：异步上传与分片临时文件
   - `tmp/thumbnails`：缩略图
   - `tmp/logs`：应用日志
2. **反向代理**：正确设置 `X-Forwarded-For` 和 `X-Forwarded-Proto`，并匹配 `TRUST_PROXY_HOPS`。Node 必须监听 `127.0.0.1`（`.env.example` 默认值），由反向代理暴露公网。
3. **大文件**：提高代理请求体限制和读写超时；下载链路应关闭不必要的代理缓冲并透传 Range 请求。
4. **HTTPS**：设置 `SECURE_COOKIE=true`，配置明确的 `CORS_ORIGINS`，不要使用通配符。若 TLS 在反向代理终止，必须显式设置 `SECURE_COOKIE=true`，或设置 `TRUST_PROXY_HOPS`（让 Express 的 `trust proxy` 依据 `X-Forwarded-Proto` 推导 `req.secure`）。后端**不再直接读取** `X-Forwarded-Proto`；未配置上述任一项时 HTTPS 下会话 Cookie 将缺少 `Secure` 标志，可能导致登录/分享/XSRF 异常。启动预检会对生产环境下的不安全组合发出明确告警（见下）。
5. **迁移**：生产环境保持 `DB_SYNCHRONIZE=false`，部署前运行 `npm run migration:run`。
6. **多实例：当前版本不支持**。本版本必须**单后端实例**部署（PostgreSQL + Redis + Telegram Bot API 可共享，但后端进程只能有一个）。原因是核心链路上仍有进程内内存态，多实例会直接导致功能异常：
   - 分片上传会话（`chunk-upload.service.ts` 的 `sessions`）：实例 A 创建的会话分片落到实例 B 会 `session not found`，大文件分片上传**随机失败**；
   - 缓存冷回源 single-flight（`cache-session-coordinator.ts` 的 `buildSessions`/`spoolSessions`）：多实例会重复向 Telegram 回源同一文件、重复写盘，去重失效；
   - 上传任务态（`upload-job.service.ts` 的 `jobs`）与合并并发信号量（`mergeSemaphorePerUser`）：进程重启即丢失、跨实例不共享；
   - 缩略图构建去重（`thumbnail.service.ts` 的 `thumbnailBuilds`）及其他进程内 Map；
   - 文件缓存 `tmp/Cache`、缩略图 `tmp/thumbnails` 与冷回源 spool 均为**实例本地磁盘**。

   `FILE_CACHE_NO_CACHE_MODE=true` 可跳过磁盘缓存，但**不能**解决上述会话/任务/单飞的内存态问题。需要多实例前必须先完成 Redis 外置专项（把分片上传会话、上传任务态、缓存冷回源 single-flight 与缩略图构建去重外置到 Redis 等共享存储）。若误配多实例，启动预检会输出高可见度错误（`CLUSTER_MODE` 相关校验）。
7. **优雅退出**：应用已启用 Nest shutdown hooks；进程管理器应发送可处理的终止信号并给予日志 flush 时间。

HTTP 服务器参数：活动连接空闲超时默认 `240` 秒（`HTTP_IDLE_TIMEOUT_SECONDS`，需大于缓存空闲超时和首字节超时且小于外层 Nginx `proxy_read_timeout`，模板默认 `270s`）、Keep-Alive 65 秒、请求头超时 66 秒；上传端点另行禁用请求超时。生产预检会提示首字节 >= Node 空闲、Node 空闲 <= 缓存空闲等冲突配置，避免无原因断流。

## HTTP/3、HTTP/2 与 CDN + Nginx 边界

生产拓扑按“浏览器 → CDN → Nginx → 单实例 Node”设计：

- 浏览器到 CDN、CDN 到 Nginx：按各段能力优先 HTTP/3（QUIC/UDP 443），其次 HTTP/2（TLS/TCP 443），失败自动回退 HTTP/1.1。CDN 若支持回源 H3 可开启；不支持则明确固定 H2，不能宣称整链 H3。
- Nginx 到本机 Node：保持 `127.0.0.1` HTTP/1.1，Nest/Express 不监听 TLS/QUIC；前端使用同源相对 `/api`，无需协议分支。
- 配置参考：`scripts/release/nginx-download.conf.template`。启用 QUIC 前先核对 `nginx -V` 的 HTTP/3 模块与 TLS 库，并按现网 Nginx 版本选择 `http2 on`/`listen ... http3` 写法；同一 IP:443 多站点时只让首个 server 保留 `reuseport`。初始关闭 0-RTT，避免写请求与下载重放。`Alt-Svc` 只用于客户端直连源站验证，CDN 场景由 CDN 管理客户端侧通告。
- CDN 对下载关闭缓存/缓冲/压缩改写，透传 `206/416`、`Range`/`If-Range`、`Retry-After`、`X-Tgtc-Error-Code`，响应开始后不对失败流自动重试；源站仅允许 CDN 网段回源并正确还原客户端 IP。
- 可信代理：Nginx 只信任 CDN 回源网段发来的真实 IP 头；后端 `TRUST_PROXY_HOPS` 必须等于实际可信层数（CDN + Nginx 通常为 2），避免分享/登录态/限流全部落入 CDN 单一 IP 桶或被伪造 XFF。
- HTTP/2/3 仅降低客户端到边缘的连接数，源站流数、FD、内存不变；应用层三层活跃流硬上限仍是并发控制权威。回滚顺序：CDN 回源降 H2 → 停止源站 `Alt-Svc` → 关闭 UDP QUIC；TCP 上的 H2/H1.1 始终保留，Node 无需降级。
- 部署后执行 `scripts/release/check-download-proxy.sh`：默认协议与 `curl --http2` 分别复测 Range/If-Range/206/416；`curl` 具备 HTTP/3 能力时追加 `--http3-only` 探针，无法建立 QUIC 记失败。`curl` 无 H3 能力时记未验证；设置 `TGTC_REQUIRE_HTTP3=1` 时视为失败。



## 运维观测告警（dead-man switch）

以下三条告警由**进程内** `@Cron`（每 5 分钟）驱动，刻意不挂在 Bull 上——Redis 挂掉时 Bull 全部任务静默停摆，若观测本身也依赖队列就永远看不到故障。

| 规则 ID | 级别 | 触发条件 |
| --- | --- | --- |
| `OPS_DISK_LOW` | critical | 缓存盘或上传暂存盘可用空间低于 2 GiB，或目录不可探测 |
| `OPS_UPLOAD_QUEUE_BACKLOG` | warning | 上传/校验队列 waiting+delayed > 200，或 failed > 50 |
| `OPS_SCHEDULER_STALLED` | critical | Redis 探测失败，或指标聚合队列 waiting+delayed > 10（该队列每分钟应被消费一次） |
| `OPS_PERIODIC_TASK_STALLED` | critical | 进程内周期任务距上次成功超过 3 个周期（且不少于 5 分钟），或连续失败 3 次 |

### 周期任务的调度口径（单实例）

维护类周期任务统一注册到 `PeriodicTaskRegistry`（`src/jobs/periodic-task.registry.ts`），由注册点提供重入保护、异常捕获、连续失败计数与统一停表；当前已注册：

`upload-job-cleanup`、`download-task-sweep`、`replication-claim-sweep`、`mirror-trigger-reconcile`、`account-pool-bridge-sync`、`account-pool-alerts`、`account-pool-copy-cleanup`、`mirror-alerts`、`account-pool-health-probe`、`download-capacity-evaluate`、`file-recycle-sweep`（原 @Cron 每小时，迁入后周期不变但获得重入保护与停摆告警）。

**这些任务刻意不搬进 Bull repeatable**：它们维护的是本进程内存状态（上传任务 Map、下载任务 Map、认领窗口、镜像对账），搬到 Bull 会让存活取决于 Redis——Redis 抖动时内存清理反而停摆，恰在最需要清理时泄漏。

其余 `setInterval` 属于纯进程内节流/心跳，按设计保留原样：告警网关 WS 重认证、日志轮转、下载资源协调器队列轮询、Bot 入站队列轮询与发送心跳、调度器自身的 Redis 重试定时器（自愈机制必须独立于被观测对象）。
