# Quillbind Runtime

Reflowable EPUB 3.4 authoring, repair, anthology splitting, ZhConvert Traditional→Mainland Simplified conversion (with custom glossary), vertical→horizontal layout conversion, bilingual translation, PDF conversion, and CBZ manga packaging.

## Quickstart

```sh
pnpm install --frozen-lockfile
pnpm tools:install
pnpm quillbind doctor --json
pnpm quillbind --help
```

本程式使用了[繁化姬](https://zhconvert.org/)的 API 服務；繁化姬商用必須付費。

See [AGENTS.md](AGENTS.md), [docs/decisions.md](docs/decisions.md), [docs/development.md](docs/development.md), [docs/security.md](docs/security.md), and [docs/novel-sources.md](docs/novel-sources.md).
