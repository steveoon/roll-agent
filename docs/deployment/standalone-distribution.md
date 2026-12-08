# 独立发行包的构建和发布

Roll 的 npm 包和独立发行包来自同一 release commit。独立包携带 Node 24.18.0、对应 npm、Core 构建产物、生产依赖、UI 和平台 ripgrep；开发继续使用根 `packageManager` 指定的 pnpm。更新运行时时必须提升 Core 版本，不能覆盖既有发行资产。

## 构建与验证

使用 Node 24.18.0 和仓库指定 pnpm，在目标平台运行：

```sh
pnpm install --frozen-lockfile
pnpm --filter '@roll-agent/core...' run build
node --test 'scripts/distribution/*.test.mjs'
node scripts/distribution/build.mjs /tmp/roll-assets
```

构建阶段需要 Python 3（只用于确定性压缩）、平台解压工具和访问 Node 官方下载站及 npm registry。构建器在隔离工作区执行 `pnpm --config.inject-workspace-packages=true deploy --prod --frozen-lockfile`，保留仓库冷却期、依赖补丁和构建脚本限制；元数据缓存不足时允许访问 registry，不能去掉锁文件或供应链校验。禁止使用 legacy deploy（pnpm 11.24 的该分支会关闭 frozen 检查）。部署树再被复制为无符号链接的目录，所有包的发布入口采用 `publishConfig`。Runtime 反向引用 Core 的子路径通过 ESM 转发模块解析到唯一的 Core 文件，避免复制 Core 导致执行环境上下文分裂。构建烟雾测试实际加载 Runtime，不能只解析它的文件路径。

`node-checksums.json` 保存从 Node 官方 `SHASUMS256.txt` 核对的六个平台 SHA-256。下载不接受重定向，包内保留 Node/npm 许可证。更新该文件需要重新核对官方来源、Node 平台下限和六平台烟雾测试。

构建器在仓库外使用隔离 HOME 和受限 PATH 执行 Node、npm、CLI health、SQLite、UI 文件和 ripgrep 检查。CI 使用六个原生 runner，所有产物成功后才生成统一 manifest 和平台 TSV；Windows 压缩包不依赖符号链接权限。runner 标签参考 [GitHub 官方 runner 清单](https://docs.github.com/en/actions/reference/runners/github-hosted-runners)。

这组烟雾测试不替代安装器、Agent lifecycle、升级维护锁和后台服务的集成测试。不能把 macOS 本机通过视为其余五个平台已经通过，也不能把纯静态 Nginx 检查视为线上安装成功。

## 首次配置服务器

在管理员会话中核对目标 HTTPS server，保留现有网站反向代理、证书和安全响应头。服务器主机名、SSH 别名、端口、用户名、真实目录及备份位置只记录在仓库之外的私有运维记录中，不写入公开文档、测试或 PR 正文。

由管理员选择专用发行根目录，并通过私有配置提供 `ROLL_DIST_ROOT`。它必须是规范的绝对路径，至少包含两级目录，路径组件只能含 ASCII 字母、数字、下划线、连字符和非前导点；不接受空格、相对路径、`.` / `..`、重复斜杠或符号链接路径。根目录内预先创建 `staging` 和 `releases`，并写入内容为 `roll-distribution-v1` 的 `.roll-distribution-root` 标记文件。专用非 root 用户只需该发行区域的写权限，不需要网站配置、证书或 sudo 权限。Nginx 用户需要读取发行文件及遍历目录的权限；staging 不应公开。服务器运行发布脚本只需 SSH、Python 3.8+ 标准库与 HTTPS 出站访问、POSIX shell 及 GNU coreutils/find/diff/awk。

`scripts/distribution/nginx.conf` 是模板，不能直接 include。先在有 Node 的管理员工作站从私有配置加载 `ROLL_DIST_ROOT`，然后生成仓库之外的配置文件：

```sh
node scripts/distribution/render-nginx.mjs /path/outside/checkout/distribution.conf
```

生成器拒绝不安全的根路径、仓库内输出（包括经目录链接指向仓库）和覆盖现有文件，并将输出权限设为 0600。管理员通过安全通道将文件安装到自行选择的 Nginx 配置位置，在既有 HTTPS server 中 include；先执行 `nginx -t`，通过后再 reload。具体安装与备份路径保存在私有运维记录中。CI 发布用户不执行 Nginx 管理命令。

在仓库 Actions secrets 配置：

| 名称 | 内容 |
| --- | --- |
| `ROLL_DIST_SSH_HOST` | 服务器 DNS 名或 IPv4 |
| `ROLL_DIST_SSH_USER` | 只能写发行目录的专用用户 |
| `ROLL_DIST_SSH_KEY` | 对应该用户的 SSH 私钥 |
| `ROLL_DIST_SSH_KNOWN_HOSTS` | 从可信运维渠道核对的服务器 host key 行 |
| `ROLL_DIST_SSH_PORT` | 可选 SSH 端口，默认 22；实际值保存在 Secret 中 |
| `ROLL_DIST_ROOT` | 必填；管理员预先创建并标记的规范发行根目录 |

配置就绪后，将仓库 Actions variable `ROLL_DISTRIBUTION_ENABLED` 设为 `true` 才会执行服务器发布。未启用时仍运行六平台构建验收，保留原有 npm 发布流程。`distribution.yml` 也支持手动运行，默认只验证；手动发布还需选择 `publish=true`。

不能在 CI 中用未验证的 `ssh-keyscan` 输出建立信任。服务器 SSH key 应关闭 agent/X11/端口转发和 PTY。首次部署需要运维人员完成目录权限和 Nginx 配置；仓库脚本不会自动修改现有线上服务器。

## 原子发布与失败处理

`release.yml` 在 npm OIDC 发布成功后同时检查当前 Core 版本在 `https://roll-dist.duliday.com` 与 `https://roll.duliday.com` 上的六平台 manifest，以及两端 `stable` manifest：仅当两端版本清单均完整有效且两端 `stable` 版本均已达到当前或更高版本时才跳过；任一端缺失或 `stable` 尚未切换都会请求构建补发。判断不依赖本次提交是否改变版本号，因此 release 首次失败或中途断在 OSS/ECS 切换阶段后，后续同版本的测试修复或文档提交也能补齐未完成的发布。已完整发布的版本不会因普通 main 提交或工作流重试而重复构建；非 404 HTTP 错误、超时或不完整 manifest 都使门禁失败，不覆盖未知或损坏的发行状态。

自动分发等待 GitHub Release job 完成，确保 `@roll-agent/core@<version>` 标签已经创建。`distribution.yml` 的 `resolve_source` job 将该标签解析为固定 commit SHA，验证它属于当前 workflow commit 的祖先，且标签内 Core 的包名与版本正确。正式发布的六平台构建和 assemble 使用这个 SHA，避免将较新 main 上未发布的代码装进旧版本。deploy 使用 workflow 自身固定提交的部署脚本，使同版本补发也能使用更新后的校验和传输逻辑。标签缺失或不匹配时发布失败，不回退到当前 main。普通分支验证和 `publish=false` 的手动运行继续构建 workflow 的 HEAD。

同版本补发可在 `main` 上手动运行 `distribution.yml` 并选择 `publish=true`；它同样使用 Core 发布标签的源码，无需再次提升版本或发布 npm。仓库发布开关仍需为 `ROLL_DISTRIBUTION_ENABLED=true`。构建 job 没有 SSH credentials；assemble job 校验六个平台后上传完整 publication artifact；只有最后的 deploy step 读取 SSH secrets，且不安装依赖或执行构建。

发行服务器校验整包后解压至本次部署专用的 `staging/<run-id>-<attempt>`。`finalize.sh` 在服务器取得互斥目录锁，拒绝链接、未知文件数量和非法路径，核对所有 SHA-256 及平台 TSV，强制要求 `.oss-mirror.json` 存在并先同步 OSS（上传前先校验并生成 CDN 安装脚本），再把完整目录移入 `releases/<version>`。最后原子替换 `releases/stable` 符号链接，脚本、manifest 和平台索引同时切换。过期 CI 运行不能降级 stable。

发布后的路径为：

```text
/install.sh
/install.ps1
/releases/stable/manifest.json
/releases/stable/<platform>.txt
/releases/<version>/roll-<version>-<platform>.tar.gz 或 .zip
```

安装脚本和 stable 路径通过 `expires -1` 设置 `Cache-Control: no-cache`；版本资产使用 `expires 1y` 设置一年缓存。location 不定义 `add_header`，因此继承 server 级的 HSTS 等安全响应头，参见 [Nginx headers 模块](https://nginx.org/en/docs/http/ngx_http_headers_module.html)。版本 URL 仍不可变，但不额外追加 `immutable` 指令以免破坏安全头继承。v1 使用 HTTPS 信任发行服务器并以清单 SHA-256 验证资产，没有额外客户端签名信任根，不能宣称可抵抗发行服务器失陷。

六平台构建失败不会移动 stable。相同版本再次上传必须逐文件相同，校验一致后删除本次重复 staging；失败 staging 保留供排查。不同 commit 或工具链产生不同资产应提升 Core 版本。失败 staging 目录保留供排查，不能把不完整 staging 指向 stable。只有确认没有发布进程后，运维才可以移除遗留 `.publish-lock`；CI 不自动打破未知锁，也不清理旧发行版本。

### ECS 同步到 OSS 和 CDN

在 ECS 上由管理员将校验过发行包 SHA-256 的 ossutil 2.4.1 安装到 `/usr/local/bin/ossutil`，并绑定供发布使用的实例 RAM 角色。在发行根目录创建 `.oss-mirror.json`，由管理员维护并让专用发布用户可读。配置只存目标信息，临时凭证由 ossutil 从 ECS 实例角色获取，OSS 上传走所配置地域的内网 Endpoint。

```json
{
  "bucket": "<私有发行 Bucket>",
  "region": "<地域 ID>",
  "role": "<ECS 实例 RAM 角色名>",
  "origin": "https://<CDN 下载域名>"
}
```

角色需要发行 Bucket 的 `ListObjects` 和 `ListMultipartUploads`，以及发行对象的 `GetObject`、`PutObject`、`ListParts`、`AbortMultipartUpload`。为 CDN 配置私有 OSS 回源，允许读取安装脚本和发行路径。版本化对象可长期缓存，根目录安装脚本、`/releases/stable/` 和 404 应配置为不缓存。

首次同步用专用发布用户在服务器执行 `python3 publish-oss.py backfill <发行根目录>`。同步脚本与 CI 使用同一把发布锁，从已完成的版本目录核对 SHA-256、manifest 和平台索引，然后上传全部版本化文件。随后校验并生成指向 CDN 域名的根目录安装脚本（兼容旧版 `https://roll.duliday.com` 与新版 `https://roll-dist.duliday.com` 来源声明，拒绝未知或重复声明），并更新 stable 的六个平台索引，最后更新 stable manifest。版本化安装脚本保留原始字节和校验值。OSS 的多个 stable 对象逐个更新，每个索引发布时其包已完整上传。失败重跑会核对并跳过匹配的对象，补齐发布。若已有对象的版本更高，脚本拒绝降级。

独立安装脚本、`roll update` 与发布门禁默认从 `https://roll-dist.duliday.com`（OSS + CDN）获取发行清单与安装包。`https://roll.duliday.com/install.sh` 与 `/install.ps1` 仍作为对外安装入口保留，执行后会从 `https://roll-dist.duliday.com` 下载大包；ECS 本地 `/releases/` 继续同步写入，用于兼容 `2.4.0` 及更早独立安装版本执行首次 `roll update` 过渡升级。

同步后从 CDN 下载根目录安装脚本、stable manifest、平台索引和正式安装包。核对索引与 manifest 中的版本、大小及 SHA-256，验证归档的完整下载和 Range 请求，并用隔离目录执行当前平台的安装脚本。切流后 `.oss-mirror.json` 与 OSS 同步成功是 `finalize.sh` 激活本地 `stable` 的硬前提，配置缺失或为符号链接时直接拒绝发布，避免激活指向未同步 CDN 的安装脚本。

### CI 下载与发布恢复

六个平台通过原生验收后，assemble 上传 `standalone-publication`，将不可变 artifact ID 交给 deploy。部署工具来自本次 workflow 的固定提交。Runner 通过只读 Actions API 获取该 artifact 的大小、SHA-256 和短期 HTTPS 下载地址，使用已校验主机密钥的 SSH 连接将下载地址通过标准输入交给专用发行用户。GitHub token 只在 runner 上使用。

发行服务器最多用 4 条 HTTPS 连接并行下载，每段 4 MiB。每段 15 秒无数据、连接中断、提前结束，或连续 20 秒平均低于 80 KiB/s 时，从该段已收字节处重连。每段每张票据最多请求 3 次。票据过期或临时错误时，runner 可重新签发下载地址，每次 deploy 最多使用 3 张票据。服务端忽略 Range 时，接收器从零开始单独请求完整 ZIP。

已收字节保存在发行用户私有的 `staging/.pull-cache/<GitHub SHA-256>/`，同一产物跨 CI 重跑可继续下载。缓存锁随进程退出释放。日志显示已收字节、总量和本次传输的平均速率。接收器按顺序拼接各段，核对整包大小和 SHA-256 后，才解压至本次 run/attempt 的 staging。解包成功或摘要不匹配时删除对应缓存。其他中断留下的缓存会在后续下载时清理，保留期为距最后一次尝试 3 天。`finalize.sh` 继续核对各文件及六个平台索引，随后同步 OSS 并激活本地 stable。部署 step 限时 30 分钟，job 限时 35 分钟。

同一工作流可只重跑失败的 deploy，复用已通过验收的 artifact。在更新部署工具后，使用新 main 上的 `distribution.yml` 并指定 `publish=true`。流程优先复用该 Core 发布提交对应的 main push Release run 中仍有效的 publication artifact；过期或缺失时重新按发布标签构建。保留期为 3 天。发布失败后保留对应 staging 供诊断，仅在确认旧进程退出后定向清理。

## 用户升级与慢速下载

脚本安装的 Roll 通过 `roll update` 下载独立发行包。发行清单查询的时限为 30 秒，发行包下载的总时限默认 15 分钟，与安装脚本一致。下载时显示已下载大小、总大小、百分比、平均速度和预计剩余时间；终端每秒刷新，非交互日志每 5 秒输出。下载结束后分别提示校验、解压与启动验证。进度达到 100% 仅代表下载完成，全部验证通过后才进入更新维护阶段。

慢速网络可以单独调整发行包下载时限，例如 30 分钟：

```sh
roll config set install.distribution-download-timeout-ms 1800000
```

对应的配置为：

```yaml
install:
  distribution-download-timeout-ms: 1800000
```

`install.network-timeout-ms` 继续控制 npm 安装，默认 120 秒；它不再控制发行包下载或发行清单查询。正常下载失败会清理不完整包和临时目录，保留当前版本；重试会重新下载。

总下载时限与连接等待时限不同：Node 内置 fetch 默认等待响应头或连续无响应体数据的时限为约 5 分钟，网络连接阶段也可能更早超时。调大总下载时限不会延长这些底层时限。连接断开或底层超时会显示已下载大小、耗时和底层原因；未收到数据时优先检查网络和代理。[Undici 超时说明](https://github.com/nodejs/undici/blob/main/docs/docs/api/Client.md)。

仍在运行 0.42.3 及更早脚本安装版本的用户，应先使用旧版支持的配置跨过首次升级；已有配置文件时运行：

```sh
roll config set install.network-timeout-ms 900000
roll update
```

未创建配置文件时，先运行 `roll config init`，或在已有 `roll.config.yaml` 的 `install` 段设置该字段。升级到修复版后，可将 `install.network-timeout-ms` 恢复为 `120000`，独立发行包仍默认允许下载 15 分钟。

## 上线验收

先确认网站根路由行为不变、缺失 `/releases/...` 返回 404、脚本返回纯文本、TLS 和缓存头正确。然后在六个平台的无 Node/npm 环境从真实 HTTPS URL 安装版本 A，安装并调用真实 npm Agent。发布不同版本 B 后运行 `roll update`，核对 CLI、Agent 和已配置后台服务的实际解释器及版本。

记录每个平台的安装、升级和故障恢复结果。缺少 SSH secrets、服务器路由或第二个已发布版本时，应报告上线验收未完成，不能把生成工作流视为真实闭环已完成。
