# 发布 npm 包

Git 标签格式为 `<适配器名>-acp-v<version>`，其中 `<version>` 与目标包的 `package.json` 完全一致。不要在 Git 标签中额外添加 npm 渠道名。

| npm 包 | 版本文件 | 正式版 → `latest` | 预发布版 → `next` |
| --- | --- | --- | --- |
| `@tctony/agy-acp` | `packages/agy/package.json` | `agy-acp-v1.2.3` | `agy-acp-v1.2.3-rc.1` |
| `@tctony/codex-acp` | `packages/codex/package.json` | `codex-acp-v1.2.3` | `codex-acp-v1.2.3-rc.1` |

1. 在 `main` 上更新目标包的 `version` 并提交。发布 patch 时将补丁号加一。
2. 按上表执行 `git tag <tag> main` 和 `git push origin <tag>`。两个包同时发布时，各推一个标签。

[GitHub Actions](.github/workflows/publish.yml) 收到标签后自动测试并发布。无预发布后缀的版本发布到 `latest`，带 `-rc.1`、`-beta.1` 等预发布后缀的版本发布到 `next`。
