#!/bin/sh
# Empaquette le binaire d'essai en app : macOS attribue l'autorisation de capture audio au bundle
# lancé, et non au terminal, à condition de l'ouvrir avec `open`.
set -eu

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
APP="$ROOT/dist/SpotiRust Audio Test.app"
VERSION="$(sed -n 's/^version = "\(.*\)"/\1/p' "$ROOT/Cargo.toml" | head -1)"

cd "$ROOT"
cargo build --release --bin audiofx-test

rm -rf "$APP"
mkdir -p "$APP/Contents/MacOS"
cp "$ROOT/target/release/audiofx-test" "$APP/Contents/MacOS/audiofx-test"
cat > "$APP/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key><string>SpotiRust Audio Test</string>
  <key>CFBundleDisplayName</key><string>SpotiRust Audio Test</string>
  <key>CFBundleIdentifier</key><string>fr.codealuxz.spotirust.audiotest</string>
  <key>CFBundleExecutable</key><string>audiofx-test</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>$VERSION</string>
  <key>CFBundleVersion</key><string>$VERSION</string>
  <key>LSMinimumSystemVersion</key><string>14.2</string>
  <key>LSUIElement</key><true/>
  <key>NSAudioCaptureUsageDescription</key><string>SpotiRust capte le son de son lecteur pour lui appliquer vos effets (égaliseur, graves, réverbération) et le rejouer aussitôt. Rien n'est enregistré.</string>
</dict>
</plist>
PLIST
codesign --force --sign - "$APP"
echo "$APP"
