# Installe (ou met à jour) le plugin Tableau de bord dans un vault Obsidian.
# Usage : .\install.ps1 "C:\chemin\du\vault"
param([Parameter(Mandatory = $true)][string]$Vault)
$ErrorActionPreference = "Stop"
$Here = Split-Path -Parent $MyInvocation.MyCommand.Path
$Dest = Join-Path $Vault ".obsidian\plugins\theo-dashboard"
New-Item -ItemType Directory -Force -Path $Dest | Out-Null
Copy-Item "$Here\main.js", "$Here\manifest.json", "$Here\styles.css" -Destination $Dest -Force
Write-Host "Tableau de bord installé dans $Dest"
Write-Host "Active-le dans Obsidian : Paramètres → Plugins communautaires → Tableau de bord"
