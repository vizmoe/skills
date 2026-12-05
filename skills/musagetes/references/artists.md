# 艺人规则

## 署名与多值

标签保存有序、独立的艺人实体。固定组合如 `Simon & Garfunkel`、`AC/DC`、`fripSide`、`ClariS` 作为单一实体保留完整名称；实体边界由可靠身份依据决定。`ARTIST` 表示该轨主发行署名，`ALBUMARTIST` 表示专辑级主艺人，客席仅在有专辑级主署名依据时进入后者。`TITLE` 保留可信原文。

路径显示由[规范路径规划](execution.md#规范路径规划与预检审计与发布共用)生成，显示文本绝不回写标签。

## 日本艺人姓名空格规范化（强制）

已确认是日本艺人的日文个人姓名时，移除姓名片段之间仅用于分隔的 Unicode 空格（半角、全角、不换行空格），如 `麻枝 准`、`麻枝　准` → `麻枝准`；文字、顺序和非空格标点保持原样。

此规范化同时适用于原内嵌标签和所有外部来源，覆盖艺人及白名单人员署名中的同一姓名，是[内嵌值优先](metadata.md#当前内嵌元数据优先)的明确例外（`check-tags` 会机械拦截 `CJK_NAME_INTERNAL_SPACE`）。罗马字姓名、西方姓名、官方含空格的团体名以及专辑/曲名保持原样；角色/CV 只规范化已确认的真人日文姓名并同步更新成对 credit。身份或空格语义不明时保留原值并标记 `REVIEW_REQUIRED`。

## MusicBrainz 艺人连接符处理（强制）

采用 MusicBrainz `artist-credit` 结构时，结合 `artist.id` 识别独立实体，以每项 `name` 保存有序多值；`joinphrase` 仅表示项间关系，按角色语义决定独立艺人或 credit（禁止将拼接展示串直接作为单值标签或路径文本）：

```text
来源：麻枝 准 × 熊木杏里（两个实体）
标签：ALBUMARTIST=麻枝准；ALBUMARTIST=熊木杏里
路径显示：麻枝准 & 熊木杏里
```

已有单值展示串经证据确认包含多个独立艺人时，同样拆分为有序多值；可靠的单一固定组合完整保留。

## 角色歌曲、Vocaloid 与 Featuring

三类表演 credit 均须满足 `check-tags` 的成对规则（`PERFORMER` 格式 `Name (role)`，`PERSONNEL` 格式 `Name - Role`）：

- **角色歌曲 / CV**：规范化真人姓名后保留完整 `Character (CV: Actor)` 为单个 `ARTIST`，并配对 `PERFORMER=Actor (vocals)` + `PERSONNEL=Actor - Vocals`（例：`ARTIST=月見ヤチヨ (CV: 早見沙織)`、`PERFORMER=早見沙織 (vocals)`、`PERSONNEL=早見沙織 - Vocals`）。
- **Vocaloid / 歌声合成器**：`ARTIST` 保存主艺人/Producer/虚拟歌手；具体参与声库有证据时配对 `PERFORMER=初音ミク (voice synthesizer)` + `PERSONNEL=初音ミク - Voice Synthesizer`（仅 Genre 不足以证明具体声库）。
- **Featuring / 客席**：`feat.` / `featuring` / `ft.` 表示客席时，`ARTIST` 仅留主艺人（`check-tags` 拦截 `FEATURING_IN_ARTIST`），每名客席配对 `PERFORMER=Guest (featured artist)` + `PERSONNEL=Guest - Featured Artist`。固定艺名或语义不明时标记 `REVIEW_REQUIRED`。

## Various Artists

采用或保留单值 `ALBUMARTIST=Various Artists`，**必须**同时获得 Apple Music（对应专辑页/官方目录，而非仅 iTunes 搜索）与 MusicBrainz 的双源明确一致支持，记录双方 URL/发行 ID 与地区。任一侧缺失、不可用或署名不同（含单作曲家 OST 带客席歌手的情况），应使用有专辑级依据的实际艺人名单，无法确定时标记 `REVIEW_REQUIRED`。艺人人数多或曲目艺人各异均不能代替双源证据。
