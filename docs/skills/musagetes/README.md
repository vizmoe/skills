# Musagetes

Local music library organization and read-only audit skill.

## Install & Invoke

```sh
npx skills add vizmoe/skills --skill musagetes
```

Install Python helper dependencies from [requirements.txt](../../../skills/musagetes/requirements.txt). Invoke `$musagetes` with an explicit authorized absolute library directory (resolve symlinks to the real target path first):

- Audit only: `$musagetes 审计 /path/to/music`
- Full organization: `$musagetes 整理 /path/to/music`

See [SKILL.md](../../../skills/musagetes/SKILL.md) for boundaries and [development.md](development.md) for maintenance.
