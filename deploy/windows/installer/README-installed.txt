OpenLabStock for Windows

Start OpenLabStock from the Start menu. It runs the local inventory service in
the background and opens http://127.0.0.1:4388 in your browser. Use Stop
OpenLabStock before shutting down or upgrading when practical.

The first start asks you to create the local warehouse-admin password. Internet
access is not required. Inventory data and backups stay in:
%LOCALAPPDATA%\OpenLabStock\Warehouse\

For a shared PC, the local owner can select 「系统设置 → 系统状态 → 改为仓库登记」.
This changes the opening page, not the ledger. On launch, the current browser
signs out of the workbench before accepting registrations. Pairing is optional.

To keep an existing local ledger, choose 「准备连接服务器」 under
「仓库同步」 and use Stop OpenLabStock before restarting. The second ledger
uses the connected subfolder and a separate password. Backups and password
recovery target only the active ledger. Resolve pending uploads before switching back.

If you forget the local owner password, use Stop OpenLabStock, then open
「重置本机管理员密码」 from the OpenLabStock Start menu folder. The tool backs
up local data before issuing a temporary password. This requires access to the
Windows account that normally runs OpenLabStock; it is not a browser action.

Uninstalling OpenLabStock removes the installed program but intentionally keeps
the database and backups. Copy a verified backup to another device regularly.
The Windows x64 portable ZIP remains available if you prefer not to install.

The installer is not code-signed, so Windows SmartScreen may warn about an
unknown publisher. Check the SHA-256 file and the included BUILD.txt, which
identifies the source commit and verified package.
