# Node.js Zero-Dependency Toolkit

本项目保留并继续增强以下入口与能力（零第三方依赖）：

1. `server.js`：静态文件服务器（原入口保留）
2. `bt.js`：BitTorrent CLI 下载器（原入口保留）
3. `ui.js`：本地 Web UI 服务（原入口保留）

## 已实现能力（当前真实状态）

- `.torrent` 下载（单文件/多文件）
- magnet：`btih`（hex/base32）、`tr`、`x.pe`、`ut_metadata`（BEP 9）
- tracker：HTTP/HTTPS/UDP announce
- DHT（MVP）：`get_peers` 递归查询
- PEX（MVP）：`ut_pex` peers 注入
- 启动策略（首轮）：若 tracker 已返回足量 peers（当前阈值 5），优先立即拨号 tracker peers；DHT 延后到拨号启动后后台补充，不再阻塞首块下载启动；若本轮无 peers，仍会等待一次 DHT 结果兜底
- Magnet 元数据启动优化（国内网络友好）：
  - 元数据阶段采用 `tracker-first`，不再默认先阻塞等待 DHT。
  - 若 magnet 自带 tracker 稀少，可注入一组公开 tracker 作为 metadata bootstrap（可配置）。
  - 元数据阶段默认 `TCP-first`，并发尝试更多候选 peer，失败快速淘汰并切换下一批。
  - 对 `ut_metadata` 不支持、extension handshake 超时、连接秒断等失败会快速归类并提前放弃该 peer。
  - “首个 metadata 获取”作为独立阶段输出：`metadata-stage`、`metadata-ready`。
- piece SHA1 校验、断点续传、进度持久化
- 下载阶段吞吐调度增强：
  - 多 peer 并发 + per-peer block pipeline（可并行请求多个 block）
  - partial piece 跨 peer 续传（不再因单 peer 断开就丢弃整段已收数据）
  - peer 质量打分与惩罚（高质量 peer 优先保留，秒断/超时/无 bitfield 更快降权）
  - 首块策略优化（优先尝试更易先完成的 piece，降低长期 `completedPieces=0` 概率）
- Web UI 任务管理：创建/查看/启动/停止/恢复/删除（删除时可选是否同时删除该任务本地文件与进度文件，且不会删除下载根目录本身）

### uTP 数据通道（本轮）

- 已支持真实 uTP 数据收发路径（不再只是 probe）：可承载 BitTorrent peer wire 握手/消息/分片下载。
- peer 建连支持 transport 策略：`utp-preferred | auto | tcp | utp`。
- 保留 TCP 路径并可回退（按策略与 `--no-transport-fallback` 控制）。
- 仍保留 `uTP probe` 统计能力（用于可达性观测）。

### IPv6 支持（本轮）

- peer 地址解析与表示支持 IPv6（含 `[ipv6]:port`）。
- tracker HTTP `peers6` 可解析并进入 peer 列表。
- tracker announce 支持 IPv6 优先偏置（`--prefer-ipv6`），并在 UDP tracker 域名场景下优先解析 AAAA。
- UDP tracker announce 响应会按连接地址族解析 compact peers（IPv4: 6-byte，IPv6: 18-byte）。
- PEX `added6` 可解析并进入 peer 列表。
- 与 peer 建连支持 IPv6（TCP/uTP outbound）。
- 下载阶段调度可在 IPv4 表现差时自动偏向 IPv6（且可被 `--prefer-ipv6` 强制启用）。

## 真实边界/限制（未伪装为全支持）

- DHT 仍是 **IPv4 主路径**：当前查询 socket 为 UDP/IPv4，未实现完整 IPv6 DHT 路由/查询栈。
  - 代码可解析 `values6`（若上游返回），但这不等价于完整 IPv6 DHT 实现。
- UDP tracker 尚未实现同一请求内混合地址族 peers 的扩展协商（当前按 tracker 连接地址族解析返回 peers）。
- uTP 为可用工程实现（可承载实际 peer wire），但不是完整主流客户端级拥塞控制/性能调优实现。

## 入口 1：`server.js`

```bash
node server.js --dir . --port 0 --host 127.0.0.1
```

## 入口 2：`bt.js`

### 示例

```bash
# .torrent
node bt.js --torrent ./example.torrent

# magnet
node bt.js --magnet "magnet:?xt=urn:btih:...&tr=udp://..."
```

### 常用参数

- `--torrent <path>`
- `--magnet <uri>`
- `--out <dir>`（默认 `/mnt/bt_share_192_168_1_140_1/BT`）
- `--port <num>`
- `--peer <ip:port>`（支持 `[ipv6]:port`）
- `--transport <mode>`：`utp-preferred|auto|tcp|utp`
- `--net-profile <name>`：`auto|default|cn`（默认 `cn`）
- `--prefer-ipv6`
- `--no-transport-fallback`
- `--utp-connect-timeout-ms <num>`
- `--utp-retransmit-ms <num>`
- `--max-peer-concurrency <num>`
- `--progress-file <path>`
- `--timeout-ms <num>`
- `--block-size <num>`
- `--max-rounds <num>`
- `--max-dht-queries <num>`
- `--max-dht-peers <num>`
- `--max-utp-probes <num>`
- `--no-dht`
- `--no-pex`
- `--no-utp-probe`
- `--no-resume`
- `--self-test`

## 入口 3：`ui.js`

```bash
node ui.js --host 127.0.0.1 --port 3030
```

可选：`--net-profile auto|default|cn`、`--prefer-ipv6`（会作用到 UI 创建的下载任务）

打开：`http://127.0.0.1:3030/`

默认下载目录：`/mnt/bt_share_192_168_1_140_1/BT`

UI 详情页新增可见：

- 当前 transport（tcp/utp）与模式
- 当前/最近成功 peer 的地址族与来源
- peers 来源统计（tracker/dht/pex/manual/magnet）
- peers 地址族统计（ipv4/ipv6）
- family 维度尝试/连接/成功/活跃统计（ipv4/ipv6）
- 活跃 peer / 有效 peer / 惩罚 peer 数
- pipeline 深度、inflight request、verified/inflight 关系
- transport 尝试/成功统计
- metadata 阶段与策略（便于判断卡在 tracker、DHT 还是 peer 拉取）
- peer 阶段日志：`tcp_connected / utp_connected / bt_handshake_ok / bitfield_seen / unchoked / first_block_received / first_piece_verified`

## 验证（建议完整执行）

```bash
# 1) 全量语法检查
node --check server.js
node --check ui.js
node --check bt.js
for f in bt/*.js; do node --check "$f"; done
node --check ui/app.js

# 2) 自测（离线 + 可选本地网络）
node bt.js --self-test
```

`--self-test` 包含：

- 离线模块检查
- 合成 TCP 网络集成检查（环境允许时）
- 合成 uTP 数据通道集成检查（环境允许时）
- IPv6 回环检查（环境允许时）

在受限沙箱下，listen/bind 或 IPv6 可能不可用，测试会自动 skip 并明确原因。

## 兼容性

- 全部使用 Node.js 内建模块，无 npm 依赖。
- 当前默认下载目录已切到已挂载 SMB 路径：`/mnt/bt_share_192_168_1_140_1/BT`。
- 路径处理使用 `path.resolve/path.join`，对 Windows 基础使用保持友好。
