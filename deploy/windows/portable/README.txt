OpenLabStock Windows x64 仓库试点

1. 完整解压 ZIP 到一个普通本地目录。
2. 双击 Start OpenLabStock.cmd。首次启动在窗口里设置管理员密码，账号为 admin。
3. 系统会打开默认浏览器。也可手动访问 http://127.0.0.1:4388/。
4. 管理员添加耗材和组员。从侧栏进入仓库登记，打开「管理个人码」发放。发放后退出管理员账号。
5. 仓库登记地址为 http://127.0.0.1:4388/warehouse/。成员可以扫个人码或用账号密码进入，之后扫标签或手工查找，再确认入库或出库。

程序运行时保留启动窗口。结束时在该窗口按 Ctrl+C，等服务停止。
每台登记电脑使用同一个 Windows 用户运行，组员在网页里使用各自的账号。

SQLite 与备份位于 %LOCALAPPDATA%\OpenLabStock\Warehouse\ 下的 data 和 backups。
双击 Backup OpenLabStock.cmd 可生成一致性备份。将备份复制到仓库电脑之外留存。
更新时先备份并停止旧版，将新版解压到新文件夹，再启动。数据继续从原位置读取。

应用源码和许可见 app\LICENSE、app\NOTICE、app\THIRD_PARTY_NOTICES.md 和 BUILD.txt。
Node.js 许可见 runtime\LICENSE。
