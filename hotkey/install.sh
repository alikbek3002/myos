#!/bin/bash
# Ставит «MyOS Hotkey»: ⌃⌥⎋ открывает MyOS из любого места. Запускается сам при входе в систему.
#   bash install.sh            собрать и включить
#   bash install.sh uninstall  выключить и удалить
set -e
HERE="$(cd "$(dirname "$0")" && pwd)"
APP="$HOME/Applications/MyOS Hotkey.app"
LABEL="com.myos.hotkey"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
DOMAIN="gui/$(id -u)"

launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null || true

if [ "$1" = "uninstall" ]; then
  rm -rf "$APP" "$PLIST"
  echo "MyOS Hotkey удалён"
  exit 0
fi

mkdir -p "$APP/Contents/MacOS" "$HOME/Library/LaunchAgents" "$HOME/.myos"
swiftc -O "$HERE/MyOSHotkey.swift" -o "$APP/Contents/MacOS/MyOSHotkey"
cat > "$APP/Contents/Info.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleIdentifier</key><string>$LABEL</string>
  <key>CFBundleName</key><string>MyOS Hotkey</string>
  <key>CFBundleExecutable</key><string>MyOSHotkey</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>1.0</string>
  <key>LSUIElement</key><true/>
  <key>NSAppleEventsUsageDescription</key><string>Чтобы по ⌃⌥⎋ открыть MyOS в Терминале или поднять её окно наверх.</string>
</dict></plist>
EOF
codesign --force --sign - "$APP" >/dev/null 2>&1

cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key><array><string>$APP/Contents/MacOS/MyOSHotkey</string></array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ProcessType</key><string>Interactive</string>
</dict></plist>
EOF
launchctl bootstrap "$DOMAIN" "$PLIST"
echo "Готово: ⌃⌥⎋ открывает MyOS"
