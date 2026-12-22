; The app was called "AE64 Control" up to 0.3.1. The installer finds an older version by product name, so under the new name
; it would leave the old app installed beside the new one. Before installing, remove this user's old app with its own
; uninstaller. Run silently, that one keeps the app data ("Delete the application data" is never ticked), and both names
; share the data folder of the identifier com.novaseele.ae64, so settings, backups and the WebHID permission stay.
; If anything is missing or the uninstaller fails, the old app stays where it is and the installation goes on.
!macro NSIS_HOOK_PREINSTALL
  Push $R7
  Push $R8
  ReadRegStr $R7 HKCU "Software\novaseele\AE64 Control" ""
  ${If} $R7 != ""
  ${AndIf} ${FileExists} "$R7\uninstall.exe"
  ${AndIf} ${FileExists} "$R7\ae64-control.exe"
    ; An open window may be calibrating a keyboard: ask before it is closed (the same prompt as for an update).
    !insertmacro CheckIfAppIsRunning "$R7\ae64-control.exe" "AE64 Control"
    ClearErrors
    ; _?= makes ExecWait really wait; it must come last, without quotes. Run in place, the uninstaller cannot delete itself.
    ExecWait '"$R7\uninstall.exe" /S _?=$R7' $R8
    ${IfNot} ${Errors}
    ${AndIf} $R8 = 0
    ${AndIfNot} ${FileExists} "$R7\ae64-control.exe"
      Delete "$R7\uninstall.exe"
      RMDir "$R7" ; only when empty
      DeleteRegKey HKCU "Software\novaseele\AE64 Control"
      ; Tell Explorer that the old shortcut is gone, or its icon can stay on the desktop for minutes (SHCNE_DELETE, SHCNF_PATHW).
      ${IfNot} ${FileExists} "$DESKTOP\AE64 Control.lnk"
        System::Call 'shell32::SHChangeNotify(i 0x4, i 0x5, w "$DESKTOP\AE64 Control.lnk", p 0)'
      ${EndIf}
    ${EndIf}
  ${EndIf}
  Pop $R8
  Pop $R7
!macroend
