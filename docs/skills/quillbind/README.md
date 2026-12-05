# Quillbind

以书库受控词表管理标签，将元数据直接写入 EPUB 或 CBZ 的 `ComicInfo.xml`。轻小说和漫画使用 BookWalker 专用流程（含候选检索与版本锁），中日英普通图书采用“出版社官方版本页 + 公共书目目录 + 已核实版本级书目/书店页”三级来源体系；同时支持文字版/扫描版/混合版 PDF 转流式横排单列 EPUB 3.3（含自适应页面切片、纯净按页 Markdown 分片精校、前置 `validate-shard`/`check-chapter` 校验、确定性页级账本 `pdf ledger`、跨章尾注 `[^en:...]`、独立核验记录、跨页浮动元素延后缝合、原生 MathML 公式、复杂语义表格、确定性非重绘裁图/修复 `pdf crop-figures`/`enhance-image`、哈希绑定 QA 复用及验收后缓存清理 `pdf clean-work`）以及扫描版 PDF 增量更新 OCR 文字层/书签修复（基于已核验校对正文与读回校验）、**无外部 API Key 的双语 EPUB 翻译**（覆盖完整 DOM 分区、内联原子标记、签名分类账本、`worker` subagent 分片翻译、独立 `verifier` 核验与合规双语样式，见[双语 EPUB 翻译指南](../../../skills/quillbind/references/bilingual-translation.md)）、Markdown/网站小说构建 EPUB、已有 EPUB 检查修复与原位角标链接补齐（`epub link-notes`）、EPUB/MOBI/AZW3 合订本拆分为独立单卷、MOBI/AZW3 转 EPUB、中文繁简转换、扫图打包为无损 JXL CBZ，并支持通过与特定代理无关的 `coordinator` / `worker` / `verifier` subagent 体系并行加速具清晰隔离边界的任务（见[并行 subagent 工作流](../../../skills/quillbind/references/parallel-workflow.md)与 [PDF 转换指南](../../../skills/quillbind/references/pdf.md)）。代理执行入口是 [SKILL.md](../../../skills/quillbind/SKILL.md)。

## 安装与运行条件

```sh
npx skills add vizmoe/skills --skill quillbind
```

标签审计、命名计划、规则表解析与交付核验工具（`scripts/tags.ts`、`scripts/naming.ts`、`scripts/skill-rules.ts`、`scripts/delivery-audit.ts`）全面采用原生 TypeScript 编写，只依赖 Node.js 即可直接从安装目录运行，并直接从技能参考文档表格解析规范而非重复硬编码常量。文件级元数据写回与出版、修复、漫画打包命令依赖本仓库的独立 [Quillbind 运行时](../../../tools/quillbind/README.md)。按[环境配置](../../../skills/quillbind/references/environment.md)准备工具链，并将 `QUILLBIND_ROOT` 指向本地 `tools/quillbind` 的绝对路径。更新时使运行时与技能保持同一 Git 修订，并保留仓库中的 `skills/quillbind` 共享词表、规则解析器及加载器。技能安装本身不会安装出版工具。

## 调用

在支持技能调用的代理中指定任务和文件范围，例如在 Codex 中输入：

```text
$quillbind 整理 /absolute/path/to/inbox 里的书籍，并尝试修复未通过 EPUBCheck 的文件（完整执行套装/合订本拆卷、格式转换、阅读修复、书目/ISBN/评分/标签/系列/封面/命名整理与校验后原档清理）。
$quillbind 按 /absolute/library 的当前受控词表审计所选 EPUB/CBZ 的标签，生成文件修改计划。
$quillbind 统一所选系列书籍的正传、外传、短篇集和番外命名（格式为「系列名 (卷号) 书名」，适用于各类书籍），采用目标版本官方编号；确无官方编号时才按首次出版顺序使用本地 .5 排序。
$quillbind 从出版社官方资料补充 /absolute/path/to/book.epub 的元数据，尽可能补全 ISBN，保留有效值，直接写入 EPUB。
$quillbind 这本书是没有正式书号的自制录入本，按书名、作者和卷次匹配作品资料后补充元数据，不要把版本来源或跳过 ISBN 的理由写进简介。
$quillbind 按书库标签维护所选 CBZ 的 ComicInfo.xml 和 EPUB 内嵌元数据，保留图片、页序、正文和非目标字段，不修改 Calibre 数据库。
$quillbind 检查 /absolute/path/to/book.epub，报告问题并保留源文件。
$quillbind 将 /absolute/path/to/book.azw3 转换为 /absolute/path/to/book.epub，验证 EPUBCheck 与阅读检查并保留原文件。
$quillbind 将 /absolute/path/to/english-book.epub 翻译为中英双语版 /absolute/path/to/book-bilingual.epub（不使用外部 API Key，通过 subagent 分片翻译并由独立 verifier 核验后生成校验）。
$quillbind 将 /absolute/path/to/anthology.epub（或 .mobi/.azw3 合订本）按实际目录与正文边界拆成独立单卷 EPUB，核对单卷元数据、章节覆盖、资源和脚注，保留原套书。
$quillbind 验证 /absolute/path/to/book.epub 的脚本弹窗注释，检查打开、关闭和返回，保留原件。
$quillbind 将 /absolute/path/to/manuscript 中的 Markdown 制作为 EPUB。
$quillbind 参考中日 BookWalker 补充这本轻小说或漫画 EPUB 的元数据，日期采用日版来源字段，无需交叉复验。
$quillbind 将 /absolute/path/to/volume-01 的漫画扫图制作为 CBZ，使用 JXL 无损压缩和 ComicInfo。
```

示例路径需替换为实际路径。支持的操作、输入条件和交付检查从技能入口按任务分支查阅；发布 EPUB 前必须完成其规定的全部检查。

当用户发出**综合整理请求**（如「整理」「整理书籍」「整理 inbox」，或「整理 inbox 里的书籍并修复未通过 EPUBCheck 的文件」）时，按[综合整理工作流](../../../skills/quillbind/references/organization.md)依次执行全部适用动作：1) 预跑边车快照、锁定受控词表并按格式盘点；2) **筛查所有 `.epub`/`.mobi`/`.azw3` 的实际目录、版权页与正文边界，对确认包含多册独立作品的套装/合订本/全集先行执行 `epub split-plan` + `epub split` 拆卷**（单卷短篇集或分部单行本记为 `single-volume` 不拆，因脚本/DRM/边界不明受阻的套装显式报告 `blocked-unsplittable` 而不静默跳过）；3) 转换剩余 `.mobi`/`.azw3`/`.pdf` 或漫画扫图目录为规范格式；4) 检查并执行阅读修复（EPUBCheck、分页图片排版、`epub link-notes` 裸角标补链与合规脚本保留）；5) 按书类补全书目、ISBN、作者名规范与 `zh-cn` 元数据；6) 清理评分字段；7) 对齐受控标签；8) 规范故事系列与阿拉伯数字卷次（`series-normalize` 仅改系列字段，不替代前置拆卷）；9) 核查并按需采用官方单卷封面（拆卷产出的单册不得沿用套书封面）；10) 统一整系列与单行本命名；11) 完成验证器检查、独立读回与 `scripts/delivery-audit.ts audit`。局部单一请求（如「只改标签」「仅补 ISBN」「只读检查」）仍严格限定在所选范围；整书繁简转换（`--to`）、双语翻译、EPUB 3.3 出版升级、Chromium `--execute-scripts` 弹窗执行、Markdown/网站制书、PDF 原位 OCR 修复以及保留被替代原档均属显式 opt-in 操作，默认不随「整理」触发。

执行与校验阶段始终先写入新路径或暂存副本以保护原档；对于元数据维护/原位替换、修复、格式转换（MOBI/AZW3/PDF/繁简转换）、合订本拆卷、双语翻译及漫画打包等产出替代品的工作流，**在全部校验、独立读回和 `scripts/delivery-audit.ts audit` 全部通过（`status: "completed"`）后默认删除被替代的原档或原位备份**（报告保留删前 `source.sha256` 审计链）；Markdown 书稿、只读检查（`inspect`/`audit`/`check-notes`）、Calibre 边车文件（`metadata.db`/`metadata.opf`/`cover.jpg`）、失败/部分完成/阻断任务以及用户明确要求保留的原档始终保留不动（见[原档清理策略](../../../skills/quillbind/references/quality.md#original-cleanup-policy)）。

[整系列书籍命名](../../../skills/quillbind/references/naming.md)适用于所有类型的系列书籍（不限于轻小说，单行本保留版本书名），采用「系列名 (卷号) 书名」格式（统一主系列名、两位起的阿拉伯编号及可选原文分册名），优先级为官方统一编号、官方独立子系列编号、本地 `.5` 插入编号。同一位置的多册无编号外传统一用 `.5-01`、`.5-02`；本地编号仅用于文件名和排序。命名工具生成带证据的方案，实际文件操作仍须核对源文件哈希、冲突及元数据验证。所有类型书籍的系列卷次元数据都使用阿拉伯数字，书名原文中的罗马数字等字符保持原样。

标签以书库当前受控词表为准，书库只提供分类依据。审计与出版运行时共用[词表来源及迁移规则](../../../skills/quillbind/references/tags.md)。有当前书库文件时，审计指定 `--vocabulary`，出版命令设置 `QUILLBIND_VOCABULARY`；未知标签保留待核对。审计可使用本次任务分配的整数 ID，并保留 ID 与文件路径、哈希的映射，无需 Calibre 书目 ID。

[普通书与专用来源规则](../../../skills/quillbind/references/bibliography.md)区分轻小说/漫画的 BookWalker 流程（支持 `metadata bookwalker-search` 生成可离线复验的台版/日版候选锁，再用 `metadata bookwalker` 锁定对应单卷）与中日英普通书的三级来源流程：第一级优先采用出版社或丛书官方版本页（用 [`metadata edition`](../../../skills/quillbind/references/bibliography.md#extract-an-ordinary-books-edition-page) 抽取书名、人员角色、ISBN、日期、简介与官方 `coverUrl`，页面拒绝抓取或由脚本渲染时保存页面后用 `--page` 解析）；第二级通过 [`metadata catalog`](../../../skills/quillbind/references/bibliography.md#query-public-book-catalogs) 按语言与 ISBN 前缀查询公共书目目录（日版 `openbd`、`ndl`、`cinii`，美/英及含 MARC-880 中日文原字形的 `loc` SRU、`openlibrary`，以及配置 `GOOGLE_BOOKS_API_KEY` 时的 `google-books`）；第三级在官方页缺失或字段不全时，核实书名、署名人员、出版社与书号后用 `metadata edition`（`--online` 或 `--page`）抽取特定版本的书目/书店详情页（如大陆图书的豆瓣读书单版本条目页、港台图书的博客来/诚品版本页等），严禁采信搜索摘要、多版本百科词条、下载站或社区评分/评论/标签。锁文件中提取的 `coverUrl` 或已核实封面链接可通过 [`metadata cover-fetch`](../../../skills/quillbind/references/covers.md) 下载校验原始 JPEG/PNG 并生成封面锁，再交由 `cover-audit` / `cover-adopt` 应用。常规补资料主动检索并尽可能补全 ISBN，保留有效值，有可靠替代时修正错号；检索失败或候选冲突不能成为清空已有 ISBN 的理由。确无可靠候选或格式无法表达时，保留现状并说明已查来源及限制。仅改标签等限定字段的任务不扩大为 ISBN 修订。发行日直接采用选定来源的日期和精度，不要求交叉复验；已有文件补 ISBN 不使用新书出版项目的 eISBN 审批门槛；来源同时有纸书和电子书 ISBN 时写纸书 ISBN。没有对应台湾版的中文轻小说或漫画使用[日本 BOOK☆WALKER 资料](../../../skills/quillbind/references/bibliography.md#no-taiwan-volume)，中文版出版社与 ISBN 仅从书内版权页、`metadata catalog` 或已核实中文版本页补齐。

录入本、个人汇编、同人志和扫图转制本按书名、署名人员和卷次[识别作品](../../../skills/quillbind/references/bibliography.md#self-made-and-non-retail-editions)，再按作品类型补全字段。作者名按[作者名规范](../../../skills/quillbind/references/bibliography.md#author-name-conventions)统一：中文圈作者（含港澳台）默认使用简体中文（`zh-cn`，除非另有既定外语笔名），日本作者使用日语原名（`ja`），其他国家作者使用英语规范名（`en`）。中文作品（含所有译作）的书名与简介按[中文元数据 `zh-cn` 规范](../../../skills/quillbind/references/bibliography.md#chinese-metadata-normalization)统一使用 `zh-cn`，繁体来源通过 [繁化姬（zhconvert.org）](https://zhconvert.org/) 的 `metadata zhconvert --to china` 生成可离线复验的转换锁（不改动正文，除非单独执行整书转换）。简介只写作品内容，[规则](../../../skills/quillbind/references/bibliography.md#describe-the-work-not-the-file)包括中文轻小说和漫画采用日文来源时直译为 `zh-cn`；版本来源、转换锁与字段缺口写进运行报告。

[内嵌元数据维护](../../../skills/quillbind/references/embedded-metadata.md)直接修改 EPUB 实际 OPF 或 CBZ 根目录的 `ComicInfo.xml`。ComicInfo 2.0 用 `Genre` 承载受控标签，EPUB 用 `dc:subject`：可用 [`metadata tags-audit` / `tags-apply`](../../../skills/quillbind/references/tags.md) 直接对单个 EPUB/CBZ 执行词表哈希绑定、`refines`/外部引用保护、XSD 顺序写回与验证器独立读回；EPUB 与 CBZ 的书名、人员、出版社/书系、日期、简介、语言和（EPUB）ISBN 统一用 [`metadata bibliography-audit` / `bibliography-clean`](../../../skills/quillbind/references/embedded-metadata.md#epub-clean-bibliography-with-a-reviewed-plan) 按逐条审核的计划清洗或写入来源值（CBZ 自动遵循 ComicInfo 2.0 无 ISBN 与不把译者压入 `Writer` 的边界）；评分清理用 `metadata ratings-audit` / `ratings-clean`，系列规范化用 `metadata series-audit` / `series-normalize`。整系列命名方案落盘前可用 `scripts/delivery-audit.ts verify-naming` 校验真实磁盘文件哈希与目标文件名冲突；维护前后用 `scripts/delivery-audit.ts snapshot` 与 `audit` 核验 Calibre `metadata.db`（仅 `stat` 不打开数据库）、旁置 `metadata.opf` 和 `cover.jpg` 未被改动，以及备份链、ISBN 处置、`attemptedSources`、自制本识别依据与简介纯净度。漫画元数据修订不经过扫图重编码，标签专用编辑也不借用会更新日期的 enrichment。

漫画打包还需要 libjxl 的 `cjxl` 与 `djxl`，输出需要支持 JPEG XL 的 CBZ 阅读器。输入范围、页序和校验说明见[漫画流程](../../../skills/quillbind/references/manga.md)，版本匹配与日版纸书优先日期规则见 [BookWalker 流程](../../../skills/quillbind/references/bookwalker.md)。

书籍含有动态脚本时，按[保留脚本的整理边界](../../../skills/quillbind/references/embedded-metadata.md#scripted-epubs-preserve-content-during-organization)继续检查、资料补全、命名和仅改 OPF 的元数据维护；评分清理与系列规范化支持该路径。整理过程保留正文、样式和脚本资源，不执行脚本，仍须完成实际格式校验。正文改写、换封面、拆卷和出版等操作按各自的支持范围判断；某一步受阻时继续处理独立字段和其他书籍。

单独请求的脚本弹窗检查与角标修复见[注释验证与链接](../../../skills/quillbind/references/notes.md)：`epub check-notes` 默认只做静态结构盘点，自动识别标准 `epub:type="noteref"` / `role="doc-noteref"`、外层包裹式 `noteref`、多看 `duokan-footnote` / `duokan-footnote-item` 约定以及缺失超链接的裸角标（`UNLINKED_NOTE_CALLOUT`）；对缺失跳转的已有 EPUB 可直接通过 `epub link-notes` 原位补齐双向 EPUB 3.3 注释链接（无需重识别 PDF，按字节保留非目标 ZIP 条目并完成 EPUBCheck、`check-notes` 与 Chromium 阅读校验）。请求交互验证时，在受限 Chromium 环境中按指定的点击、键盘、悬停或触摸用例验证自包含 DOM 脚本；依赖阅读器宿主原生拦截（如多看、KOReader、Readest、Apple Books 无脚本弹窗）或私有 JS Bridge 的书籍保持静态检查与字节保留。结构问题与交互结果分别报告，不能据此宣称 Apple Books/Kindle 原生弹窗兼容。

EPUB 静态检查、修复审计与浏览器分页 QA 同步覆盖[分页图片排版检查](../../../skills/quillbind/references/inspection.md#paginated-image-layout-checks)：静态识别图片容器的 `display: flex`/`grid`、视口高度单位（`vh`/`svh`/`dvh`/`lvh`）、非零 CSS 图片旋转及跨轴 `vh`/`vw` 缩放技巧，以及结合 `navigator.userAgent`/`platform` 嗅探修改图片排版的脚本；浏览器 `qa` 与抽样 `readingQa` 在多列分页下检测图文重叠（`QA_IMAGE_OVERLAP` / `IMAGE_OVERLAP`）和图片裁切越界（`QA_IMAGE_CLIP` / `IMAGE_CLIP`）。

## 开发

修改该技能、安装辅助脚本或运行时时，阅读[维护指南](development.md)，其中链接行为用例、领域规则来源和专项测试。运行时另有[维护约定](../../../tools/quillbind/AGENTS.md)及[开发指南](../../../tools/quillbind/docs/development.md)。公共目录与安装检查见 [CONTRIBUTING.md](../../../CONTRIBUTING.md#本地验证)，运行时的回归与出版检查保留在其工作区中。
