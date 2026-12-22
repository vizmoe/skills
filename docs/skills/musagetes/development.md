# Musagetes Maintenance

- Run focused tests: `.venv/bin/python -B -m unittest discover -s tests/skills/musagetes -v`.
- Single source of truth for machine rules (tag whitelist, aliases, Apple controlled genres, status vocabulary, transaction phases, staging/sidecar policies, request throttle policy, MusicBrainz Lucene fields, dual-source families, report categories): [policies.json](../../../skills/musagetes/scripts/policies.json).
- Helper schemas are self-described via `library_guard.py schema`, `album_pipeline.py schema`, and `--schema` on each standalone script.
- Reference standards:
  - [Roon File Tag Best Practice](https://help.roonlabs.com/portal/en/kb/articles/file-tag-best-practice)
  - [MusicBrainz Picard Tag Mapping](https://picard-docs.musicbrainz.org/en/appendices/tag_mapping.html)
  - [Apple Music Genre Codes](https://itunespartner.apple.com/assets/downloads/Music_MusicVideo_Ringtone_Genre_Codes.xlsx)
