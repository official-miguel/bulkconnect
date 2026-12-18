# Copies the code from this laptop to the server and runs deploy.sh there.
# Usage (PowerShell, from the project folder):
#   .\deploy\push.ps1 -Server 1.2.3.4 -Key $HOME\.ssh\bulkconnect-aws.pem
param(
  [Parameter(Mandatory = $true)][string]$Server,
  [Parameter(Mandatory = $true)][string]$Key,
  [string]$User = 'ubuntu'
)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$tarball = Join-Path $env:TEMP 'bulkconnect-release.tgz'

Write-Host '== packing code (no node_modules, builds or secrets)'
Push-Location $root
tar --exclude=node_modules --exclude=.next --exclude=dist --exclude=.env --exclude='.env.*' `
    --exclude=deploy/backups -czf $tarball apps deploy package.json package-lock.json docker-compose.prod.yml .dockerignore
Pop-Location

Write-Host "== copying to $Server"
scp -i $Key -o StrictHostKeyChecking=accept-new $tarball "${User}@${Server}:/tmp/bulkconnect-release.tgz"

Write-Host '== deploying on the server'
ssh -i $Key "${User}@${Server}" 'set -e; until [ -f /opt/bulkconnect/.server-ready ]; do echo waiting for server setup...; sleep 10; done; cd /opt/bulkconnect && tar xzf /tmp/bulkconnect-release.tgz && chmod +x deploy/*.sh && bash deploy/deploy.sh'
