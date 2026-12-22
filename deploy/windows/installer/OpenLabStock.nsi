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
!define MUI_WELCOMEPAGE_TITLE "OpenLabStock Windows Setup"
!define MUI_WELCOMEPAGE_TEXT "This installer sets up OpenLabStock for the current Windows user. Your inventory database remains outside the program folder and is not removed during uninstall."
!define MUI_FINISHPAGE_TITLE "OpenLabStock is ready"
!define MUI_FINISHPAGE_TEXT "Start OpenLabStock from the Start menu. Local inventory data is stored under your Windows profile."
!define MUI_FINISHPAGE_RUN
!define MUI_FINISHPAGE_RUN_NOTCHECKED
!define MUI_FINISHPAGE_RUN_TEXT "Start OpenLabStock now"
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
    MessageBox MB_ICONSTOP|MB_OK "The existing OpenLabStock installation could not be replaced safely. Close its service and retry." /SD IDOK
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

Section "Desktop shortcut" DesktopShortcut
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
    MessageBox MB_ICONSTOP|MB_OK "OpenLabStock could not be stopped safely. The program was not uninstalled." /SD IDOK
    Abort
  done:
FunctionEnd
