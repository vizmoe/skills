# vizmoe/skills

Installable Agent Skills catalog published via `npx skills add vizmoe/skills`.

| Skill | Scope | Guide |
| --- | --- | --- |
| [Musagetes](skills/musagetes/SKILL.md) | Music library audit, metadata/cover/path verification, CUE & archive safety | [Guide](docs/skills/musagetes/README.md) |
| [Quillbind](skills/quillbind/SKILL.md) | Ebook inbox organization, anthology splitting, EPUB 3.4 repair/conversion, Traditional→Simplified ZhConvert, vertical→horizontal layout, manga CBZ, PDF & authoring | [Guide](docs/skills/quillbind/README.md) |

## Install

```sh
npx skills add vizmoe/skills --skill musagetes
npx skills add vizmoe/skills --skill quillbind
```

## Layout

- `skills/<name>/`: installable skill directories (each bundles root [LICENSE](LICENSE) for standalone installation).
- `docs/skills/<name>/`: human usage and development guides.
- `tools/<name>/`: optional standalone runtime workspaces (not copied on skill install).
- `tests/`: catalog and skill verification suites. See [CONTRIBUTING.md](CONTRIBUTING.md#本地验证).
