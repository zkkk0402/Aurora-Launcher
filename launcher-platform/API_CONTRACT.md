# Aurora Launcher Platform — API Contract（v0.4.0 简化版 + 兼容接口）

本文件是实现与联调的单一接口依据。服务默认地址：`http://127.0.0.1:8787`。
管理 Web 由同一服务托管：`GET /`、`GET /admin/` 返回 `admin/index.html`，静态资源为 `/admin/*`。

> **v0.4.0 简化说明**：当前后台网站只使用 **Mod 同步、材质同步、公告** 三组 API（见下方新增的 **「2A. 简化版 Mod / 材质 同步 API（当前后台与 PCL 客户端主用）」** 及公告小节）。原 `/files`、`/releases` 等旧文件库/发布接口在后端保留用于旧数据兼容，但后台 UI 与 PCL 客户端均不再调用它们。公告接口 `POST/PATCH/.../announcements` 沿用下文 2.x 中的公告接口。

## 2A. 简化版 Mod / 材质 同步 API（当前后台与 PCL 客户端主用）

### 2A.1 管理端（均需 `Authorization: Bearer <admin token>`）

- `GET /api/admin/v1/sync/assets?kind=mod|texture` → `200 { data: { kind, items: [...], sync: {...} } }`
  - `items[]`：`{ id, kind: 'mod'|'texture', filename, size, sha256, createdAt, updatedAt, uploadedBy, published, synced }`
    - `published`：玩家当前同步快照中是否存在同名（不区分大小写）文件。
    - `synced`：玩家当前同步快照中同名文件且 `sha256` 与 `size` 都与后台库一致。
    - 排序：按 `updatedAt DESC, filename NOCASE ASC`。
  - `sync`：`{ kind, revision, assetCount, fileCount, totalBytes, pendingChanges, added, updated, removed, updatedAt, updatedBy, lastSyncedAt }`
    - `revision`：玩家当前已同步快照的版本号（初始 `0`）。
    - `fileCount` 为玩家快照文件数，`assetCount` 为后台库记录数；`added/updated/removed` 为尚未同步到玩家端的差异计数，`pendingChanges = added+updated+removed > 0`。
- `POST /api/admin/v1/sync/assets?kind=mod|texture&filename=<url编码文件名>`（**raw 二进制请求体**，`Content-Type: application/octet-stream`，非 multipart/JSON）
  - 立即自动保存到后台库（`sync_assets` 与 `data/sync-blobs/<sha256>`），**不改变玩家可见快照**。
  - 同 `kind` 下同名（`COLLATE NOCASE`）再次上传为覆盖更新（保留 `id`，`created: false`，HTTP `200`）；首次上传 `created: true`，HTTP `201`。
  - 返回 `{ data: { created, item, sync } }`（`item` 字段同上）。
  - 文件名规则：去首尾空格后非空、长度 ≤ 180、不含 `/\:*?"<>|` 与控制字符、非 `.`/`..`、非 `CON/PRN/AUX/NUL/COM1..9/LPT1..9` 等保留名；违规返回 `422`（`VALIDATION_ERROR` 或 `INVALID_KIND`）。
  - 单文件大小上限默认 `512 MiB`（`AURORA_SYNC_MAX_UPLOAD_BYTES` 环境变量可调），超限 `413 PAYLOAD_TOO_LARGE`。
- `DELETE /api/admin/v1/sync/assets/:id` → `200 { data: { ok: true, deletedId, sync } }`
  - 只删除后台库记录；玩家端快照在下一次 `/sync/publish` 前不变。记录不存在 `404 NOT_FOUND`。
- `POST /api/admin/v1/sync/publish` body `{ kind: 'mod' | 'texture' | 'all' }`（`kind` 省略时默认 `'all'`）→ `200`
  - 将当前后台库快照发布给玩家；内容未变化（`snapshot_hash` 一致）时不增加 revision（`changed: false` 幂等）。
  - `kind='all'`：`data: { results: [单类结果...], state: <syncState> }`。
  - 单类 `kind`：`data: { changed, kind, revision, sync, state }`，其中 `state` 为 `{ globalRevision, mod: <sync>, texture: <sync> }`。
- `GET /api/admin/v1/sync/state` → `200 { data: { globalRevision, mod: <sync>, texture: <sync> } }`（汇总状态）。

### 2A.2 玩家端公开 API（**无需任何登录 token**）

- `GET /api/sync/v1/manifest` → `200 { data: { globalRevision, serverTime, mod: <manifest>, texture: <manifest> } }`
  - `<manifest>`：`{ kind: 'mod'|'texture', revision, fileCount, totalBytes, files: [{ filename, size, sha256, url }] }`
  - `files` 只包含管理员点击过「同步」后快照中的文件；`url` 为相对路径 `/cdn/sync-blobs/<sha256>`，客户端拼接到后台根地址下载。
- `GET /api/sync/v1/announcements?channel=stable`（`channel` 缺省 `stable`，渠道不存在返回 `404 CHANNEL_NOT_FOUND`）→ `200 { data: { items: [...] } }`
  - `items[]`：`{ id, title, bodyHtml, severity, pinned, publishedAt, expireAt, revision }`
  - 只返回 `status = 'published'` 且已到 `publishAt`、未过期、渠道匹配的公告；按 `pinned DESC, pinned_order DESC, published_at DESC` 排序。公告 `targetChannels` 为空数组时表示面向全部渠道。
- `GET /cdn/sync-blobs/:sha` / `HEAD /cdn/sync-blobs/:sha`
  - 返回 `application/octet-stream`，带 `ETag: "<sha>"`、`Cache-Control: public, max-age=31536000, immutable`、`Accept-Ranges: bytes`。
  - 支持单段 `Range: bytes=start-end` → `206`（含 `Content-Range`）与 suffix range；非法范围返回 `416`；不存在的 sha 返回 `404 BLOB_NOT_FOUND`。

---

## 2B. 整合包扩展分卷（bundles）与服务器列表（servers）同步 API

用于同步 DragonCore 散放材质目录（按原路径解压的 zip 分卷）、光影包、版本基础/配置分卷以及 `servers.dat` 服务器列表。分卷同样遵循**工作库自动保存、点同步后玩家才可见**的发布门控。

### 2B.1 管理端（Bearer 鉴权）

- `GET /api/admin/v1/sync/bundles` → `{ data: { items: [{ key, title, targetDir, size, sha256, entryCount, updatedAt, synced }], sync: bundleSync, serverList: { items, publishedItems, sync } } }`
- `POST /api/admin/v1/sync/bundles?key=<逻辑标识>&title=<显示名>&targetDir=<目标子目录>&entryCount=<文件数>`（raw 二进制 zip 体）
  - `key`：`/^[A-Za-z0-9._-]{1,64}$/`；同一 `key` 重复上传为覆盖更新（`created: false`，HTTP `200`），首次 HTTP `201`。
  - `targetDir`：`.`（游戏 `.minecraft` 根目录）或安全相对目录（如 `resourcepacks`、`shaderpacks`，拒绝 `..`、盘符与绝对路径）。
  - 服务端计算 zip 的 SHA-256 并校验 `PK` 头（非 zip 返回 `422 INVALID_ZIP`），blob 存入 `data/sync-blobs/<sha256>`，玩家下载 URL 复用 `/cdn/sync-blobs/:sha`。
- `DELETE /api/admin/v1/sync/bundles/:key` → 从后台工作库删除该分卷（下次同步才应用到玩家）。
- `GET /api/admin/v1/sync/server-list` → `{ data: { items, publishedItems, sync: { kind:'servers', revision, count, publishedCount, pendingChanges, ... } } }`
- `POST /api/admin/v1/sync/server-list` JSON `{ items: [{ name, ip, iconBase64?, iconTag? }] }` → 保存工作副本（`pendingChanges=true`，不影响玩家）。`iconTag` 为 8（base64 字符串标签，默认）或 7（字节数组标签）。
- `POST /api/admin/v1/sync/server-list/import?filterLocal=1`（raw `servers.dat` 二进制，`{ raw: true }`，上限 16 MiB）
  - 后端解析未压缩 NBT 提取 `name`/`ip`/`icon`（兼容 TAG_String 与 TAG_ByteArray 两种 icon）并去重；`filterLocal=1`（默认）自动过滤 `0.0.0.0`、`127.x`、`localhost` 等本机占位地址。
  - 返回 `{ data: { ...summary, importedCount, skippedLocalCount } }`。
- 发布：`POST /api/admin/v1/sync/publish` 支持 `kind = 'mod' | 'texture' | 'bundles' | 'servers' | 'all'`；`kind='all'` 同时发布 Mod、材质、扩展分卷与服务器列表。

### 2B.2 玩家端公开清单新增字段（`GET /api/sync/v1/manifest` 的 `data`）

原 `mod`、`texture` 字段保持不变；新增：

- `bundles`：`{ kind: 'bundles', revision, fileCount, totalBytes, items: [{ key, title, targetDir, size, sha256, entryCount, url }] }`
- `servers`：`{ kind: 'servers', revision, items: [{ name, ip, iconBase64, iconTag }] }`

### 2B.3 客户端同步与合并规则

- 基准目录：`.minecraft` 根目录（`GetPackRootDir()`，同时客户端 `LaunchArgumentIndieV2` 默认 `0` 关闭版本隔离）。
- `bundles`：按 bundle 的 `sha256` 与本地 `aurora-sync.json` 中记录的已安装文件列表对比；下载分卷 zip 到 `PCL/bundle-cache`（缓存命中且哈希一致免重下），校验 SHA-256 后用 `ZipArchive` 防 Zip-Slip 解压到 `<根目录>/<targetDir>/`。本地按 bundle key 记录全部已安装相对路径，只删除“以前由分卷安装、本次任何分卷都不再包含”的文件，绝不删除未跟踪的玩家文件。
- `servers`：当服务端 `servers.revision` 大于本地已合并 `serversRevision` 时执行无损 NBT 合并：读取玩家现有 `servers.dat`（首次写入前备份为 `servers.dat.aurora-backup`），按 `ip` 不区分大小写去重更新 `name`/`icon` 或追加新条目，保留玩家自己的其它服务器、图标标签类型与未知 NBT 字段；仅在内容变化时写回并更新 `serversRevision`。
- 同步完成后客户端自动重扫版本列表并优先选中 `乱恒永世`。

---

以下为 MVP v1 兼容接口说明（其中初始数据库自动种子文件/发布单的行为在 v0.4.0 已取消；旧自动化测试若依赖初始发布夹具，会在测试开头自行通过管理 API 创建）。

## 0. 通用约定

- 请求、响应均为 UTF-8 JSON（文件下载除外），时间均为 UTC ISO-8601（如 `2026-12-25T05:00:00.000Z`）。
- 成功响应：`{ "data": ... }`；错误响应：`{ "error": { "code": "STRING_CODE", "message": "中文可读信息", "details": {...可选} } }`。
- 常见错误状态：`400 BAD_REQUEST`，`401 UNAUTHENTICATED` / `INVALID_TOKEN` / `INVALID_CREDENTIALS` / `INVALID_REFRESH`，`403 FORBIDDEN`，`404 NOT_FOUND`，`409` 业务冲突，`413 PAYLOAD_TOO_LARGE`，`422 VALIDATION_ERROR`，`500 INTERNAL_ERROR`。SSE 以外都用 JSON 错误。
- **管理端认证**：登录后拿到的 opaque token 放在 `Authorization: Bearer <token>`。除登录/健康检查外所有 `/api/admin/v1/*` 都要认证。
- **启动器认证**：`/api/launcher/v1/installations*` 不需要 token；其余 `/api/launcher/v1/*`（keyring 除外）要 `Authorization: Bearer <accessToken>`。
- 未特别说明的列表都是 `{ "data": { "items": [...] } }`。
- `AURORA_PUBLIC_URL` 默认 `http://127.0.0.1:8787`。本地演示使用 loopback HTTP；生产部署必须置于 HTTPS 反向代理后，并把该变量设置为公开 HTTPS 地址。Manifest 内 `downloadUrl` 以该变量为前缀；本地 loopback 值不满足正式设计 schema 的 `https://` 约束，这是本地演示与生产部署之间的已知边界。

## 1. 健康检查

`GET /healthz` → `200 { "status": "ok", "service": "aurora-update-platform", "time": "...Z" }`（无 data 包裹）。

## 2. 管理端 API — `/api/admin/v1`

### 2.1 认证

- `POST /auth/login` body `{email,password}` → `data: { token, expiresAt, admin:{id,email,displayName} }`。错误凭据 `401 INVALID_CREDENTIALS`。
- `GET /auth/me` → `data: { id, email, displayName }`。
- `POST /auth/logout` → `data:{ok:true}`，当前 session 失效。

种子管理员：`admin@aurora.local` / `AuroraAdmin!2026`（本机演示用，UI 登录页可提示）。

### 2.2 概览

`GET /dashboard/overview` → `data`:

```json
{
  "counts": {"channels":1,"activeReleases":1,"managedFiles":2,"announcements":2,"publishedAnnouncements":1,"installations":0,"preflightReports":0,"auditLogs":1},
  "preflight": {"total":0,"pass":0,"updateRequired":0,"verifyFailed":0,"rejected":0,"error":0,"passRate":0},
  "activeReleases": [ReleaseSummary],
  "recentReports": [PreflightReport],
  "recentAudit": [AuditLog],
  "generatedAt": "ISO"
}
```

`ReleaseSummary` = `{id,channelCode,releaseVersion,title,status,updateType,revision,rolloutPercent,publishedAt}`。

### 2.3 渠道

`GET /channels` → `items: [Channel]`。

`Channel` = `{code,name,description,enabled,activeReleaseId,previousReleaseId,pollIntervalSeconds,offlineGraceSeconds,extraFilePolicy,activeRelease:ReleaseSummary|null,previousRelease:ReleaseSummary|null,createdAt,updatedAt}`。

`PATCH /channels/:code` body 可含 `name,description,enabled,pollIntervalSeconds(30..3600),offlineGraceSeconds(0..86400),extraFilePolicy("quarantine"|"ignore"|"block")` 任意子集 → `data:Channel`。未知 code `404 CHANNEL_NOT_FOUND`；`stable` 渠道不可禁用。种子 `stable`：名称“稳定版”，`pollIntervalSeconds:60`，`offlineGraceSeconds:0`，`extraFilePolicy:"quarantine"`。

### 2.4 文件库与 blob

- `GET /files` → `items:[ManagedFile]`。
- `POST /files` body `{path,kind,source?,logicalId?,name?,version?,filename?,contentBase64}` → `data:{file:ManagedFile,created:boolean}`（新建 201，覆盖同路径 200）。
  - `kind ∈ mod|resource_pack|config|bundle_file`；`source` 缺省按 kind：mod→`mod`，resource_pack→`resource_pack`，其余→`full_bundle`。允许性：mod→`mod|full_bundle`，resource_pack→`resource_pack|full_bundle`，config/bundle_file→只能 `full_bundle`。
  - `kind` 为 mod/resource_pack 时 `logicalId,name,version` 必填；`logicalId` 匹配 `^[a-z0-9][a-z0-9._-]{0,127}$`，`name` 1..120，`version` 1..64。其他 kind 可省略这三项。`filename` 可选。
  - `path` 是托管根下相对 POSIX 路径：1..240 字符，不能以 `/` 开头、不能含 `\ : * ? " < > |`、控制字符、`//`、空段、`.`/`..` 段、或以 `.`/空格 结尾的段。校验不通过 `422 VALIDATION_ERROR`。
  - `contentBase64` 是文件内容 base64；解码后单文件 ≤ 64 MiB。同 path 再上传会更新 inventory 中记录指向新 sha（发布时使用最新 inventory 快照）。响应 `ManagedFile` 不含文件内容。
- `DELETE /files/:id` → `data:{ok:true}`；只从当前 inventory 删除，历史 release 快照不变。已发布 release 的托管内容不会被后续删除影响。
- `ManagedFile` = `{id,path,kind,source,logicalId?,name?,version?,filename?,sha256,size,updatedAt}`。

### 2.5 发布单

`Release` = `{id,channelCode,releaseVersion,title,changelogMd,updateType,status,rolloutPercent,rolloutInclude,revision,previousRevision,manifestId,manifestSha256,rollbackOf,reason,publishAt,publishedAt,createdBy,createdAt,updatedAt,fileCount,totalBytes}`。`rolloutInclude` 是安装 UUID 数组。`status ∈ draft|scheduled|published|failed|archived`。

- `GET /releases?channel=stable` → `items:[Release]`（按 createdAt 倒序；channel 可省略）。
- `POST /releases` body `{channel,releaseVersion,title,changelogMd?,updateType?,rolloutPercent?,rolloutInclude?,publishAt?}` → `201 data:Release`（draft）。
  - `channel` 必须存在；`releaseVersion` 是 SemVer 2（可带 prerelease/build），`title` 1..120，`changelogMd` ≤ 32768 默认空；`rolloutPercent` 0..100 默认 100；`rolloutInclude` UUID 字符串数组默认 `[]`。
  - 创建瞬间把 `GET /files` 的整库快照存入发布单。没有文件时允许创建 draft，但 validate/publish 会失败。
  - `updateType` 省略时按快照自动推导：全是 mod→`mod`；全是 resource_pack→`resource_pack`；其余（含 config/bundle_file 或混合）→`mixed`。可显式传 `mod|resource_pack|mixed`，但不能与快照推导矛盾。**平台不提供 full_bundle 载荷；`full_bundle` 类型不会分配给 release，避免与不可变 schema 中 fullBundle 必填条件冲突。**
  - 同渠道中已有相同 version 的非回滚发布单 → `409 RELEASE_VERSION_EXISTS`。
- `POST /releases/:id/validate` → `data:{ok:boolean,issues:[{code,message,path?}]}`（不修改状态；`ok=false` 仍返回 200）。
  - 至少 1 个文件；逐文件检查安全 path、kind/source 组合、sha256 为 64 位小写十六进制、size 0..2147483648、blob 存在、url/元数据满足 manifest 要求。另有 `EMPTY_RELEASE`、`INVALID_PATH`、`BLOB_MISSING` 等 issue code。
- `POST /releases/:id/publish` body `{publishAt?}`（可空）→ `200 data:Release`。
  - 只有 draft / scheduled / failed 可发布（其余 `409 RELEASE_STATE`）。`publishAt` 比当前时间晚 1 秒以上 → 仅登记为 `scheduled`，到点由后台调度器自动执行；否则立即发布。
  - 校验失败 `422 VALIDATION_ERROR`（details.issues）。
  - 首版（channel 尚无 active）：`rolloutPercent` 必须为 100，否则 `422 VALIDATION_ERROR`。
  - 当前 active 的 `rolloutPercent < 100` 时禁止发布**下一版** → `409 ROLLOUT_IN_PROGRESS`（当前 active 自己的灰度提升用 `/rollout`；回滚用 `/rollback`，不受此限）。
  - 成功时在同一数据库事务内：分配该渠道递增 revision（首版=1），`previousRevision` = 当时 active 的 revision 或 null；用 latest release 文件的快照对 previous 的文件快照做 diff；生成签名 manifest；置 status=published、publishedAt=now；channel.previousReleaseId=旧 active；channel.activeReleaseId=该 release。`manifestId` 为新 UUID；`manifestSha256` 是规范化 payload 的 SHA-256（hex）；`generatedAt`/`expiresAt` 记录 manifest 时间。
- `POST /releases/:id/rollout` body `{rolloutPercent}`（整数）→ `data:Release`。只允许对 channel.active 且 status=published 的 release 调用；0..100；`< 当前值` 或 release 已 100 → `409 ROLLOUT_DECREASE_FORBIDDEN`；允许相等（幂等）。只改渠道 release 记录的灰度值，不改变 revision / manifest 字节（签名 payload 不包含 rolloutPercent）。灰度命中规则：`rolloutInclude.includes(installationId)` 或 `SHA-256("<channel>:<releaseId>:<installationId>")` 前 8 字节按大端 uint64 解释后 `% 100 < rolloutPercent`。未命中者由 previous release 服务。
- `POST /releases/:id/rollback` body `{reason,rolloutPercent?:100}` → `201 data:Release`。`id` 必须是同渠道曾经 published 的 release；创建**新** release：复制其文件快照/blob/元数据，`updateType:"rollback"`，`rollbackOf:<id>`，`reason` 必填 1..500，`title:"回滚："+target.title`，`changelogMd:"回滚原因："+reason`，`previous*` 指向当前 active，分配新 revision 并立即全量发布。新版本号默认 `<target.releaseVersion>-rollback.<n>`（合法 SemVer prerelease，n 从 1 递增），`rolloutPercent` 必须 100。当前 active 未完成灰度也可紧急回滚。
- `GET /releases/:id/manifest` → `data:{envelope:ManifestEnvelope, manifestSha256}`（未发布无 manifest → `409 RELEASE_NOT_PUBLISHED`）。

审计：所有修改动作写 `audit_logs`，至少含 login_success, file.upload, file.delete, announcement.create/update/publish/offline/delete, release.create/publish/rollout/rollback, channel.update。`AuditLog` = `{id,actorId,actorEmail,action,targetType,targetId,summary,createdAt}`。

### 2.6 公告

`Announcement` = `{id,title,bodyHtml,severity,pinned,pinnedOrder,popup,targetChannels,targetVersions,status,publishAt,expireAt,revision,publishedAt,createdBy,createdAt,updatedAt}`。
- `severity ∈ info|warning|critical`；`pinned:boolean`；`pinnedOrder:integer`（大者优先，默认 0）；`popup:boolean`；`targetChannels:string[]`（空数组=全部）；`targetVersions:string[]`（展示给启动器，用于客户端判断，不参与公开列表过滤）；`publishAt/expireAt` 可为 null 或 ISO。
- `GET /announcements?status=` → `items:[Announcement]`（publishedAt desc，pinned desc，pinnedOrder desc；无 status 时全返回）。
- `POST /announcements` body `{title,bodyHtml?,severity?,pinned?,pinnedOrder?,popup?,targetChannels?,targetVersions?,publishAt?,expireAt?}` → `201 data:Announcement`（status=draft，revision=0）。
- `PATCH /announcements/:id` body 任意可编辑字段 → `data:Announcement`。只允许 draft/offline/expired → 否则 `409 ANNOUNCEMENT_STATE`。
- `POST /announcements/:id/publish` body `{publishAt?,expireAt?}`（可空，覆盖已有值）→ `data:Announcement`。draft/offline/expired/scheduled 可调用；`publishAt` 比 now 晚 1 秒以上 → status=scheduled，不增 revision；否则 status=published，revision+=1，publishedAt=now 或给定时间。expireAt ≤ 生效时间 → `422 VALIDATION_ERROR`。
- `POST /announcements/:id/offline` → `data:Announcement`。published/scheduled → offline；已 offline/expired 可幂等返回；draft → `409 ANNOUNCEMENT_STATE`。
- `DELETE /announcements/:id` → `data:{ok:true}`。published 状态不允许删除（先 offline）；draft/offline/expired/scheduled 可删。
- 标题 1..120、bodyHtml ≤ 20000 字符；目标渠道必须存在；`severity` 等非法值 `422`。服务端必须对 bodyHtml 做白名单净化（至少去掉 script/style/iframe/object/embed、事件属性、javascript: URL），保存并返回净化后的 HTML。
- 后台调度器至少每 5 秒：scheduled 公告到点→published 并 revision+=1；published 且到 expireAt→expired；scheduled release 到点→尝试按发布流程发布，失败则 status=failed 并记审计/错误原因（可重试 publish）。调度器必须容错，一个失败任务不能阻塞其他任务。

### 2.7 预检记录与设置

- `GET /preflight-reports?limit=100&result=&channel=` → `items:[PreflightReport]`（limit 1..500，默认 100；createdAt desc）。
- `PreflightReport` = `{id,installationId,channelCode,manifestRevision,manifestSha256,result,reasonCode,launcherVersion,os,arch,summary,mismatches,createdAt}`。`summary` 可含 `{expected,matched,missing,mismatched,extra,downloaded}`。
- `GET /settings` → `data:{publicUrl,keyIds:{rootKeyId,releaseKeyId},rootPublicKey,releasePublicKey,signing,serverTime,version}`（public key 为 base64url 无填充 raw Ed25519 32 字节；不返回私钥）。
- `GET /audit-logs?limit=200` → `items:[AuditLog]`（limit 1..500）。

## 3. 启动器 API — `/api/launcher/v1`

### 3.1 密钥环与安装登记

- `GET /keyring`（无需认证）→ `data: KeyringEnvelope`：

```json
{
  "schemaVersion": "1.0",
  "keyId": "release-2026-01",
  "alg": "Ed25519",
  "rootKeyId": "root-2026-01",
  "rootPublicKey": "<base64url 32B raw>",
  "releasePublicKey": "<base64url 32B raw>",
  "notBefore": "ISO Z",
  "notAfter": "ISO Z",
  "rootSignature": "<base64url 64B>"
}
```

`rootSignature` = Ed25519 签名（消息为 `SHA-256(JCS({schemaVersion,keyId,alg,rootKeyId,rootPublicKey,releasePublicKey,notBefore,notAfter}))`）。根私钥签 release key。启动器内嵌 `trust.json`（`{rootKeyId,rootPublicKey}`，来自服务首次生成的同一把钥匙）；先验证 keyring 根签名，再用 releasePublicKey 验证 manifest。JCS = JSON 键按字典序、无多余空白、UTF-8、数组保持顺序的规范化形式；本平台值只用字符串/安全整数/布尔/null，不含浮点。消息先做 SHA-256 再签 digest（Node `crypto.sign(null, sha256(JCS(obj)), privateKey)`；Python 侧做等价纯 Python Ed25519 验签）。

- `POST /installations` body `{installationId,launcherVersion,os,arch,locale?}` → `201/200 data:{installationId,accessToken,refreshToken,accessExpiresAt,refreshExpiresAt}`。installationId 为 UUID；同 UUID 可重新登记并签发新 token（旧 access 保留至过期，旧 refresh 失效）。access 默认 2 小时，refresh 30 天；数据库只存 token 的 SHA-256。`Authorization: Bearer <accessToken>`。
- `POST /installations/token/refresh` body `{installationId,refreshToken}` → `data:{accessToken,refreshToken,accessExpiresAt,refreshExpiresAt}`，旧 refresh 一次性失效。

### 3.2 启动预检数据

- `GET /bootstrap?channel=stable`（Bearer）→ `data`:
`{channel:{code,name},serverTime,pollIntervalSeconds,offlineGraceSeconds,extraFilePolicy,updatePolicy:"required",revision,previousRevision,releaseVersion,releaseTitle,manifestId,manifestSha256,manifestUrl,generatedAt,expiresAt,selectedReleaseId,rolloutPercent,matchedRollout}`
  - 无 active release 时数值/manifest 字段可为 `null`，`selectedReleaseId:null`，但 channel/settings 仍返回。
  - 选择 target：active 未命中灰度且存在 previous → 返回 previous 的 manifest 元数据（rolloutPercent/matchedRollout 仍描述 active 的判定）；否则 active。`manifestUrl` 是 `${AURORA_PUBLIC_URL}/api/launcher/v1/manifests/<revision>?channel=<channel>`。`matchedRollout` 在无 active 时为 false。
- `GET /manifests/:revision?channel=stable`（Bearer）→ `200` 原始 ManifestEnvelope JSON（不再包 data）。响应头 `ETag: "<manifestSha256>"`、`Cache-Control: private, no-cache`。`If-None-Match` 命中 → `304` 空 body。找不到 → `404 MANIFEST_NOT_FOUND`。
- `POST /preflight-reports`（Bearer）body `{channel?,manifestRevision?,manifestSha256?,result,reasonCode?,launcherVersion?,summary?,mismatches?}` → `201 data:{id,recordedAt}`。
  - `result ∈ pass|update_required|verify_failed|rejected|error`；reasonCode ≤64；mismatches ≤50 条，每条 `{path,reason,expectedSha256?,actualSha256?,expectedSize?,actualSize?}`（path≤260）。安装信息/OS 等从登记记录补齐；channel 缺省 `stable`，必须存在。无效枚举/超长 → 422。

### 3.3 公告（启动器）

- `GET /announcements?channel=stable&launcherVersion=x`（Bearer）→ `items:[LauncherAnnouncement]`，字段 `{id,title,bodyHtml,severity,pinned,pinnedOrder,popup,targetChannels,targetVersions,revision,publishedAt,expireAt,read}`。只返回 status=published 且 `publishAt<=now` 且 (`expireAt` null 或 > now) 且 (targetChannels 空或包含 channel) 的公告；`read` 查当前 installation 的已读版本 >= 当前 revision；排序 pinned desc、pinnedOrder desc、publishedAt desc。`launcherVersion` 仅记录用途，不按 targetVersions 过滤（客户端可按 targetVersions 自行提示；targetVersions 为空=全部）。
- `POST /announcements/:id/read`（Bearer）body `{revision}` → `data:{ok:true,readAt}`；公告不存在 404；upsert `(announcement_id,installation_id)` 且记录读到哪个 revision。

### 3.4 内容寻址 blob 与下载票据

- `GET|HEAD /cdn/blobs/:sha256`（公开，无认证）→ 原始字节，`Content-Type: application/octet-stream`，`Content-Length`，`ETag:"<sha256>"`，`Cache-Control: public, max-age=31536000, immutable`，`Accept-Ranges: bytes`。支持单区间 `Range: bytes=start-end` → 206 + `Content-Range`；非法 range 416。sha 非 64 hex 或 blob 不存在 → 404。响应加 `Access-Control-Allow-Origin: *`。
- `POST /download-tickets`（Bearer）body `{sha256}` → `data:{url,expiresAt}`；`url = ${AURORA_PUBLIC_URL}/cdn/tickets/<sha256>?exp=<unix秒>&sig=<base64url>`，sig = HMAC-SHA256(serverTicketSecret, `${sha256}.${exp}`)，15 分钟有效。`GET /cdn/tickets/:sha256?exp=&sig=` 校验未过期/签名后再返回 blob（HEAD 同样）。票据不存在/过期/签名错→403 `INVALID_TICKET`。这是可选加固端点，启动器主流程直接用 manifest 的 downloadUrl。

## 4. Manifest 生成（详见 docs/launcher-detailed-design-v0.2/manifest-envelope.schema.json）

- Envelope：`{envelopeVersion:1,keyId,alg:"Ed25519",payload,signature}`；`signature` = base64url(无填充) 的 raw 64 字节，消息同样为 `SHA-256(JCS(payload))`。
- payload 必须严格按设计 schema 字段：`schemaVersion:"1.0", manifestId(uuid), channel, revision, previousRevision, releaseId, releaseVersion, title, changelog, updateType, updatePolicy:"required", generatedAt, expiresAt, changeSummary:{add,replace,delete,totalBytes}, files:[FileEntry], changes:[ChangeItem], fullBundle:null`。
- FileEntry 必填 `{path,kind,source,sha256,size,downloadUrl}`；mod/resource_pack 还要 `logicalId,name,version`；可选 `filename,updatedAt`。`downloadUrl = ${AURORA_PUBLIC_URL}/cdn/blobs/${sha256}`。**不要写 requiredDependencies/conflicts（本平台无输入）。** 不输出值为 undefined 的键。
- ChangeItem：add→`{path,action:"add",kind,source,(logicalId,name,version 若存在),sha256,size,downloadUrl}`；replace→同上 action=replace 加 `previousSha256,previousSize`；delete→`{path,action:"delete",kind,source,(logicalId,name,version 若存在),sha256:null,size:null,previousSha256,previousSize}`（无 downloadUrl）。按 path 排序。files[] 按 path 排序。changes 仅内容 sha 或存在性变化：新增/同 path sha 或 size 不同/旧文件消失；相同 sha 仅元数据变化不进 changes。`changeSummary` 为 changes 分 action 计数，`totalBytes` 为目标 files[] 的 size 之和（非传输增量）。
- `updateType`：只有 mod→mod；只有 resource_pack→resource_pack；其余→mixed；回滚→rollback。**不要生成 updateType=full_bundle（它要求 fullBundle 对象；本 platform 固定 fullBundle:null）。**
- payload `expiresAt` 可设为 generatedAt + 7 天或更长，但注意 signed immutability：revision 的 manifest 一旦发布不重签；启动器只把 expiresAt 作为信息/本地缓存寿命提示，不因过期拒绝仍有效的已签名 manifest。
- revision 1 的 previousRevision 必须是 null；后续必须等于 previous active revision。不可修改已发布 release 的文件快照。

## 5. 数据与运行

- 数据库：`launcher-platform/data/aurora.db`（Node `node:sqlite` DatabaseSync）。关键表：admins, sessions, channels, managed_files, releases, announcements, announcement_reads, installations, installation_tokens, preflight_reports, audit_logs, events, settings。
- Blob：`launcher-platform/data/blobs/<sha256>`。密钥：`data/keys/*.pem`、`data/keys/keyring.json`；trust：`launcher/trust.json` 与 `launcher/trust.cer?` 仅 JSON。
- 首次启动初始化 DB、生成 Ed25519 root/release 密钥、写入 `launcher/trust.json`、播种渠道/管理员/两个托管文件/首个 published release（1.0.0，revision 1，rollout 100）/两条公告（一条置顶 published、一条 draft 或 critical）。重复启动复用已有数据，不重置。
- 种子管理员密码在文档中明确标注仅供本机演示；正式公网部署前必须改密码/设置。
