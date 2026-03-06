# Node.js Zero-Dependency Toolkit

本项目当前包含 3 个入口，且全部保持零第三方依赖：

1. `server.js`：静态文件服务器（保留原入口和行为）
2. `bt.js`：增强版 BitTorrent CLI 下载器（保留原入口）
3. `ui.js`：本地 Web UI 服务（新增入口）

## 总览

### 已实现能力（真实状态）

- `.torrent` 下载（单文件/多文件）
- Magnet 链接支持：
  - `xt=urn:btih:<infohash>`（40位hex 与 32位 base32）
  - `tr=` tracker 参数
  - `x.pe=` 基础 peer hint
  - 通过 `ut_metadata` 获取 metadata（BEP 9）
- Tracker：HTTP/HTTPS/UDP announce
- DHT（MVP）：
  - IPv4 `get_peers` 查询
  - 常见 bootstrap 节点递归查询
- PEX（MVP）：
  - 从 peer 扩展消息接收并注入 `ut_pex` peers
- uTP（MVP 边界）：
  - 已实现基础 SYN/STATE 连通探测模块
  - 当前下载数据通道仍以 TCP peer wire 为主
- piece SHA1 校验、断点续传、进度持久化
- Web UI 任务管理：创建/查看/启动/停止/恢复

### 当前边界（未宣称完成）

- uTP 不是完整高质量数据传输实现，当前重点是协议入口与连通探测。
- DHT 与 PEX 为 MVP 深度，优先覆盖常见流程，不等价于完整主流客户端实现。

## 入口 1：`server.js` 静态文件服务器

保持兼容，使用方式不变：

```bash
node server.js --dir . --port 0 --host 127.0.0.1
```

常用参数：
- `--dir <path>`：共享目录（默认当前目录）
- `--port <num>`：监听端口（默认 `0` 自动分配）
- `--host <host>`：监听地址（默认 `127.0.0.1`）

## 入口 2：`bt.js` CLI 下载器

### 示例

```bash
# 传统 torrent
node bt.js --torrent ./example.torrent --out ./downloads

# magnet
node bt.js --magnet "magnet:?xt=urn:btih:...&tr=udp://..." --out ./downloads
```

### 常用参数

- `--torrent <path>`：`.torrent` 文件路径
- `--magnet <uri>`：magnet URI
- `--out <dir>`：下载目录（默认 `./downloads`）
- `--port <num>`：announce 时上报端口（默认 `6881`）
- `--peer <ip:port>`：手动添加 peer（可重复）
- `--progress-file <path>`：自定义进度文件
- `--timeout-ms <num>`：网络超时（默认 `10000`）
- `--block-size <num>`：request 块大小（默认 `16384`）
- `--max-rounds <num>`：下载轮次（默认 `3`）
- `--max-dht-queries <num>`：DHT 查询上限（默认 `40`）
- `--max-dht-peers <num>`：DHT peer 上限（默认 `200`）
- `--max-utp-probes <num>`：uTP 探测上限（默认 `20`）
- `--no-dht`：关闭 DHT
- `--no-pex`：关闭 PEX
- `--no-utp-probe`：关闭 uTP 探测
- `--no-resume`：忽略已有进度
- `--self-test`：运行本地合成自测

默认进度文件：
- `downloads/.<torrentName>.<infoHash>.bt-progress.json`

## 入口 3：`ui.js` 本地 Web UI

### 启动

```bash
node ui.js --host 127.0.0.1 --port 3030 --downloads ./downloads
```

打开：
- `http://127.0.0.1:3030/`

### UI 支持

- 添加 `.torrent` 文件（浏览器读取后 base64 提交）
- 添加 magnet
- 任务列表与详情
- 状态/进度/速度/peer 数
- 文件列表与输出目录
- 启动/停止/恢复
- 错误与最近日志

### UI API（同进程）

- `GET /api/health`
- `GET /api/tasks`
- `POST /api/tasks`（`magnet` 或 `torrentBase64`）
- `GET /api/tasks/:id`
- `POST /api/tasks/:id/start`
- `POST /api/tasks/:id/stop`
- `POST /api/tasks/:id/resume`

## 最小验证

```bash
# 语法检查
node --check server.js
node --check ui.js
node --check bt.js
for f in bt/*.js; do node --check "$f"; done
node --check ui/app.js

# 离线/本地自测（网络受限自动降级）
node bt.js --self-test
```

## 沙箱/受限环境说明

在某些沙箱环境中，本地 socket `listen/bind` 可能被系统策略拒绝（`EPERM`）。

- `bt.js --self-test` 会自动跳过需要本地监听的网络集成项，并明确输出 skip 原因。
- `ui.js` 若无法监听端口，会输出清晰错误而不是伪装“已启动成功”。

## 兼容性说明

- 默认使用 Node.js 内建模块，无 npm 依赖。
- 路径处理使用 `path.resolve/path.join`，避免硬编码 Unix-only 路径，对 Windows 基础使用保持友好。
