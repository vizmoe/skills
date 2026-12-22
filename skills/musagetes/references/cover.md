# 封面规则

候选来源优先级：已核验的原内嵌正面封面、MusicBrainz / Cover Art Archive、Apple Music / iTunes；仅当上述来源均未获得可靠且高质量的合格正面封面时，才进入[本地扫图兜底裁切提取](#本地扫图兜底裁切提取封面)分支。文件名 `cover` / `front` 不能单独证明身份。

## 版次与几何校验

像素比较前，先对照有序曲目（按原碟/轨号核对标题、艺人、时长）、目录号与版次（初回/通常/限定/再发行）、媒介与随附关系及来源地区；任何关键版次差异未解释时排除候选（同名同日期同曲数但曲序不同不能过关）。

确认同一发行后再筛选几何质量：

1. 使用 `library_guard.py cover-info` 完整解码图片（含 EXIF 矫正），要求 `W > 0, H > 0` 且近似正方形 `max(W, H) * 5 <= min(W, H) * 7`（比例 ≤ 1.40）。
2. **禁止拉伸、补边或对单面非方形主图强行截断以凑比例**；如需缩放仅允许等比例缩放并复核。
3. 满足版次与比例前提下，优先像素数 `W × H` 较高者（相同时优先体积较大者）。每轨仅嵌入唯一正面封面（`type=3`，JPEG/PNG）并通过 `check-readback` 核对哈希；最终成品目录不保留外置封面。FLAC `METADATA_BLOCK_PICTURE` 存在 16 MiB（`16,777,215` 字节）硬上限（`album_pipeline.py stage-album` 写标前强制拦截超限图片）：若超高分辨率候选（如 4000×4000）超出上限，改选同版次可落入上限内的较小尺寸候选或按比例缩放后复核。
4. 支持嵌入封面但所有来源均无可靠且比例合格正面图时，标记 `REVIEW_REQUIRED`、保留源与原封面，不得进入破坏性清理。

## 本地扫图兜底裁切提取封面

仅当网络双源与原内嵌图均未提供合格正面封面时，检查随附本地扫图（`.jpg`/`.png`/`.tif`/`.webp`/`.bmp`/`.gif`）：

1. 先核对册页、侧标、封底或碟面上的标题、艺人、目录号、条码与曲目表，确认属于当前目标发行；排除盘面、封底、单条侧标、纯歌词页或内页插图。
2. 独立正面扫图通过 `cover-info` 校验后复制到 `albums/<album_id>/staging/`，记 `cover_source: "local_scan_front"`。
3. 多面展开图（如 2:1 正反面小册子对开页、带白边/侧标扫描框）先用 `library_guard.py cover-info --crop LEFT,TOP,RIGHT,BOTTOM`（EXIF 矫正后坐标）预检真实正面画幅边界与比例，再非破坏性裁切输出至 staging，记 `cover_source: "local_scan_crop"`。**禁止原地覆写原始扫图、禁止拉伸或补边。**
4. 裁切产物须再过 `cover-info` 与嵌入 `check-readback`，在 `details.assessment.cover` 记录 `cover_source`、`online_cover_found: false`、源路径与 SHA-256、裁切框及最终尺寸。
5. 因未取得高质量网络封面，按[非音乐 sidecar 条件清理规则](delivery.md#非音乐-sidecar-条件清理规则)必须保留该专辑的原始扫图、CUE、播放列表与文本 sidecar。

## 父产品或套装图片

官方父产品/套装图仅可在官方目录同时证明父产品目录号、随附目标 CD 关系及曲目对应后，作为 `parent_package` 参考图归档到 `preserved/<album_id>/artwork/` 并显式注明“父产品/套装图片，非独立 CD 正面”；不加入默认 `release_front` 候选，不自动嵌入为正面封面，不满足标准封面通过门槛，也不将父目录号写成 CD 的 `CATALOGNUMBER`。
