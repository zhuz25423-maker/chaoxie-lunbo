# 笔耕

抄写轮播助手：把长文按句切分、像幻灯片一样轮播，方便一字一句手抄。整篇按原文排版显示，当前句红色加粗、上下文渐隐，自动滚动居中；朗读、段落提醒、自适应速度、进度保存、核对模式、PWA 安装都带。

在线体验（作者部署）：https://bigeng168.top

## 功能

- 粘贴或导入 .txt / .md / .docx / .pdf（本地解析）
- 按句轮播：当前句红字加粗 + 句首红条，上下文按距离渐隐
- 段落提示：屏幕文字 + 多停 3 秒 + 两声叮
- 朗读：在线真人声（Fish Audio）或本机语音；整篇语音可下载 mp3
- 自适应速度：按实际书写速度调整每句停留
- 进度自动保存（localStorage），完成后核对模式
- PWA：可安装到桌面，离线可打开页面外壳

## 自己部署

这是一个纯静态页面（`index.html` + `manifest.json` + `sw.js` + `icons/`），放到任意静态托管就能跑：GitHub Pages、Cloudflare Pages、Vercel、Nginx 都行。

### 1. 后端（可选，不配也能用）

在线真人语音和意见反馈需要两个 Cloudflare Worker，源码在 `workers/`，部署说明见 [workers/README.md](workers/README.md)：

- `workers/tts-worker.js`：语音合成。Fish Audio 的 API key 设为 secret `FISH_API_KEY`；三个音色的 reference_id 在文件开头的 `FISH_VOICES` 里换成你自己的。
- `workers/feedback-worker.js`：意见反馈。需要一个 KV namespace（绑定为 `FEEDBACK`）和一个读取口令 secret `TOKEN`。

### 2. 把后端地址填进页面

打开 `index.html`，找到顶部的部署配置：

```js
var TTS_BASE = "";       // 例如 "https://chaoxie-tts.<你的子域名>.workers.dev"
var FEEDBACK_BASE = "";  // 例如 "https://chaoxie-feedback.<你的子域名>.workers.dev"
```

填上你自己的 Worker 地址。留空也可以：语音自动回退到本机语音，反馈按钮会提示未配置。

## 打赏

如果笔耕帮到了你，可以请作者喝杯茶：

<table>
  <tr>
    <td align="center"><img src="assets/qr-wechat.jpg" width="200"><br>微信</td>
    <td align="center"><img src="assets/qr-alipay.jpg" width="200"><br>支付宝</td>
  </tr>
</table>

## 参与贡献

欢迎提 Issue（报 bug、提建议）和 Pull Request。改动请先在本地用浏览器打开 `index.html` 测一遍。

## 许可证

MIT，见 [LICENSE](LICENSE)。
