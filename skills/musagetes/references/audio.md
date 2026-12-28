# 音频处理、CUE、压缩包与 DVD/BD 排除

## 工具能力

按步骤选用已安装的验证工具（不自动安装依赖）：`ffmpeg` / `ffprobe`（真实 codec、解码与时长检查）、`flac` / `metaflac`（FLAC `-8` 编码、完整性测试与原生标签）、`kid3-cli`（多格式原生标签读写）、`shntool`（整轨分轨）、`mac`（APE 无损解码）、`beets`（仅在路径经 `check-paths` 核验后辅助，禁用其路径模板），以及系统解压/编码工具（`7z`、`unzip`、`bsdtar`、`unrar`、`iconv`）。

## 只读扫描与压缩包安全

先用 `library_guard.py inventory --hash` 建立完整清单，再逐项运行只读 `audio-info`、`check-cue`、`check-archive` 检查真实容器/codec、原生标签、内嵌封面、侧车/内嵌 CUE 及压缩包成员；**不得凭扩展名或缺少 `.cue` 文件做假设**。

- 明确为音乐则入队；非音乐侧车登记处置；DVD/BD 按下方规则排除；类型不明或流损坏标记 `REVIEW_REQUIRED` 保持原样。
- **压缩包**：解压前必须运行 `library_guard.py check-archive`（或等效成员列表预检）。存在绝对路径、`..` 穿越、符号/硬链接、特殊文件或无密码加密时，严禁解压，保持原包并标记 `REVIEW_REQUIRED`。预览/审计模式只列成员、不解压。
- 已完全替代的音乐压缩包或 100% 仅含已排除 DVD/BD 介质的纯特典包，按[文件角色与原始文件策略](execution.md#文件角色与原始文件策略)与[清理规则](delivery.md#清理)仅在音乐全部完成并通过终审校验后清理；含任何未替代音乐或未知成员的混合包必须保留。

## 音频格式与转码校验

按 `audio-info` 输出的真实 codec 与 `policy_action` 处置：

- **可无损解码的无损音频**（PCM WAV/AIFF、APE、ALAC、WV、TTA、TAK 等）：转为 `FLAC -8`（APE 优先 `mac`，回退 `ffmpeg`，管道流式送入 `flac -8` 避免落盘整轨未压缩 PCM）。
- **FLAC**：先执行完整性测试（`flac -t` / `ffmpeg` 完整解码），通过后再重编码为 `FLAC -8`；损坏或解码失败的流标记 `REVIEW_REQUIRED` 并保留原文件。
- **DSD（DSF/DFF）与有损音频（MP3/AAC/Vorbis/Opus/AC-3/WMA）**：**严禁转码**，仅通过 staging 副本更新标签、封面与规范路径。
- **视频容器（MKV/MP4 等）与 DVD/BD 镜像**：不按音频转码或提取音轨，按[非音乐 sidecar 条件清理规则](delivery.md#非音乐-sidecar-条件清理规则)处置。
- 任何转码输出必须验证命令成功、完整可读解码、声道/采样率/位深无非预期变化、时长与曲目数一致，且全部校验通过前保留源文件。批量整理推荐由 `album_pipeline.py prepare-audio` 提前在受控多核池完成无损转码/分轨并流式记录一次源 PCM SHA-256；后续在 staging 写入 FLAC 标签与封面时，校验 `STREAMINFO`（采样率/声道/位深/总采样数与 `md5_signature`）不变即可证明音频帧未被改写，避免暂存期重复 `ffmpeg` 全轨解码，最终发布到目标目录后再做一次终态 PCM 等价复核。

## 整轨与 CUE

1. 同时核查侧车 CUE 与内嵌 CUE（二进制 `CUESHEET` 块及文本 CUE 标签）；两者并存冲突时记录依据、不自动任选。计划分轨的镜像不要先整盘转码到 staging 再重复分轨。
2. 对每个侧车 CUE 运行 `library_guard.py check-cue`：路径逃逸（`..`/绝对路径/状态目录）、源音频缺失、无法解码、非法 MSF 时间或索引倒退时，**严禁猜测切点或用网络曲目表伪造切点**，保留原文件并标记 `REVIEW_REQUIRED`。仅当 `partition` 核验该侧车为多轨分文件 EAC 留存 `.cue`（`FILE` 数与 `TRACK` 数相等且 `>= 2`、全部唯一问题为 `.wav` 缺失、且每个缺失 `.wav` 在同目录均存在精确 1:1 对应的 `.flac` 音轨）时，将该 `.cue` 标记为 `stale_sidecar_cues` 并按独立音轨专辑放行（单文件整轨镜像缺失或任何路径逃逸/索引错误仍严格阻断）。
3. 校验通过后按索引分轨并按音频格式规则转码，核对曲目数、顺序、可解码性与总时长；整张专辑终审前保留整轨、CUE 与 LOG。分轨输出逐轨接回原专辑的检索、标签、封面与归档流程（仅明确请求“只分轨”时除外）。

## DVD 与 BD 碟排除与计数

- **DVD 与 BD（含 DVD-Video `VIDEO_TS`、DVD-Audio、Blu-ray `BDMV`、`.vob`/`.m2ts`/`.iso`）一律排除在音乐成品元数据范围外**；不得将其曲目、碟号或专属艺人混入音乐标签（不可仅凭文件名含 `DVD`/`BD` 误杀普通音乐音轨）。
- **先排除 DVD/BD，再进行曲目数/碟数/总时长比对**：仅因排除 DVD/BD 导致的与原发行总碟数差异记为 `SKIPPED`，不构成缺失音轨或阻断。
- **总碟数只计最终保留的音乐碟并连续重排**：保持音频碟相对顺序，将 `DISCNUMBER` 连续编号为 `01`..N，`DISCTOTAL` 设为 N（如 2 CD + 1 Bonus DVD → 成品为 `DISCNUMBER=01`/`02`、`DISCTOTAL=02`，路径前缀 `0101`/`0201`；1 CD + 1 DVD → `DISCTOTAL=01`，单碟前缀 `01`；原 CD1 + BD2 + CD3 → 成品 `01`/`02`、`DISCTOTAL=02`）。`library_guard.py render-paths` 会自动拦截将同目录 `VIDEO_TS`/`BDMV` 计入 `DISCTOTAL` 的错误。
- 本地 DVD/BD 文件不转码、不提取音轨，纯 DVD/BD 分组不生成空专辑；在授权清理范围内随已完成发行按[非音乐 sidecar 条件清理规则](delivery.md#非音乐-sidecar-条件清理规则)处置。
