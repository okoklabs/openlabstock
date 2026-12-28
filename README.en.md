<div align="center">
  <img src="./public/icons/openlabstock-192-v2.png" alt="" width="68" />
  <h1>OpenLabStock</h1>
  <p><strong>Open-source inventory software for labs</strong></p>
  <p>Receive supplies, record checkouts, print QR labels and see what needs restocking.</p>
  <p><a href="https://github.com/okoklabs/openlabstock/releases/download/20261228-r10/OpenLabStock-Portable-windows-x64-20261228-r10.exe"><img src="./docs/assets/openlabstock-download-en.svg" width="272" alt="Download the Windows x64 portable EXE" /></a></p>
  <p><a href="#quick-start"><strong>Three-minute guide</strong></a> · <a href="https://github.com/okoklabs/openlabstock/releases/download/20261228-r10/OpenLabStock-Setup-windows-x64-20261228-r10.exe">Windows installer</a> · <a href="https://github.com/okoklabs/openlabstock/releases">All releases</a> · <a href="./README.md">简体中文</a></p>
</div>

**Start with the [portable Windows EXE](https://github.com/okoklabs/openlabstock/releases/download/20261228-r10/OpenLabStock-Portable-windows-x64-20261228-r10.exe).** Double-click it to open the app in your browser. It works offline on this PC without a server, a cloud account or developer tools. Choose the installer instead if you want a Start menu shortcut. **The interface is in Chinese.** This guide includes the exact button labels.

[Public preview 20261228-r10](https://github.com/okoklabs/openlabstock/releases/tag/20261228-r10) · Windows x64 · Both programs are unsigned, so Windows may flag an unknown publisher. Download from this repository and check the SHA-256 file for the [portable EXE](https://github.com/okoklabs/openlabstock/releases/download/20261228-r10/OpenLabStock-Portable-windows-x64-20261228-r10.exe.sha256) or [installer](https://github.com/okoklabs/openlabstock/releases/download/20261228-r10/OpenLabStock-Setup-windows-x64-20261228-r10.exe.sha256) before opening it.

## Quick start

**Try your first stock entry in three minutes.** The example uses 10 boxes of nitrile gloves. Saving writes to your local inventory, so use your actual counts when setting up a real lab.

1. **Open the portable EXE.** Enter a new password of at least eight characters twice for the local administrator, `warehouse-admin`. Click **创建管理员并进入工作台** (create administrator and open the workspace). If prompted to sign in, use the same password.
2. **Choose the first option, 在本机登记第一笔入库** (record the first delivery on this PC). If your lab already uses a stock server, pair with it first. If you're replacing a PC, restore your backup first.
3. **Fill in three fields.** Enter `丁腈手套` (nitrile gloves) under **耗材名称**, enter `10` under **数量** (quantity), then type `盒` (boxes) under **单位**. You can enter any unit. Check the **将入库** preview and click **保存记录** (save) once. The app creates the item for you.

Look for **丁腈手套 已入库 · 10 盒**. Click **查看库存** (view inventory) to check the balance. Find the single entry in **库存活动** (history).

![Receipt confirming 10 boxes of nitrile gloves, with shortcuts to add members or print labels](./docs/assets/openlabstock-receipt.png)

<details>
<summary><strong>See the start screen and completed form</strong></summary>

#### Pick the first option

<img src="./docs/assets/openlabstock-choose.png" alt="The first option records a delivery. The other options connect a server or restore a backup." width="580" />

Skipped this page? From **总览** (overview), choose **入库登记** (receive stock) under **快捷操作** (quick actions). Already have a spreadsheet? Choose **从 Excel 导入库存** (import from Excel) on the start screen.

#### Fill in the fields marked 必填 (required)

<img src="./docs/assets/openlabstock-form.png" alt="The form shows nitrile gloves, 10 and boxes. The green Save button is at the bottom." width="484" />

If the confirmation is missing, check **库存活动** before saving again to avoid a duplicate entry.

</details>

## Everyday tasks

- **Start with a spreadsheet.** As an administrator, choose **批量导入库存**. Drop a file or use **从 Excel 直接粘贴** to paste a table. Include `name`, `quantity` and `unit` for new items. Leave the unit blank to keep an existing item’s unit. Enter the total on hand, including explicit zeros, with one item per row and up to 500 rows. Review the changes before confirming.
- **Use the Excel template.** The first sheet marks the two required fields. The second sheet shows examples. Blank optional cells preserve the existing unit, specification, category and safety stock.
- **Find and register an item.** Search by name and specification together. Select the name or ⓘ, then choose **领用** to take stock or **入库** to receive it. You can also scan a label. Phones show the original camera view. Desktop registration stations start with a mirrored preview that you can switch off. Check the quantity and choose **保存记录** to save.
- **Check out a familiar item.** Select its name under **最近领用**, use + and − or type a quantity, then check the remaining balance. Stock changes when you save.
- **Correct an overstatement.** Choose **更正这笔**. If you recorded 5 boxes and took 3, enter 3 and select a reason. Saving puts 2 boxes back. If you recorded too few, register the difference separately.
- **Reconcile a physical count.** As an administrator, open a quantity-tracked item and choose **盘点这项**. Enter the count, explain any difference and confirm completion. The adjustment stays in the history.

## See what needs restocking

![Windows dashboard with eight types of supplies and two low-stock alerts for sealing film and safety goggles](./docs/assets/openlabstock-overview.png)

*These screenshots show the Windows app with synthetic data. A new inventory starts empty.*

- **Checkouts and usage.** Select an existing supply to record a checkout. For reusable equipment, log individual uses without reducing the quantity.
- **Restocking.** The bell shows supplies at or below their safety level. Open an item to record a delivery or check its details. Read status is local to your account in this browser. Another drop in availability triggers a new alert.
- **QR labels.** Choose a standard, compact or custom [label](./docs/QR_CODE_WORKFLOW.md) for an item or box. A scan finds the item. Stock changes only after confirmation. You can also type a name.
- **Counts and corrections.** Compare a physical count with the recorded balance, explain discrepancies and retain the original history.
- **Item tracking.** Count gloves by the box or [track individual items](./docs/INVENTORY_TRACKING.md) by box and position, condition, user or expiry date.
- **Alerts and reports.** Set stock thresholds, check upcoming expirations and export balances, movement history and usage by group.

## Choose how your lab works

**No server is required for a standalone ledger.** Active local members sign in with their assigned roles. Personal codes, card readers, labels, imports, stock movements, counts, corrections, reports, backups and restores work locally. Syncing different computers requires a server. A paired terminal uses lab accounts and retains a separate local maintenance account.

**Hand over a standalone ledger.** Download a full backup under 系统设置 → 数据管理. As the owner, promote the successor to 系统管理员 under 成员管理 and save. Verify they can sign in with their own account. Reopen 管理成员 for that person and use your own password to confirm 转移所有权. Your account remains an administrator until the new owner changes or disables it.

On a shared PC, choose **进入仓库登记** on the sign-in screen or **退出并进入仓库登记** in the sidebar. Wait for the badge prompt before handing over the PC. Each member identifies themselves and submits or ends their registration before the next person starts.

| Your lab | Where to start |
| --- | --- |
| One person or a shared stockroom PC | [Windows portable EXE](https://github.com/okoklabs/openlabstock/releases/download/20261228-r10/OpenLabStock-Portable-windows-x64-20261228-r10.exe). Add members and select **进入仓库登记** on the sign-in screen. |
| Team members on their own phones or computers | [Request OKK Lab hosting](https://okklab.com/) for a shared inventory managed by OKK Lab. |
| Your own server and IT support | [Self-hosting guide](./DEPLOYMENT.md) · [Docker](./deploy/docker/README.md#首次安装) · [systemd](./deploy/systemd/README.md) |

The Windows app stores inventory in the current Windows user profile. Copying the EXE leaves the data behind. Local records stay on this PC until you explicitly connect or transfer them. See [server pairing and reconciliation](./docs/WAREHOUSE_TERMINAL.md) before combining two existing inventories.

### Exit, upgrade or change computers

- To quit the portable app, right-click the OpenLabStock icon in the Windows notification area and select **退出**. The app can keep running after the browser closes.
- Before upgrading, save a full backup under **系统设置 → 数据管理** (settings → data management). Exit the old program and open the new one under the same Windows account. Keep a backup on a separate device.
- On a replacement PC, set up the administrator and choose **从备份恢复** (restore from backup). This replaces the destination inventory. [Backup and transfer guide](./docs/WAREHOUSE_TERMINAL.md#单机备份与换电脑)

## Development and deployment

[Engineering workflow](./docs/ENGINEERING_WORKFLOW.md) · [Architecture](./docs/BUILD_ARCHITECTURE.md) · [Deployment modes](./docs/DEPLOYMENT_MODES.md) · [Server package](./deploy/PRODUCTION.md) · [Public publishing](./docs/PUBLIC_PUBLISH.md)

<details>
<summary>Run from source, test changes and maintain a deployment</summary>

Source builds require Node.js 22.12.0 or later and the pnpm version declared by the repository.

```bash
git clone https://github.com/okoklabs/openlabstock.git
cd openlabstock
corepack pnpm install --frozen-lockfile
corepack pnpm run build
corepack pnpm run start
```

Open <http://127.0.0.1:4388/>. Local development databases provide `admin` / `admin123` and `student` / `demo123` for isolated tests only. The Windows app uses the password you set on first launch. Production requires a separate owner password supplied through the documented environment variable. Keep databases, backups and credentials out of source control.

- Run `corepack pnpm run developer -- check` for change-based checks or `corepack pnpm run verify` for full verification. On Windows, contributors can use `OpenLabStock-Developer.cmd`.
- [Windows operations wizard](./deploy/windows/README.md) · [Versioning](./docs/RELEASE_NAMING.md) · [Handoff and backup](./docs/HANDOFF_BACKUP.md) · [Administration decisions](./docs/ADMIN_CONSOLE_DECISION.md)

</details>

## Project status and license

OpenLabStock is in public preview. Start with synthetic data. PWA installation, camera scanning and keyboards still need testing on physical mobile devices. [Roadmap](./ROADMAP.md) · [Current tasks](./TODO.md) · [Automated checks](https://github.com/okoklabs/openlabstock/actions/workflows/quality.yml)

Source code is licensed under [GNU AGPL v3.0 only](./LICENSE), SPDX `AGPL-3.0-only`. Third-party components retain their own licenses. See [NOTICE](./NOTICE) and [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md). A separate commercial license is planned but is **not currently available**. The [Individual CLA v1.0](./CLA.md) became active on 2026-09-03 for copyrightable external contributions. It does not itself sell a commercial license or cover contributions owned by an employer, school, or other organization.

- [Contributing](./CONTRIBUTING.md)
- [Security policy](./SECURITY.md)
- [Code of Conduct](./CODE_OF_CONDUCT.md)
- [Governance](./GOVERNANCE.md)
- [Support boundaries](./SUPPORT.md)
- [Trademark policy](./TRADEMARKS.md)
