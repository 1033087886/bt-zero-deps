# Node.js Zero-Dependency Toolkit

当前项目包含两个独立入口：

1. `server.js`：静态文件服务器（目录浏览 + Range）
2. `bt.js`：BitTorrent MVP 下载器（零第三方依赖）

## 入口 1：静态文件服务器（保留原功能）

```bash
node server.js --dir . --port 0 --host 127.0.0.1
```

常用参数：
- `--dir <path>`：共享目录（默认当前目录）
- `--port <num>`：监听端口（默认 `0` 自动分配）
- `--host <host>`：监听地址（默认 `127.0.0.1`）

## 入口 2：BitTorrent MVP 下载器

### 功能范围

- 读取并解析 `.torrent` 文件
- 内置 bencode 解析/编码
- 支持 HTTP/UDP tracker announce
- 支持 peer 协议关键流程：
  - handshake
  - bitfield/have
  - interested/unchoke
  - request/piece
  - piece SHA1 校验
- 支持单文件与多文件写盘
- 支持断点续传（本地进度文件）
- CLI 实时进度输出
- 无任何第三方依赖

### 使用方式

```bash
node bt.js --torrent ./example.torrent --out ./downloads
```

常用参数：
- `--torrent <path>`：`.torrent` 文件路径（必填）
- `--out <dir>`：下载目录（默认 `./downloads`）
- `--port <num>`：announce 时上报的本地端口（默认 `6881`）
- `--peer <ip:port>`：手动指定 peer（可重复）
- `--progress-file <path>`：自定义进度文件路径
- `--timeout-ms <num>`：网络超时（默认 `10000`）
- `--block-size <num>`：request 块大小（默认 `16384`）
- `--max-rounds <num>`：tracker/peer 轮次（默认 `3`）
- `--no-resume`：忽略已有进度文件
- `--self-test`：运行本地合成自测

进度文件默认形如：
- `downloads/.<torrentName>.<infoHash>.bt-progress.json`

## 最小验证（不下载真实版权内容）

本项目提供本地合成自测，不访问真实版权资源：

```bash
# 语法检查
node --check server.js
node --check bt.js
node --check bt/bencode.js
node --check bt/torrent.js
node --check bt/tracker.js
node --check bt/peer.js
node --check bt/storage.js
node --check bt/progress.js
node --check bt/selftest.js

# 本地模块自测（离线必跑；网络集成在可监听环境自动执行）
node bt.js --self-test
```

