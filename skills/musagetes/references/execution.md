# 执行、路径规划与恢复

## 运行边界与状态记录

音乐根目录来自用户授权，记录其绝对真实路径（符号链接先解析再传 `--root`；库内链接原位保留）。状态独占写入根目录内 `.musagetes/runs/<run_id>/`，安装目录保持只读；如 `.musagetes` 为链接或已有不明用户数据，登记替代状态目录并在每次 helper 调用传入 `--state-dir`。

每次运行保存 `run.json`（根目录、时间、模式、`metadata.version`、工具版本、用户例外、状态位置、批量参数、`original_policy`），以及扫描快照、来源证据、专辑计划、逐操作日志 `albums/<album_id>/operations.jsonl`、完整恢复快照 `albums/<album_id>/events/<sequence>.json` 和交付记录。大文件和网页用摘要与引用；纯审计结果写入用户指定的审计目录。

## 文件角色与原始文件策略

扫描时按来源链为每个文件分配稳定 ID 与角色（`original` / `working` / `derived` / `review` / `cache`）；不凭目录名、扩展名或字节相同推定可删除性。

- `run.json` 默认记录 `original_policy: delete-after-verification`（用户明确要求保留或纯只读审计时记录 `original_policy: preserve`）。
- 在 `delete-after-verification` 下，仅当整张专辑完成发布、原生标签/封面 `check-readback`、完整字节/PCM/packet 音频等价核验并通过[清理前完整复核](delivery.md#清理前完整复核)进入 `COMPLETED` 后，才经 `cleanup-audit.py` 逐文件隔离并清理已完整替代的原始音频、已完全替代的音乐压缩包及变空源目录；非音乐 sidecar 仍遵守[条件清理规则](delivery.md#非音乐-sidecar-条件清理规则)。任何阻断、失败、未核验项或用户要求 `preserve` 时，原始文件原位保留。
- `generate_lrc` 默认关闭；关闭时不调用 LRC 生成器且新建数量必须为零，不删除已有可信歌词。

## 规范路径规划与预检（审计与发布共用）

目标目录结构与字符清洗由 `scripts/music_rules.py` 唯一实现，**严禁另行维护 beets 路径模板**：

- 专辑目录：`[Album Artist][Album][Year]/`（同一发行的所有音频碟扁平存放在该目录）。
- 单碟音轨：`01 - Title - Artist.ext`；多碟音轨（排除 DVD/BD 后 `DISCTOTAL > 1`）：`0101 - Title - Artist.ext`（两位碟号 + 两位曲号）。
- 无专辑归属单曲：根目录下 `[Artist][Title].ext`。
- 多值艺人按最终标签顺序以 ` & ` 拼接仅用于路径显示，绝不回写标签。
- **审计/预览模式**：同样必须使用拟写的规范标签调用 `library_guard.py render-paths`（使用 `operation: "create"` 渲染规范目标路径，包括多碟 `0101`/`0201` 前缀，而不要在待规范音轨上用 `"operation": "keep"` 回显旧路径）并接 `library_guard.py check-paths` 验证无冲突、无超长路径且未将 DVD/BD 计入 `DISCTOTAL`，在报告中标明预测/待复核状态。
- **实际发布前**：使用写入后经 `check-readback` 读回的最终标签重新运行 `render-paths` 与 `check-paths`，并以原子拒绝覆盖方式移动/发布。

## 跨运行续做、批量与事务

每次开始先运行 `library_guard.py history` 核对最新专辑快照并与本轮 `inventory` 对账；`sequence` 按 `album_id` 跨运行严格递增，旧快照保持不可变。仅最新快照完整、指纹一致、`removed_paths` 仍不存在且 `skill_version` 一致时才可复用；任何改写过的成品都须追加新序号修订快照，绝不篡改旧事件。

- 默认每批 `batch_size=10` 张专辑；优先恢复未完成事务，其余按相对路径 NFC + casefold 排序；整轨分轨后的子轨接回原专辑队列不另算入队。
- **多专辑解耦流水线与并行 subagent（禁止单专辑内拆分）**：多张专辑先用 `library_guard.py partition --root <abs> --run-id <id>` 划分为互不相交的**整张专辑**工作单元（自动把专辑内部的 `Scans/`、`Spectrograms/`、`BDMV/**`/`VIDEO_TS/**` 等非音频子目录折入所属专辑，并识别已 1:1 压成同目录 `.flac` 的过时多轨 EAC `.wav` 侧车 `.cue` 使其保持 `parallel_safe` 且记入 `stale_sidecar_cues`；绝不把同一专辑内音轨拆给多个 subagent）。随后推荐按三段解耦执行以消除并发限流抖动与胶水脚本开销：
  1. **本地音频前置转码与单进程在线预检并行**：同时运行 `album_pipeline.py prepare-audio`（受控多核池完成独立音轨 `flac -8` / 无损转码、合法 CUE 分轨与一次性流式源 PCM SHA-256，不落盘 `.pcm`，自动忽略已核验的 `stale_sidecar_cues`）与 `album_pipeline.py prefetch-online`（单进程按主机串行限流完成 Apple/iTunes 跨区回退 + 批量 Lucene `OR` 合并 MusicBrainz/CAA 预检与高分封面自动预下载，401/403 主机整轮短路、冷却期非阻塞 `defer`）；完成后运行 `album_pipeline.py draft-plan` 为每张专辑确定性预填 `evidence/draft_plan.json` 与紧凑 `evidence/worker_brief.json`（含白名单键表、预检标签问题清单、封面候选对比矩阵与 `stage-album` 命令）。若仍有多 worker 并发在线请求，则必须共用 `source-throttle.py --state-file <shared_throttle_state>` 的 `operation: "reserve"` 原子占位。
  2. **轻量化专辑 subagent 语义/视觉判定 + 一站式暂存**：每名专辑 worker 仅读取本专辑 `worker_brief.json` 与 `draft_plan.json`（仅在需要目视核验封面或 Tier 2/3 补查时读取对应图片/证据），只做语义定夺、目视确认正面封面并写入 `album_plan.json`，单次调用 `album_pipeline.py stage-album` 完成写标/嵌图、`STREAMINFO` MD5 不变性核对、`check-tags`、`check-readback`、`render-paths`、`check-paths`、`check-sidecars`、不可变事件与 `worker_handoff.json` 落盘。
  3. **Coordinator 统一门禁收口**：先用 `album_pipeline.py publish-batch`（默认只读 dry-run）做跨专辑 `check-paths` 与暂存哈希/目标冲突预检；预检全绿后以显式 `--confirm-publish` 一键完成原子拒绝覆盖发布、全批发布后 `check-readback` 与多核 `flac -t`/PCM 等价复核、暂存退场、`COMMITTED`/`FINALIZED` 不可变事件、五阶段 `cleanup-audit.py`、条件 sidecar 清理、空目录 `rmdir`、合并 `report-audit.py --report-md` 及 `staging-audit`/`history` 终审。
- 连续 **3 张实际执行失败** 后暂停该根目录后续写操作并报告共同错误；成功一张重置计数，跳过/待复核/部分匹配不重置计数。
- 事务阶段按 `policies.json` 定义执行：`PLANNED → STAGED → VERIFIED → COMMITTED → FINALIZED`。需要改写但目标等于源路径时按冲突处理，须先将已登记源迁至无冲突恢复位置并核验后再预检发布。

### Staging 生命周期与退场

1. **按专辑隔离**：所有工作副本、解码缓冲、分轨/转码中间体和改标签回滚备份仅写入 `albums/<album_id>/staging/`；禁止全库前置拷入暂存，禁止在根目录自建未登记的 `.staging/` 旁路目录。
2. **完成即退场**：专辑达 `COMPLETED` 后、进入下一批前，必须清空该专辑的 staging、回滚备份与空目录，在终态快照移除所有 `role: "staging"` 项并登记 `removed_paths`；仅 `REVIEW_REQUIRED`、`FAILED` 或未终结专辑保留恢复副本。
3. **禁止向 staging 回流**：审计报告、边界映射归入运行证据或报告，需保留的非音乐 sidecar 归档到 `preserved/<album_id>/`。
4. **异常安全与门禁**：解码与转码优先管道流式传递给 `flac -8`，失败路径立即清理临时文件；结束前必须通过 `library_guard.py staging-audit`（规则由 `policies.json` 唯一维护）。
