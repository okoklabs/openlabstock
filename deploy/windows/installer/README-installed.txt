OpenLabStock for Windows

从开始菜单打开 OpenLabStock，首次启动时设置本机所有者密码。
在「系统设置 → 数据管理」查看备份、下载完整账本或从旧电脑恢复。
更新前请下载备份并停止旧版。升级后先核对库存。卸载程序会保留账本。
已配对的登记机请先升级库存服务器，使用实验室账号或网页「个人码」登记。
个人文件请放在程序目录以外。卸载后目录中可能保留个人文件和旧版资源。
可在「系统设置 → 系统状态」选择每天检查更新，不会自动安装。

Start OpenLabStock from the Start menu. It runs the local inventory service in
the background and opens http://127.0.0.1:4388 in your browser. Use Stop
OpenLabStock before shutting down or upgrading when practical.

The first start asks you to create the local warehouse-admin password. Internet
access is not required. Inventory data and backups stay in:
%LOCALAPPDATA%\OpenLabStock\Warehouse\

For a shared PC, the local owner can select 「系统设置 → 系统状态 → 改为仓库登记」.
This changes the opening page, not the ledger. On launch, the current browser
signs out of the workbench before accepting registrations. Pairing is optional.

Under 「仓库同步」, test the connection and check the server before enabling sync.
The app keeps the same inventory and password. It will not combine unrelated
stock or open a second database. For an empty self-hosted server, use a migration
code from the server owner and verify the destination before uploading.

If you forget the local owner password, use Stop OpenLabStock, then open
「重置本机管理员密码」 from the OpenLabStock Start menu folder. The tool backs
up local data before issuing a temporary password. This requires access to the
Windows account that normally runs OpenLabStock; it is not a browser action.

Uninstalling OpenLabStock removes the installed program but intentionally keeps
the database and backups. Copy a verified backup to another device regularly.
The Windows x64 portable ZIP remains available if you prefer not to install.

Check the installer signature in Windows file properties. Unsigned builds
may show an unknown publisher notice. Check the SHA-256 file and BUILD.txt
against the release you selected.
