#!/bin/zsh
# Copies the Drive sources into the git clone before a backup's commit (it commits nothing itself).
#   zsh mac-build/sync-repo.sh [clone folder, default ~/2DCADCAM-app]
# app/ goes to the clone's root, as always; the source files of native-engine/, windows-build/, mac-build/ and public-release/ go to
# tooling/ (the owner, 2026-12-21: "Yes, include them"), so a tag has everything that builds that version. Never the built
# apps, the engine runtime or pictures. Drive stays the place to edit them: tooling/ is a copy.
set -e
ROOT=${0:A:h:h}; DEST=${1:-$HOME/2DCADCAM-app}
[[ -d $DEST/.git && -f $ROOT/app/index.html ]] || { echo "not a git clone, or no app/: $DEST"; exit 1; }
rsync -rlt --delete --exclude .git --exclude /tooling "$ROOT/app/" "$DEST/"
for d in native-engine windows-build mac-build public-release; do
  [[ -d $ROOT/$d ]] || { echo "missing: $ROOT/$d"; exit 1; }
  mkdir -p "$DEST/tooling/$d"
  rsync -rlt --delete --prune-empty-dirs --exclude __pycache__ --exclude runtime-out --include '*/' \
    --include '*.py' --include '*.mjs' --include '*.js' --include '*.sh' --include '*.cs' --include '*.ps1' \
    --include '*.cpp' --include '*.inc' --include '*.json' --include '*.md' --include '*.txt' --include LICENSE --exclude '*' "$ROOT/$d/" "$DEST/tooling/$d/"
done
big=$(find "$DEST/tooling" -type f -size +1024k); [[ -z $big ]] || { echo "too big for a source file, look first:"; echo $big; exit 1; }
echo "tooling: $(find "$DEST/tooling" -type f | wc -l | tr -d ' ') files, $(du -sk "$DEST/tooling" | cut -f1) KB"
