OpenLabStock for Windows

Start OpenLabStock from the Start menu. It runs the local inventory service in
the background and opens http://127.0.0.1:4388 in your browser. Use Stop
OpenLabStock before shutting down or upgrading when practical.

The first start asks you to create the local warehouse-admin password. Internet
access is not required. Inventory data and backups stay in:
%LOCALAPPDATA%\OpenLabStock\Warehouse\

Uninstalling OpenLabStock removes the installed program but intentionally keeps
the database and backups. Copy a verified backup to another device regularly.
The Windows x64 portable ZIP remains available if you prefer not to install.

The installer is not code-signed, so Windows SmartScreen may warn about an
unknown publisher. Check the SHA-256 file and the included BUILD.txt, which
identifies the source commit and verified package.
