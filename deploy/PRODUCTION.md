# Production Runtime Contract

Release id、生产包、manifest 和镜像标签必须遵循 [`docs/RELEASE_NAMING.md`](../docs/RELEASE_NAMING.md)。

OpenLabStock production artifacts contain application code only. Runtime data, environment files, credentials, logs and backups must remain outside the release directory.

## Required files

A production archive must include at least:

- `dist/`
- `server.mjs`, `storage.mjs`, `password.mjs`
- `scripts/backup.mjs`, `scripts/instance-agent.mjs`, `scripts/instance-registry.mjs`, `scripts/reset-owner-password.mjs`
- `deploy/openlabstock.sh`, `deploy/openlabstock.service`, `deploy/systemd/install-openlabstock.sh`, `deploy/systemd/update-openlabstock.sh`, `deploy/systemd/openlabstock-backup.service`, `deploy/systemd/openlabstock-backup.timer`
- `deploy/`
- `package.json`
- `LICENSE`, `NOTICE`, `THIRD_PARTY_NOTICES.md`
- `README.md`, `DEPLOYMENT.md`, `AGENTS.md`

It must not include `.env`, SQLite databases, backups, logs, verification receipts, Git metadata or local absolute paths.

## Runtime separation

The generic systemd example uses:

```text
/opt/openlabstock                  application
/var/lib/openlabstock              database and backups
/etc/openlabstock/openlabstock.env environment
```

Never extract an application archive into `/var/lib/openlabstock`. Updating `/opt/openlabstock` must not move, delete or overwrite the data directory.

## Release verification

For a normal maintainer release, use the single release-preparation command; it increments the version, runs the complete verification, creates the archive, and performs the isolated production smoke test:

```bash
corepack pnpm run release:prepare -- --next
```

The lower-level `corepack pnpm run release` command is reserved for CI or an already verified version. Do not use it as the normal developer workflow.

By default the archive and manifest are written together to `../openlabstock-releases/`, outside the source repository. Use explicit `--output` and `--manifest` paths only for controlled CI or reproducibility workflows; both basenames must still match the canonical release id.

The manifest records both the archive `sha256` and the public-source `source-sha256`. Synchronize that same version to the public repository and merge the pull request before creating a tag. Preview and publish the tag with:

```bash
corepack pnpm run release:tag
corepack pnpm run release:tag -- --push --yes
```

The tag command refuses a private `HEAD`, a non-`main` target, source-tree drift, a missing or changed local archive, or a conflicting existing tag. GitHub Actions independently checks that the tagged commit belongs to public `main` before publishing release assets.

Then unpack the archive into an isolated temporary directory, start it with an empty temporary database, check `/api/health`, and run a synthetic pre-expiry database through the startup migration path. This smoke test validates both a clean install and preservation of an existing record during upgrade; it does not repeat the full test suite unless runtime code or the lockfile changed after verification.

## Post-deployment checks

After switching the application directory, wait two seconds and verify:

```bash
curl --fail --show-error http://127.0.0.1:4388/api/health
curl --fail --show-error https://inventory.example.org/api/health
node -p "JSON.parse(require('fs').readFileSync('/opt/openlabstock/package.json','utf8')).version"
```

The authenticated sidebar, local health response, public health response and installed `package.json` must report the same version. Replace `inventory.example.org` with the operator's actual domain.

## Control-plane health details

The normal `/api/health` response is intentionally small and unauthenticated so a reverse proxy or process supervisor can use it as a liveness check. For a private instance-management control plane, optionally set `HEALTH_DETAIL_TOKEN` in the environment file and query:

```bash
curl --fail --show-error \\
  -H "X-OpenLabStock-Health-Token: $HEALTH_DETAIL_TOKEN" \\
  'http://127.0.0.1:4388/api/health?detail=1'
```

Set a stable, non-secret `INSTANCE_ID` such as `example-lab-prod` for each deployment. The detailed response uses `format: 1` as its machine-readable contract version and reports that ID, observation time, process uptime, application and schema versions, SQLite quick-integrity result, foreign-key status, database file size, and the latest validated backup-manifest summary. Backup status is reported separately and does not turn an otherwise healthy application into `503`; the control plane should alert on `missing`, `invalid_manifest`, `missing_file`, `size_mismatch`, or `unreadable`.

The response does not expose the data or backup directory, customer data, members, credentials or backup contents. Leave `HEALTH_DETAIL_TOKEN` empty when no private control plane needs this diagnostic; in that case `detail=1` returns `401`.

For repeatable local operations, the release also includes a restricted instance adapter:

```bash
corepack pnpm run instance-agent -- status
corepack pnpm run instance-agent -- doctor
corepack pnpm run instance-agent -- backup
corepack pnpm run instance-agent -- plan update --version <version> --sha256 <package SHA-256>
corepack pnpm run instance-agent -- plan rollback --target-version <version> --reason "health check failed"
```

`doctor`、`status` 和 `backup` 返回结构化回执。`doctor` 只读检查程序、数据、健康和最近备份；`plan` 命令只写入审批门控的任务记录。部署适配器必须执行已经审核的更新或回滚，且不会接受任意 shell 输入，也不替代服务专用更新脚本。

## Failure handling

- Preserve the pre-update database backup and previous application directory.
- If startup or health checks fail, stop the failed process and restore only the previous application directory.
- Do not delete SQLite volumes or run `docker compose down -v` during rollback.
- Record the failed version and relevant redacted logs outside the public repository.
