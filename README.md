# 与AI同行视频工作台

将 WalkingwithAI Studio 的 v1 API 封装为 DeepSeek Harness 工具。默认连接 `http://127.0.0.1:7860`，无需构建或额外 npm 依赖。

## 直接使用

安装后，在对话中说明需求即可，例如：

- “用视频工作台生成一个 5 秒的雨夜霓虹城市视频，横屏，低显存模式。”
- “把 `D:\素材\角色.png` 作为首帧，生成人物抬头微笑的视频。”
- “用这三张参考图生成一个 8 秒竖屏动漫互动短片，完成后下载。”
- “用 `portrait.png` 和 `speech.wav` 做数字人口型视频。”
- “看一下视频任务队列，取消刚才那个任务。”

模型会使用以下工具：

| 工具 | 用途 |
|---|---|
| `video_generate` | 单个或批量生成，支持 t2v、i2v、r2v、avatar、超分、补帧和 LoRA |
| `video_assets` | 上传本地图片、音频或视频，返回素材 ID |
| `video_jobs` | 健康检查、模型与参数能力、任务列表、状态和取消 |
| `video_outputs` | 查询或下载生成结果 |

素材字段接受工作台素材 ID，也接受本地路径。相对路径以当前 Session 工作目录为基准。默认异步提交；设置 `wait: true` 才等待完成并下载。下载保存到 `walkingwithai-outputs/<job_id>/`，不覆盖同名文件。

## 配置

在插件配置中可修改：

```yaml
baseUrl: http://127.0.0.1:7860
downloadDirectory: walkingwithai-outputs
```

工作台当前只提供 MiniMax H3 的 t2v、i2v、r2v、avatar 四种模式。文生图不是当前 API 的能力。分辨率必须是 32 的倍数；视频时长为 2–15 秒。素材上限为 9 张参考图、3 个参考视频、3 段参考音频，最多 10 个 LoRA。

本地素材会发送到配置的工作台。生成会实际消耗 GPU 和时间；`video_jobs` 的 `cancel` 会取消指定任务。插件不提供清空整个队列或修改工作台 API Key 的工具。

## 开发与验证

```powershell
npm test
```

`studio.js` 中的 `StudioClient` 可独立用于 Node.js 24.9 及以上版本。
