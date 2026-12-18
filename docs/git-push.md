# GitHub 推送备忘（本仓库）

面向本仓库向 `https://github.com/hewitt99/PokeCatch.git` 推送时的已知故障与可用做法。远程默认 HTTPS。

## 现象（已踩过）

| 报错 | 常见时机 |
| --- | --- |
| `fatal: unable to access '…': Empty reply from server` | `git push` 卡住约 1–2 分钟后失败 |
| `LibreSSL SSL_connect: SSL_ERROR_SYSCALL in connection to github.com:443` | 紧接着重试，TLS 握手中断 |

工作区与提交本身通常没问题（`git status` / `ahead N` 正常）；失败发生在上传阶段。

## 诱因（本仓库相关）

1. **体积**：`extension/wasm/pokecatch_wasm_bg.wasm` 约 1MB+，单次 push 含二进制时更容易超时或被中途掐断。
2. **HTTP/2**：部分网络 / LibreSSL 组合下，Git 默认 HTTP/2 推 GitHub 会空响应；强制 **HTTP/1.1** 更稳。
3. **瞬时网络**：同命令隔几秒再试有时直接成功，属链路抖动，不必先改历史。

## 推荐命令

```bash
# 日常：强制 HTTP/1.1，并放大 POST 缓冲（含 wasm 时建议）
git -c http.version=HTTP/1.1 -c http.postBuffer=524288000 push origin HEAD
```

可选（慢链路、长时间无进度时少被误杀）：

```bash
git -c http.version=HTTP/1.1 \
    -c http.postBuffer=524288000 \
    -c http.lowSpeedLimit=0 \
    -c http.lowSpeedTime=999999 \
    push origin HEAD
```

- **不要**把 `http.postBuffer` / `http.version` 写进全局 `git config` 除非本人明确要求；本仓库用一次性 `-c` 即可。
- 失败后先 `sleep` 数秒再原命令重试；连续 `Empty reply` / `SSL_ERROR_SYSCALL` 多半仍是传输层，不是 hook 或鉴权。

## 排障顺序

1. `git status -sb`：确认已提交、仅 `ahead`，不是 rebase/冲突。
2. 用上面的 HTTP/1.1 + `postBuffer` 再推。
3. 仍失败：查本机到 `github.com:443`（代理、VPN、公司网）；鉴权错误会是 `401`/`403`/`Authentication failed`，与上表不同。
4. 勿用 `push --force` 到 `main` 来「解决」空响应——与推送中断无关。

## 与提交策略

大改动可拆成少量 commit（例如 ≤3）再一次 push；拆 commit 不替代 HTTP/1.1，只减少单次叙事混乱。二进制 wasm 仍会占带宽。

## 记录

- 2026-12-18：`main` 推 3 commit（含更新后的 wasm）时先 `Empty reply`，再试 `SSL_ERROR_SYSCALL`；随后同一 HTTP/1.1 + `postBuffer=524288000` 命令成功（`6b54b7c..2c54c60`）。
