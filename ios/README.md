# Ligamonitor für iPhone

Zeigt `https://kb-insides.vercel.app` bildschirmfüllend. Alle Funktionen kommen von der Website, Änderungen dort brauchen keinen neuen App-Build. Neu bauen muss man nur, wenn sich in diesem Ordner etwas ändert.

- `App/Webansicht.swift`: Webansicht, Neuladen durch Herunterziehen, Hinweis ohne Verbindung, fremde Links in Safari.
- `App/AppStart.swift`, `Info.plist`: Start und Startbildschirm.
- `Ligamonitor.xcodeproj`: braucht Xcode 16 oder neuer. Neue Dateien in `App` erscheinen von selbst.
- `.github/workflows/ios.yml`: baut jede Änderung, startet sie im Simulator und prüft den Text auf dem Bildschirm.

Die Website erkennt die App am Zusatz `LigamonitorApp/` im User-Agent.

## Zu TestFlight hochladen

Das Projekt enthält absichtlich keine Team-ID. Sie wird beim Bauen mitgegeben:

    cd ios
    TEAM=…   # Apple-Team-ID

    # 1. Archiv bauen, legt beim ersten Mal auch die Bundle-ID bei Apple an
    xcodebuild archive -project Ligamonitor.xcodeproj -scheme Ligamonitor \
      -destination 'generic/platform=iOS' -archivePath build/Ligamonitor.xcarchive \
      -allowProvisioningUpdates DEVELOPMENT_TEAM=$TEAM

    # 2. Nur beim ersten Mal: App in App Store Connect anlegen
    #    (Apps, +, Neue App: iOS, Deutsch, de.ericwicker.ligamonitor, SKU ligamonitor)

    # 3. Hochladen, die Build-Nummer zählt Xcode dabei selbst hoch
    xcodebuild -exportArchive -archivePath build/Ligamonitor.xcarchive \
      -exportOptionsPlist ExportOptions.plist -exportPath build/export \
      -allowProvisioningUpdates

Ohne in Xcode angemeldetes Apple-Konto brauchen Schritt 1 und 3 zusätzlich `-authenticationKeyPath`, `-authenticationKeyID` und `-authenticationKeyIssuerID`. Schlüssel gehören nie in dieses Repository.
