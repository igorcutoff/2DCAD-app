#!/bin/zsh
# Packs a built Mac app into its installer, which does not install while the app is open: an app that stays open keeps running the old version.
#   zsh mac-build/build-pkg.sh <2DCAD.app> <version, 0.NNN> <out.pkg>
# Two checks: must-close (the Installer names the open app and goes on only once it is closed; if the user lets the Installer close it, the app
# gets a normal quit, which keeps its open parts), and a preinstall script, for an app opened again meanwhile or an install from the command line.
# HOME_TEST=1 makes a package that installs in the user's own Applications folder, without a password: only to test this with a made-up app.
set -e
APP=${1:A}; VER=$2; OUT=${3:A}; NAME=${APP:t:r}; [[ -d $APP && -n $VER && -n $OUT ]] || { echo "usage: build-pkg.sh APP VERSION OUT.pkg"; exit 2; }
[[ ! -e $OUT ]] || { echo "already there: $OUT"; exit 1; }
BID=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$APP/Contents/Info.plist"); EXE=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleExecutable' "$APP/Contents/Info.plist"); ID=$BID.pkg
W=$(mktemp -d); mkdir -p "$W/root" "$W/scripts" "$W/parts"; cp -R "$APP" "$W/root/"
cat > "$W/comp.plist" <<P
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><array><dict>
<key>BundleHasStrictIdentifier</key><true/><key>BundleIsRelocatable</key><false/><key>BundleIsVersionChecked</key><true/>
<key>BundleOverwriteAction</key><string>upgrade</string><key>RootRelativeBundlePath</key><string>$NAME.app</string>
</dict></array></plist>
P
cat > "$W/scripts/preinstall" <<P
#!/bin/sh
# \$2 is the folder the app goes into. Nothing is changed when this stops the install.
# The app may need a few seconds to quit while it keeps its open parts, so wait up to 10 s for it.
n=0
while /bin/ps -axo comm= | /usr/bin/grep -qxF "\$2/$NAME.app/Contents/MacOS/$EXE"; do
  n=\$((n + 1)); if [ \$n -gt 20 ]; then echo "$NAME is open. Quit it, then install again."; exit 1; fi
  sleep 0.5
done
exit 0
P
chmod 755 "$W/scripts/preinstall"
pkgbuild --quiet --root "$W/root" --component-plist "$W/comp.plist" --scripts "$W/scripts" --identifier "$ID" --version "$VER" --install-location /Applications "$W/parts/app.pkg"
if [[ $HOME_TEST = 1 ]]; then D='enable_anywhere="false" enable_currentUserHome="true" enable_localSystem="false"'; else D='enable_anywhere="false" enable_currentUserHome="false" enable_localSystem="true"'; fi
cat > "$W/dist.xml" <<P
<?xml version="1.0" encoding="utf-8"?>
<installer-gui-script minSpecVersion="2">
  <title>$NAME</title>
  <options customize="never" require-scripts="false" hostArchitectures="arm64,x86_64"/>
  <domains $D/>
  <choices-outline><line choice="app"/></choices-outline>
  <choice id="app" title="$NAME"><pkg-ref id="$ID"/></choice>
  <pkg-ref id="$ID" version="$VER">app.pkg</pkg-ref>
  <pkg-ref id="$ID"><must-close><app id="$BID"/></must-close></pkg-ref>
</installer-gui-script>
P
productbuild --quiet --distribution "$W/dist.xml" --package-path "$W/parts" "$OUT"
rm -rf "${W:?}"; echo "wrote $OUT"
