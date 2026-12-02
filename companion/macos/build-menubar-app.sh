#!/usr/bin/env bash
# Build the native Spiral Day menu bar app with nothing but Command Line Tools.
#
# Usage:
#   bash companion/macos/build-menubar-app.sh [--output <path>]
#
# Defaults to ~/Applications/SpiralDayMenubar.app. A path without a `.app`
# suffix becomes a directory holding `SpiralDayMenubar.app`. This script only
# compiles locally: no network, no package manager, no Xcode project.

set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
SOURCE="$SCRIPT_DIR/SpiralDayMenubar.swift"
OUTPUT="${HOME}/Applications/SpiralDayMenubar.app"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --output)
      if [[ $# -lt 2 ]]; then
        echo "error: --output requires a path" >&2
        exit 2
      fi
      OUTPUT="$2"
      shift 2
      ;;
    -h|--help)
      sed -n '2,12p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    *)
      echo "error: unknown argument: $1" >&2
      exit 2
      ;;
  esac
done

case "$OUTPUT" in
  "~") OUTPUT="$HOME" ;;
  "~/"*) OUTPUT="${HOME}/${OUTPUT#\~/}" ;;
esac

if [[ "$OUTPUT" != *.app ]]; then
  OUTPUT="${OUTPUT%/}/SpiralDayMenubar.app"
fi

if ! command -v swiftc >/dev/null 2>&1; then
  echo "error: swiftc not found. Install the Xcode Command Line Tools: xcode-select --install" >&2
  exit 1
fi

if [[ ! -f "$SOURCE" ]]; then
  echo "error: missing source file: $SOURCE" >&2
  exit 1
fi

APP_DIR="$OUTPUT"
MACOS_DIR="$APP_DIR/Contents/MacOS"
RESOURCES_DIR="$APP_DIR/Contents/Resources"
mkdir -p "$MACOS_DIR" "$RESOURCES_DIR"

cat > "$APP_DIR/Contents/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>en</string>
  <key>CFBundleDisplayName</key>
  <string>Spiral Day Menubar</string>
  <key>CFBundleExecutable</key>
  <string>SpiralDayMenubar</string>
  <key>CFBundleIdentifier</key>
  <string>dev.spiralday.menubar</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>SpiralDayMenubar</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>1.0.0</string>
  <key>CFBundleVersion</key>
  <string>1</string>
  <key>LSApplicationCategoryType</key>
  <string>public.app-category.productivity</string>
  <key>LSMinimumSystemVersion</key>
  <string>13.0</string>
  <key>LSUIElement</key>
  <true/>
  <key>NSHighResolutionCapable</key>
  <true/>
</dict>
</plist>
PLIST

swiftc -O -target "$(uname -m)-apple-macos13.0" -framework AppKit -framework SwiftUI "$SOURCE" -o "$MACOS_DIR/SpiralDayMenubar"
chmod +x "$MACOS_DIR/SpiralDayMenubar"

if command -v plutil >/dev/null 2>&1; then
  plutil -lint "$APP_DIR/Contents/Info.plist" >/dev/null
fi

echo "Built $APP_DIR"
echo "Launch with: open \"$APP_DIR\""
