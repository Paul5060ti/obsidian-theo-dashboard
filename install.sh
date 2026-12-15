#!/usr/bin/env bash
# Installe (ou met à jour) le plugin Tableau de bord dans un vault Obsidian.
# Usage : bash install.sh /chemin/du/vault
set -euo pipefail
VAULT="${1:?Usage: bash install.sh /chemin/du/vault}"
HERE="$(cd "$(dirname "$0")" && pwd)"
DEST="$VAULT/.obsidian/plugins/theo-dashboard"
mkdir -p "$DEST"
cp "$HERE/main.js" "$HERE/manifest.json" "$HERE/styles.css" "$DEST/"
echo "Tableau de bord installé dans $DEST"
echo "Active-le dans Obsidian : Paramètres → Plugins communautaires → Tableau de bord"
