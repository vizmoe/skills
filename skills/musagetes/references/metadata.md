# 元数据与在线来源核验

机器强制的 47 个白名单字段、输入别名、Apple 受控流派表、单值/日期/编号/信用配对与 CJK 姓名空格校验均由 `scripts/policies.json` + `library_guard.py check-tags` / `check-readback` 唯一维护（通过 `library_guard.py schema` 查询）。

## 白名单、原生存储与路径分离

- 先完整快照原始原生标签与多值顺序，映射输入别名后收敛到白名单字段，删除非白名单用户字段（`REPLAYGAIN_*`、`ROONALBUMTAG`、`COMMENT` 等）；不限制容器技术结构（如 `STREAMINFO`）。
- 优先使用各格式原生且可稳定读回的多值表示（Vorbis Comment 重复键；ID3v2.4 多字符串文本帧与 `TXXX`；MP4 标准 atom 与 `----:com.apple.iTunes:*`）。`LABEL`（唱片厂牌）与 `PUBLISHER`（版权/出版方）语义不同，不得机械合并。
- **标签与路径分离**：标签不做文件系统字符清理（保留原值中的 `:`、`/?*` 等）；路径字符清洗仅由 `render-paths` / `sanitize_component` 在生成目录名与文件名时执行，绝不回写标签。
- **`COUNTRY` / `GENRE` 缺失例外**：仅在穷尽可靠来源仍无明确值时可省略，并在 `omissions` 中记录查询证据与具体原因；不得凭推测臆造。

## 当前内嵌元数据优先

外部匹配前保存内嵌快照。已有 `TITLE`、`ARTIST`、`ALBUM` 及内部一致的 `ALBUMARTIST` 与音频、曲序和发行身份大体一致时优先保留；标点、大小写、全半角、罗马字/原文差异均不构成覆盖理由。除语义规范化规则外，仅满足以下条件才可覆盖：

1. 缺失、为空、明显乱码/截断或无意义占位值；
2. 强证据（时长、曲序、多源一致）证明原值属于另一录音或另一发行；
3. 同专辑内部同一语义混杂冲突且能可靠定位错误值；
4. 语义规范化强制项：清理 Apple 末尾 ` - Single` / ` - EP` 后缀、规范化日文个人姓名空格与多值实体/信用配对（见[艺人规则](artists.md)）、排除 DVD/BD 后连续重排碟号、或将外部流派明确映射至 Apple 受控词表；
5. 用户明确指定按某来源改写。

- **Apple 后缀清理**：仅删除确认属于平台发行类型标识的末尾 ` - Single` / ` - EP`（不误伤正式名主体、`Deluxe`/`Remastered`/`Live` 等版本说明，也不改 `TITLE`/艺人）。
- **Genre 受控词表**：仅写入 `policies.json` 中 Apple Music Genre Codes + `Vocaloid`；`Vocaloid` 可与其它已核验流派并存（MikuDB `Type: Vocaloid` 可补充而不覆盖已有流派）。

## 在线来源优先级与置信度门槛

外部查询须通过 `source-throttle.py` 按主机串行限流（带联系信息的 MusicBrainz `User-Agent`，仅随 `GET`/`HEAD` 重定向，严禁记录凭证/Cookie，响应缓存于 `.musagetes/runs/<run_id>/evidence/`），并用 `search-ledger.py --require-dual-source` 记录全部查询（含零结果与失败）以证明覆盖完整。多专辑批次优先使用 `album_pipeline.py prefetch-online` 单进程串行预检：自动提取 Mora 商品 UUID 条码、CUE `CATALOG`/`ISRC` 并清洗搜索词中的 `(EP)`/`[96/24]`/`[FLAC]` 等噪声，默认按 `--mb-batch-size 6` 将多张专辑合并为单次 MusicBrainz Lucene `OR` 发行检索且 `--max-mb-queries 1`（跳过极易 `503` 的 9-`inc` 全字段详情，必要时可显式传入 `--max-mb-queries 2` 启用），同时跨区回退 Apple 商店并自动预下载 `<= 16 MiB` 的 Apple/CAA 候选正面封面构建对比矩阵；主机返回 `401`/`403` 时整轮短路跳过，遇到冷却窗口非阻塞 `defer` 记入摘要供后续补查。

1. **Tier 1（主双源）**：MusicBrainz（`musicbrainz.org`，`recording` Lucene 查询中含特殊字符须加引号、`dur:` 必须用毫秒）+ Apple Music / iTunes（`itunes.apple.com`）。核验发行时必须覆盖双源家族。
2. **Tier 2（领域专库）**：VGMdb（动画/游戏 OST、日文 credit、碟片布局）、Discogs（目录号、实体压制）、MikuDB（Vocaloid）。
3. **Tier 3（官方直出）**：Bandcamp、厂牌/艺人官网目录、Qobuz / OTOTOY / Mora。

本地文件名混乱或简繁/罗马字变体时可先做轻量网页预检，但必须回落到 Tier 1/2 结构化发行 ID 核对后方可采信：

- **`FULL`（HIGH 置信度）**：排除 DVD/BD 后的曲目数一致、逐轨时长吻合（约 ±2–3s）、艺人/标题/版次经双源一致确认（或单一 Tier 1 + 目录号/条码/VGMdb 交叉印证）。
- **`PARTIAL_MATCH`（安全部分整理）**：发行或部分录音已识别但存在未核验特典/曲目或维度缺口——按六个独立维度（发行身份、曲目对齐、日期、credit、标识符、封面）仅采纳有证据的维度，未确认字段保持保守并记录缺口。
- **`UNCONFIRMED`**（含离线/无外网环境）：绝不臆造外部元数据或伪造发行匹配；在本地内嵌优先与确定性规范化范围内安全计划，保留源文件与非音乐 sidecar，并显式报告 `UNCONFIRMED`。
