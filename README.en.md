<div align="center">
  <img src="./public/icons/openlabstock-192-v1.png" alt="OpenLabStock logo" width="88" />
  <h1>OpenLabStock</h1>
  <h2>Inventory that keeps up with the laboratory bench</h2>
  <p>Manage ordinary consumables and track high-value or reusable lab items in the same workspace, with checkouts, QR registration, stocktakes, and item history.</p>
  <p><a href="./README.md">简体中文</a> · <strong>English</strong></p>
  <p><strong>Note:</strong> the current application interface is Chinese-first. This page is an English project overview, not a claim of complete UI localization.</p>
  <p>
    <a href="https://github.com/okoklabs/openlabstock/actions/workflows/quality.yml"><img src="https://github.com/okoklabs/openlabstock/actions/workflows/quality.yml/badge.svg" alt="Quality workflow" /></a>
    <a href="./LICENSE"><img src="https://img.shields.io/badge/license-AGPL--3.0--only-0b7a63" alt="AGPL-3.0-only license" /></a>
    <img src="https://img.shields.io/badge/Node.js-%3E%3D22.12-339933?logo=nodedotjs&logoColor=white" alt="Node.js 22.12 or newer" />
    <img src="https://img.shields.io/badge/status-public_preview-e6a23c" alt="Public preview status" />
  </p>
</div>

## Deployment options

- **Managed hosting by OKK Lab.** OKK Lab deploys and runs OpenLabStock for research groups. Team leads can request access. Once set up, the team uses OpenLabStock at its own web address. [See OKK Lab hosting](https://okklab.com/)
- **Self-hosting.** OpenLabStock is available under the AGPL-3.0-only license. Run it on your own server and manage your own data. [Read the deployment guide](./DEPLOYMENT.md)
- **Windows stockroom PC.** Download the Windows x64 Setup EXE from [GitHub Releases](https://github.com/okoklabs/openlabstock/releases), or choose the portable ZIP; Node.js does not need to be installed separately. Launch the installed app from the Start menu, or extract the portable ZIP and double-click `Start OpenLabStock.cmd`. Members can scan or manually record stock movements on that PC without Wi-Fi. [Warehouse terminal guide](./docs/WAREHOUSE_TERMINAL.md)

![OpenLabStock cover showing quantity inventory and tracked high-value items](./docs/assets/openlabstock-readme-hero-v2.png)

## The hard part is not making another spreadsheet

<p align="center"><strong>Fragmented information, delayed updates, and missing context are where inventory accuracy starts to fail.</strong></p>

Spreadsheets can count what remains. They are much less reliable at answering who used something, which physical item was involved, why a difference appeared, or how an incorrect entry was corrected. OpenLabStock turns those routine problems into explicit workflows.

<table>
  <tr>
    <td width="50%"><h3>Scan to the record; confirm before stock changes</h3><p>Put a QR label on a material or box. WeChat or the built-in scanner opens the exact form; quantity, destination, and time are confirmed before the write.</p></td>
    <td width="50%"><h3>Count ordinary supplies; trace important items</h3><p>Keep gloves and tips simple, while high-value, reusable, or quality-sensitive items can continue down to box, position, state, and reserved member.</p></td>
  </tr>
  <tr>
    <td width="50%"><h3>A use event does not require a fake state change</h3><p>Usage and lifecycle state are separate facts, so a reusable item can accumulate usage history while remaining in the same state.</p></td>
    <td width="50%"><h3>Correct mistakes without erasing history</h3><p>Corrections are explicit reversal records. Original entries, reasons, stocktake differences, and privileged changes remain traceable.</p></td>
  </tr>
</table>

## Put the registration entry point on the material

![OpenLabStock QR workflow: label the box, scan with a phone, and confirm the record](./docs/assets/openlabstock-scan-workflow-v2.png)

QR codes bind immutable material or inventory-unit UUIDs rather than editable names. A scan locates the record but never bypasses sign-in, confirmation, or backend validation.

## Useful basics included

<table>
  <tr>
    <td width="33%"><h3>Inbound and checkout</h3><p>Source, destination, note, event time, and the responsible member become one transaction.</p></td>
    <td width="33%"><h3>Safety-stock alerts</h3><p>Set a threshold per material and see replenishment needs on the dashboard and inventory page.</p></td>
    <td width="33%"><h3>Search and personal history</h3><p>Find materials, boxes, positions, states, or members and quickly revisit your own records.</p></td>
  </tr>
  <tr>
    <td width="33%"><h3>Excel and CSV</h3><p>Guarded current-stock import plus inventory, transaction, and organization-consumption exports.</p></td>
    <td width="33%"><h3>Stocktake and review</h3><p>Freeze a ledger snapshot, enter physical counts, explain differences, and adjust only after review.</p></td>
    <td width="33%"><h3>Roles, audit, and backup</h3><p>Backend-enforced roles, privileged-action audit records, consistent SQLite backup, and controlled restore.</p></td>
  </tr>
</table>

## Keep ordinary supplies simple; trace important items only when it pays off

| Model | Best for | What is tracked |
| --- | --- | --- |
| **Quantity** | Gloves, tips, bottles, and tubes | Current quantity, safety stock, inbound and outbound transactions |
| **Stateful pool** | Washable filters, quartz cuvettes, and other items that need states but not box identity | Quantity by configurable state and shared or member-reserved scope |
| **Tracked units** | Precision probes, reference electrodes, calibration standards, sensor modules, lots, and serialized items | Unit identity, exact position, state, reserved member, and every use event |

Teams can begin with ordinary quantity inventory and enable state or unit tracking only where physical traceability is worth the effort.

Expiry dates are optional per inventory unit. Each material has its own advance-warning window, defaulting to 30 days; units without an expiry date never generate expiry alerts. Expired quantity remains traceable but is excluded from usable stock and cannot be received, used, or checked out until it is disposed of or corrected by an administrator.

### When is item-level tracking worth the effort?

Use item or lot tracking when at least one of these conditions applies:

- **High unit value:** loss, damage, or incorrect checkout costs more than the registration effort.
- **Repeated use:** current state and usage history affect the next experiment.
- **The same item must be found again:** it has a box, position, serial number, or fixed location.
- **Quality, safety, or calibration matters:** lot, validity, responsible member, or disposal reason needs traceability.

Examples include precision probes and probe cards, quartz cuvettes, reference electrodes, washable filters, calibration standards, reference samples, sensor modules, microfluidic chips, specialty columns, sample holders and fixtures, gas cylinders, and compact tool kits. When none of these conditions applies, quantity mode avoids unnecessary per-item work.

## One representative scenario: a 50-probe box can still explain position 2-3

<table>
  <tr>
    <td width="68%"><img src="./docs/assets/openlabstock-probe-tablet.png" alt="OpenLabStock probe inventory on a tablet" /><br /><sub><strong>Tablet:</strong> collapsed boxes with mixed shared, reserved, and stateful position details.</sub></td>
    <td width="32%"><img src="./docs/assets/openlabstock-probe-mobile.png" alt="OpenLabStock probe inventory on a phone" /><br /><sub><strong>Mobile:</strong> the same 50-probe workflow in a compact Material 3 surface.</sub></td>
  </tr>
</table>

- A physical box can contain new, in-use, unavailable, shared, and member-reserved probes at the same time.
- Search by material, box, complete code, position, state, or member.
- Usable stock stays prominent while unavailable entries can remain folded away.
- Usage, state change, scope change, correction, and disposal are separate auditable events.

## Desktop, tablet, and mobile are working surfaces

OpenLabStock uses a compact responsive Material 3 interface. Members can scan, register, and search from a phone; administrators can stocktake, maintain units, and resolve anomalies. Its restricted-network PWA never caches, queues, or replays inventory writes.

Product UI shown in the README comes from the running application with isolated synthetic data. The QR workflow is drawn from the same interface structure. No production database or real member record is included.

## Best fit

- Research teams replacing linked spreadsheets, forms, and chat messages.
- Laboratories with both quantity consumables and high-value, reusable, or quality-sensitive items.
- Shared facilities that need member self-service plus administrator stocktake, correction, and audit.
- Small and medium teams that want data on their own server and straightforward SQLite backups.

OpenLabStock currently targets a single laboratory or organization. It is not intended to replace a large multi-warehouse ERP, procurement and finance suite, LIMS, or electronic lab notebook.

## Quick start

To try the self-hosted preview, download `OpenLabStock-production-*.tar.gz` and its checksum manifest from [GitHub Releases](https://github.com/okoklabs/openlabstock/releases), then follow the [Docker installation guide](./deploy/docker/README.md#首次安装). Use the commands below to develop and test from source.

Requirements: Node.js `>=22.12.0` and the repository-declared pnpm version.

```bash
git clone https://github.com/okoklabs/openlabstock.git
cd openlabstock
corepack pnpm install --frozen-lockfile
corepack pnpm run verify:quick
corepack pnpm run build
corepack pnpm run start
```

Open <http://127.0.0.1:4388/>. A local non-production database includes two demonstration accounts:

- System owner: `admin` / `admin123`
- Member: `student` / `demo123`

Production mode never creates these demo credentials. A first production start requires an independent owner password through the documented environment variable.

## Deployment and verification

- [Deployment overview](./DEPLOYMENT.md)
- [Docker deployment](./deploy/docker/README.md)
- [Windows operations wizard](./deploy/windows/README.md): double-click `OpenLabStock-Operations.cmd` in the repository root.
- [Production package contract](./deploy/PRODUCTION.md)
- [AI / maintainer handoff backup](./docs/HANDOFF_BACKUP.md)
- [Release and naming convention](./docs/RELEASE_NAMING.md)
- [Deployment modes and code boundaries](./docs/DEPLOYMENT_MODES.md)
- [Public repository publishing](./docs/PUBLIC_PUBLISH.md)
- [System architecture](./docs/BUILD_ARCHITECTURE.md)
- [Inventory tracking model](./docs/INVENTORY_TRACKING.md)
- [QR workflow](./docs/QR_CODE_WORKFLOW.md)

For contributors, the repository also provides one cross-platform workflow entry point. On Windows, double-click `OpenLabStock-Developer.cmd`; if dependencies are not installed yet, it runs `corepack pnpm install --frozen-lockfile` automatically. From a terminal use:

```bash
corepack pnpm run developer                 # menu
corepack pnpm run developer -- doctor       # check Node, Git, Corepack, and dependencies
corepack pnpm run developer -- status       # versions and verification evidence
corepack pnpm run developer -- check        # risk-based verification
corepack pnpm run developer -- release      # bump, verify, and build a production package
corepack pnpm run developer -- public-check # public-boundary scan
corepack pnpm run developer -- handoff      # maintainer / AI handoff archive
```

Choose one path for the task at hand; do not run every command for every change:

| Goal | Shortest path |
| --- | --- |
| Daily code change | `corepack pnpm run developer -- check` |
| Verified production package | `corepack pnpm run developer -- release` |
| Review public contents | `corepack pnpm run developer -- public-check` or `public-prepare` |
| Push a public sync branch | `corepack pnpm run developer -- public-publish --message "summary" --push --yes --ack-history-review` |
| Tag the merged public release | `corepack pnpm run developer -- release-tag` |
| Handoff or maintenance snapshot | `corepack pnpm run developer -- maintenance` |

`public-check` and `public-prepare` are read-only. A public sync branch is created and pushed only when `public-publish` receives all explicit confirmation flags.

`release` only creates a verified artifact. It does not upload, deploy, or push GitHub automatically. Public synchronization remains an explicit `public-publish` action. After that pull request is merged, `release-tag` verifies the public `main` version, every public source file, the local archive checksum, and the source fingerprint before it can push the one matching tag. Production updates use the operations wizard or `deploy/openlabstock.sh`.

Production archives and manifests are written as a pair to the sibling `openlabstock-releases/` directory by default, keeping generated release files outside the source repository.

The shortest safe release path has four explicit stages: run `release`, run `public-publish` and merge the GitHub pull request, run `release-tag` to tag that exact public `main` commit, then update production from the fixed release. The boundaries are intentional: repetitive checks are automated, while public review, tag creation, and production switching remain explicit approvals.

When a production package already exists locally, pressing Enter at the wizard's package prompt reuses the newest matching archive and manifest. Type `BUILD` only when a new revision is actually needed.

```bash
corepack pnpm run verify:quick   # Public boundary, Astro types, and regression tests
corepack pnpm run verify         # Full build, tests, audit, and release verification
corepack pnpm run verify:auto    # Risk-based checks with reusable verification evidence
corepack pnpm run verify:status  # Show worktree, HEAD, public-main, and local-tag versions
corepack pnpm run check:docs     # Markdown local-link validation
corepack pnpm run maintenance:all # One command for separate code-handoff and SQLite backups
```

On Windows, double-click `public-publish.cmd` to run the same audited public-sync workflow with a second confirmation. It never pushes the private `origin` remote or force-pushes.

## Project status and license

OpenLabStock is in public preview. Linux Docker checks for `20261209-r5` covered startup with an empty database, persistent volumes, backup, restore, upgrade, and image rollback. PWA installation, camera scanning, and on-screen keyboards still need testing on real mobile devices. Review the [roadmap](./ROADMAP.md) and [current tasks](./TODO.md) before production planning.

Source code is licensed under [GNU AGPL v3.0 only](./LICENSE), SPDX `AGPL-3.0-only`. Third-party components retain their own licenses; see [NOTICE](./NOTICE) and [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md). A separate commercial license is planned but is **not currently available**. The [Individual CLA v1.0](./CLA.md) became active on 2026-09-03 for copyrightable external contributions; it does not itself sell a commercial license or cover contributions owned by an employer, school, or other organization.

- [Contributing](./CONTRIBUTING.md)
- [Security policy](./SECURITY.md)
- [Code of Conduct](./CODE_OF_CONDUCT.md)
- [Governance](./GOVERNANCE.md)
- [Support boundaries](./SUPPORT.md)
- [Trademark policy](./TRADEMARKS.md)
