Unicode true
ManifestDPIAware true
RequestExecutionLevel user
SetCompressor /SOLID lzma
SetCompressorDictSize 64
SetDatablockOptimize on
ShowInstDetails hide
ShowUninstDetails hide
SetDateSave on
SetOverwrite ifnewer

!include "MUI2.nsh"
!ifndef ReleaseTag
  !error "ReleaseTag must be supplied by build.ps1"
!endif
!ifndef ArtifactSuffix
  !define ArtifactSuffix ""
!endif
!ifndef PayloadDir
  !error "PayloadDir must be supplied by build.ps1"
!endif
!ifndef OutputDir
  !error "OutputDir must be supplied by build.ps1"
!endif
!ifndef InstallerVersion
  !error "InstallerVersion must be supplied by build.ps1"
!endif

Name "OpenLabStock ${ReleaseTag}"
OutFile "${OutputDir}\OpenLabStock-Setup-windows-x64-${ReleaseTag}${ArtifactSuffix}.exe"
InstallDir "$LOCALAPPDATA\Programs\OpenLabStock"
VIProductVersion "${InstallerVersion}"
VIAddVersionKey /LANG=2052 "ProductName" "OpenLabStock"
VIAddVersionKey /LANG=2052 "ProductVersion" "${ReleaseTag}"
VIAddVersionKey /LANG=2052 "FileVersion" "${ReleaseTag}"
VIAddVersionKey /LANG=2052 "FileDescription" "OpenLabStock Windows Installer"
VIAddVersionKey /LANG=2052 "LegalCopyright" "OpenLabStock contributors"
Icon "${PayloadDir}\OpenLabStock.ico"
UninstallIcon "${PayloadDir}\OpenLabStock.ico"
LicenseData "${PayloadDir}\app\LICENSE"

!define MUI_ABORTWARNING
!define MUI_WELCOMEPAGE_TITLE "安装 OpenLabStock"
!define MUI_WELCOMEPAGE_TEXT "本程序将为当前 Windows 用户安装离线库存工作台。$\r$\n$\r$\n首次安装无需配置数据库。程序和账本分开保存，卸载程序会保留账本及备份。$\r$\n$\r$\n如果正在升级或从便携版切换，请先在「系统设置 → 数据管理」下载备份，再关闭正在运行的旧版。"
!define MUI_FINISHPAGE_TITLE "OpenLabStock 已安装"
!define MUI_FINISHPAGE_TEXT "从开始菜单打开 OpenLabStock，工作台会在浏览器中启动。$\r$\n$\r$\n首次使用请设置本机所有者密码。升级后，请先核对实验室名称和库存，再继续登记。"
!define MUI_FINISHPAGE_RUN
!define MUI_FINISHPAGE_RUN_NOTCHECKED
!define MUI_FINISHPAGE_RUN_TEXT "立即打开 OpenLabStock"
!define MUI_FINISHPAGE_RUN_FUNCTION StartOpenLabStock
!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_LICENSE "${PayloadDir}\app\LICENSE"
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_COMPONENTS
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "SimpChinese"

Var ExistingUninstaller
Var ExistingUninstallerCopy
Var StopScript
Var PowerShell
Var StopResult

Function .onInit
  SetShellVarContext current
  ReadRegStr $0 HKCU "Software\OpenLabStock" "InstallDir"
  StrCmp $0 "" +2
  StrCpy $INSTDIR $0
FunctionEnd

Function ReplaceExistingInstall
  ; The welcome/directory pages must not alter a working installation on cancel.
  StrCpy $ExistingUninstaller "$INSTDIR\Uninstall.exe"
  IfFileExists "$ExistingUninstaller" 0 fresh_install
  IfFileExists "$INSTDIR\launcher.mjs" 0 replacement_failed
  IfFileExists "$INSTDIR\runtime\node.exe" 0 replacement_failed
  IfFileExists "$INSTDIR\app\package.json" 0 replacement_failed
  ; Run the uninstaller from outside $INSTDIR so it can remove its own folder
  ; without leaving setup blocked on the install directory as its working path.
  GetTempFileName $ExistingUninstallerCopy
  Delete "$ExistingUninstallerCopy"
  CopyFiles /SILENT "$ExistingUninstaller" "$ExistingUninstallerCopy"
  IfErrors replacement_failed
  ExecWait '"$ExistingUninstallerCopy" /S _?=$INSTDIR' $StopResult
  Delete "$ExistingUninstallerCopy"
  IntCmp $StopResult 0 0 replacement_failed replacement_failed
  IfFileExists "$ExistingUninstaller" replacement_failed fresh_install
  replacement_failed:
    SetErrorLevel 1
    MessageBox MB_ICONSTOP|MB_OK "暂时无法升级。请从开始菜单运行 Stop OpenLabStock，关闭旧版后重新安装。" /SD IDOK
    Abort
  fresh_install:
FunctionEnd

Function StartOpenLabStock
  ; A silent install has no visible finish-page choice and must not open a browser.
  IfSilent start_done
  ExecShell "open" "$INSTDIR\Start OpenLabStock.vbs"
  start_done:
FunctionEnd

Section "OpenLabStock" MainSection
  SectionIn RO
  SetShellVarContext current
  Call ReplaceExistingInstall
  SetOutPath "$INSTDIR"
  File /r "${PayloadDir}\*"
  WriteRegStr HKCU "Software\OpenLabStock" "InstallDir" "$INSTDIR"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\OpenLabStock" "DisplayName" "OpenLabStock"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\OpenLabStock" "DisplayVersion" "${ReleaseTag}"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\OpenLabStock" "Publisher" "OpenLabStock contributors"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\OpenLabStock" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\OpenLabStock" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\OpenLabStock" "QuietUninstallString" '"$INSTDIR\Uninstall.exe" /S'
  WriteRegDWORD HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\OpenLabStock" "NoModify" 1
  WriteRegDWORD HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\OpenLabStock" "NoRepair" 1

  CreateDirectory "$SMPROGRAMS\OpenLabStock"
  CreateShortCut "$SMPROGRAMS\OpenLabStock\OpenLabStock.lnk" "$SYSDIR\wscript.exe" '"$INSTDIR\Start OpenLabStock.vbs"' "$INSTDIR\OpenLabStock.ico"
  CreateShortCut "$SMPROGRAMS\OpenLabStock\Stop OpenLabStock.lnk" "$SYSDIR\wscript.exe" '"$INSTDIR\Stop OpenLabStock.vbs"' "$INSTDIR\OpenLabStock.ico"
  CreateShortCut "$SMPROGRAMS\OpenLabStock\Backup OpenLabStock.lnk" "$INSTDIR\Backup OpenLabStock.cmd" "" "$INSTDIR\OpenLabStock.ico"
  CreateShortCut "$SMPROGRAMS\OpenLabStock\重置本机管理员密码.lnk" "$SYSDIR\cmd.exe" '/d /c ""$INSTDIR\Reset Password.cmd""' "$INSTDIR\OpenLabStock.ico"
  WriteUninstaller "$INSTDIR\Uninstall.exe"
SectionEnd

Section "创建桌面快捷方式" DesktopShortcut
  SetShellVarContext current
  CreateShortCut "$DESKTOP\OpenLabStock.lnk" "$SYSDIR\wscript.exe" '"$INSTDIR\Start OpenLabStock.vbs"' "$INSTDIR\OpenLabStock.ico"
SectionEnd

Section "Uninstall"
  SetShellVarContext current
  Call un.StopCurrentInstall
  Delete "$DESKTOP\OpenLabStock.lnk"
  Delete "$SMPROGRAMS\OpenLabStock\OpenLabStock.lnk"
  Delete "$SMPROGRAMS\OpenLabStock\Stop OpenLabStock.lnk"
  Delete "$SMPROGRAMS\OpenLabStock\Backup OpenLabStock.lnk"
  Delete "$SMPROGRAMS\OpenLabStock\重置本机管理员密码.lnk"
  RMDir "$SMPROGRAMS\OpenLabStock"
  DeleteRegKey HKCU "Software\OpenLabStock"
  DeleteRegKey HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\OpenLabStock"
  RMDir /r "$INSTDIR"
  ; Never remove $LOCALAPPDATA\OpenLabStock\Warehouse: it contains user data.
SectionEnd

Function un.StopCurrentInstall
  StrCpy $StopScript "$INSTDIR\Stop OpenLabStock.ps1"
  IfFileExists "$StopScript" 0 done
  StrCpy $PowerShell "$SYSDIR\WindowsPowerShell\v1.0\powershell.exe"
  ClearErrors
  ExecWait '"$PowerShell" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$StopScript" -Quiet' $StopResult
  IfErrors stop_failed
  IntCmp $StopResult 0 done
  stop_failed:
    SetErrorLevel 1
    MessageBox MB_ICONSTOP|MB_OK "工作台仍在运行，已取消卸载。请先从开始菜单运行 Stop OpenLabStock。" /SD IDOK
    Abort
  done:
FunctionEnd
