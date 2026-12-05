# Quillbind

End-to-end ebook inbox organization, anthology splitting, EPUB 3.4 repair/upgrade, ZhConvert Traditional→Mainland Simplified conversion with custom glossary, vertical→horizontal layout conversion, manga CBZ packaging, PDF conversion, and EPUB authoring.

## Install & Setup

```sh
npx skills add vizmoe/skills --skill quillbind
```

Standalone helpers (`tags.ts`, `naming.ts`, `delivery-audit.ts`) require only Node.js. File-writing, EPUBCheck 5.4.0, Chromium QA, PDF, and manga commands use the [Quillbind runtime](../../../tools/quillbind/README.md): set `QUILLBIND_ROOT` to your local `tools/quillbind` checkout (kept at the same Git revision as the skill).

## Example Prompts

- `$quillbind 整理 /path/to/inbox`
- `$quillbind 拆分合订本 /path/to/boxset.epub`
- `$quillbind 繁转简并转横排 /path/to/book.epub --glossary glossary.txt`

See [SKILL.md](../../../skills/quillbind/SKILL.md) and [development.md](development.md).
