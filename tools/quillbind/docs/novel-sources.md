# Novel Source Provenance & Clean-Room Notes

- **`lightnovel.fun` language tag**: Source books frequently omit regional script distinction; normalize bare `zh` only when actual text script is verified (`zh-Hans` vs `zh-Hant`).
- **`bili_novel_packer` (MIT)**: Volume/chapter shuffle PRNG (`novel-bili-order.ts`) derives its LCG constants from MIT-licensed `bili_novel_packer`; notice retained in `third-party/bili-novel-packer.txt`.
- **Clean-room boundary**: Do not copy GPL-licensed code from `lightnovel-crawler` or other GPL scrapers; re-implement HTTP parsing solely from live HTML/API structure and protocol specs registered in `standards/registry.json`.
