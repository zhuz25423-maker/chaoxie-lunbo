# 后端 Workers

两个 Cloudflare Worker 的源码，都是可选的。都不部署也能用：页面会自动回退到本机语音，反馈按钮提示未配置。

## tts-worker.js — 在线语音合成

- 路由：`GET /voices` 返回音色列表；`POST /tts` 合成一句（JSON `{text, voice}`，返回 mp3）。
- 主通道 Fish Audio（`s3-pro-free`，$0），失败重试一次后回退 Google，再回退 Edge；句子缓存 24 小时；每 IP 限速 120 次/分钟（内存内）。
- 部署：`npx wrangler deploy workers/tts-worker.js --name chaoxie-tts`
- Secret：`FISH_API_KEY`（Fish Audio 后台申请，Scoped key 只要 `tts:write` 权限）
  `npx wrangler secret put FISH_API_KEY`
- 音色：文件开头的 `FISH_VOICES` 是作者的三个 Fish 音色 reference_id，换成你自己的；`FISH_MODEL` 默认 `s3-pro-free`。

## feedback-worker.js — 意见反馈

- 路由：`POST /feedback` 提交；`GET /feedback` 读取（需请求头 `x-feedback-token`）；`DELETE /feedback?id=...` 删除（同上）。
- 需要：一个 KV namespace，绑定变量名 `FEEDBACK`；一个 secret `TOKEN`，作为读取/删除的口令。
- 部署：先在 Cloudflare 控制台建 KV（名字如 `chaoxie-feedback`），再用 wrangler 部署并绑定 KV 与 secret，或直接在控制台创建 Worker、粘贴源码、绑定 KV、设置 secret。
