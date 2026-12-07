; Installeur Windows de SpotiRust (Inno Setup 6). Compilé par le workflow de release :
; ISCC /DAppVersion=1.3.0 /DSourceDir=<dossier de l'exe et des DLL> /DOutputDir=<sortie> SpotiRust.iss

#ifndef AppVersion
  #define AppVersion "0.0.0"
#endif
#ifndef SourceDir
  #define SourceDir "..\dist-windows\SpotiRust"
#endif
#ifndef OutputDir
  #define OutputDir "..\dist-windows"
#endif

[Setup]
AppId={{6F2B8E4C-3A71-4D59-9C0E-8B1F27D4A6E3}
AppName=SpotiRust
AppVersion={#AppVersion}
AppVerName=SpotiRust {#AppVersion}
AppPublisher=Codealuxz
DefaultDirName={autopf}\SpotiRust
DefaultGroupName=SpotiRust
DisableProgramGroupPage=yes
; Installation pour l'utilisateur seul : pas de droits administrateur demandés.
PrivilegesRequired=lowest
PrivilegesRequiredOverridesAllowed=dialog
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
SetupIconFile=..\assets\SpotiRust.ico
UninstallDisplayIcon={app}\SpotiRust.exe
UninstallDisplayName=SpotiRust
OutputDir={#OutputDir}
OutputBaseFilename=SpotiRust-{#AppVersion}-windows-x64-setup
Compression=lzma2/max
SolidCompression=yes
WizardStyle=modern
CloseApplications=yes
RestartApplications=no

[Languages]
Name: "french"; MessagesFile: "compiler:Languages\French.isl"

[Tasks]
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; GroupDescription: "{cm:AdditionalIcons}"

[Files]
Source: "{#SourceDir}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs

[Icons]
Name: "{autoprograms}\SpotiRust"; Filename: "{app}\SpotiRust.exe"
Name: "{autodesktop}\SpotiRust"; Filename: "{app}\SpotiRust.exe"; Tasks: desktopicon

[Run]
Filename: "{app}\SpotiRust.exe"; Description: "{cm:LaunchProgram,SpotiRust}"; Flags: nowait postinstall skipifsilent
; Mise à jour lancée par l'app (silencieuse) : elle ne relance SpotiRust que si on a demandé à redémarrer.
Filename: "{app}\SpotiRust.exe"; Flags: nowait; Check: WizardSilent and RelaunchWanted

[Code]
function RelaunchWanted: Boolean;
begin
  Result := ExpandConstant('{param:relaunch|0}') = '1';
end;
