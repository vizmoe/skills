# 复核、清理与交付

状态取值表（执行/匹配/处置维度）、非音乐 sidecar 扩展名矩阵及报告分类均由 `scripts/policies.json` 唯一维护，并由 `library_guard.py`、`cleanup-audit.py` 和 `report-audit.py` 强制校验（运行 `schema` / `--schema` 查询）。

## 每张专辑复核清单

### 发布前阻断检查

- [ ] 采纳事实已通过对应层级的身份与置信度核验，双源查询与逐轨映射有记录（[元数据与来源](metadata.md)）。
- [ ] 真实 codec、完整解码及适用转码校验通过（[音频处理](audio.md)）。
- [ ] 原生读回（`check-readback`）与白名单校验（`check-tags`）通过，允许的缺失在 `omissions` 中有查询证据；艺人规范化、多值与信用配对全部核验（[艺人规则](artists.md)）。
- [ ] 唯一正面封面身份、解码、比例及嵌入读回通过（或记录本地扫图裁切坐标与源哈希）（[封面规则](cover.md)）。
- [ ] 碟轨统计（已排除 DVD/BD）与规范路径由读回标签经 `render-paths` / `check-paths` 核验无冲突，发布使用拒绝覆盖操作（[执行与路径](execution.md)）。

### 清理前完整复核

- [ ] 发布后现存成品文件及 SHA-256 与上述证据一致；排除介质、未匹配曲目与混合压缩包均独立登记。
- [ ] 初始扫描的每个源文件都有明确去向（成品、隔离清理、归档保留或原位保留），无未证明归属项。

### 清理后检查

- [ ] 成品目录仅含合规音轨且指纹与发布记录一致；删除、归档与原位保留均逐项对账。
- [ ] 运行 `library_guard.py history` 与 `library_guard.py staging-audit`（传入全部 `--state-dir`），确认无过期成品哈希、无孤立 staging/quarantine 文件、无临时/PCM 残留、无空 staging 目录且无未登记 `.staging` 旁路目录；`COMPLETED` 专辑不再持有 `role: "staging"` 文件。

## 清理

清理仅在发布成功且全张适用复核（含字节/PCM/packet 音频等价证明与原生读回）全部通过进入 `COMPLETED` 后进行。默认策略为 `original_policy: delete-after-verification`；若用户要求 `preserve` 或存在任何阻断/失败/未验证等价项，原始文件与原目录必须原位保留。**扩展名本身绝不授权删除。**

- 被替代的原始音频、整轨镜像、已完全替代的音乐压缩包及工作/衍生副本，须先逐文件移入受保护 `.musagetes/quarantine/` 并保存等价证据，经 `cleanup-audit.py` 审计通过且所有快照与 manifest 对账无误后，才最终移除隔离副本；禁止通过篡改 JSON 假装撤销删除。
- 专辑达 `COMPLETED` 时清空其 staging、回滚备份与空工作目录；属于当前可清理工作目录且逐项登记的系统垃圾文件（`Thumbs.db`、`desktop.ini`、`.DS_Store`）可同步移除。
- 用户明确保留、含跨专辑引用或需归档的资料独占复制到 `preserved/<album_id>/<相对路径>` 并验证 SHA-256；未识别、不可读、归属不明、符号链接及含未替代音乐/未知成员的压缩包一律原位保留。

### 非音乐 sidecar 条件清理规则

在已授权清理范围内且专辑音频已达 `COMPLETED` 时，使用 `library_guard.py check-sidecars` 校验所有非音乐 sidecar（`.cue`、`.m3u`/`.m3u8`、扫图图片、`.log`/`.txt`/校验文本及已排除的 DVD/BD/视频容器，扩展名表由 `policies.json` 维护）：

- **同时取得高质量网络正面封面（`online_cover_verified: true` 且 `cover_source: "online"`）与可靠网络元数据（`online_metadata_verified: true`）**：可清理该专辑专属非音乐 sidecar 及已排除 DVD/BD/视频容器（纯特典压缩包须先核验 100% 仅含被排除介质），并逐项记录路径与 SHA-256。
- **缺失高质量网络封面或缺少可靠网络元数据（含使用 `local_scan_front` / `local_scan_crop` 兜底封面的情况）**：**必须保留**全部非音乐 sidecar（`.cue`、`.m3u`、扫图、`.log`/`.txt` 及随附视频容器）作为原始依据与恢复来源，不得清理。

### 空目录

逐文件处置后，按深度从深到浅对计划内可清理的变空专辑源目录与工作目录执行 `rmdir`（`original_policy: preserve` 时不清理原始目录）；根目录、状态目录、其它专辑目录、符号链接与非空目录一律保留，绝不递归强删。

## 最终报告与对账

多专辑批量收口推荐先以 `album_pipeline.py publish-batch` 只读预检跨专辑路径，再以显式 `--confirm-publish` 自动串联原子发布、发布后 `check-readback` 与 PCM 等价复核、五阶段 `cleanup-audit.py`、条件 sidecar 清理、空目录 `rmdir`、合并 `report-audit.py --report-md` 及 `staging-audit`/`history` 校验；单专辑或手动收口则直接调用 `report-audit.py --root <abs> --input <manifest.json> --report-md <summary.md>`。确保报告与磁盘现存文件一致，清晰区分 `published`、`partial_matches`、`unidentified_audio`、缺封面、CUE 问题、保留证据、已清理副本与阻断项；同时明确注明 `original_policy`、LRC 生成开关及新建数量，不输出空 review 组或空快照，也不将未终结或待复核状态粉饰为全部通过。
