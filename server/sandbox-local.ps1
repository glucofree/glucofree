# SPDX-License-Identifier: GPL-3.0-only

param([switch]$Tailscale)

$ErrorActionPreference = 'Stop'
$existingId = $env:DEXCOM_CLIENT_ID
$existingSecret = $env:DEXCOM_CLIENT_SECRET
$existingOrigin = $env:CGM_PUBLIC_ORIGIN
$existingDexcomEnv = $env:DEXCOM_ENV
$existingPort = $env:PORT
try {
    if ($Tailscale) {
        $status = & tailscale status --json | ConvertFrom-Json
        if ($status.BackendState -ne 'Running' -or -not $status.Self.DNSName) {
            throw 'Avvia Tailscale e aspetta che il PC abbia un nome DNS.'
        }
        $dns = $status.Self.DNSName.TrimEnd('.')
        $env:CGM_PUBLIC_ORIGIN = "https://${dns}:8443"
        $env:DEXCOM_ENV = 'sandbox'
        $env:PORT = '8081'
    }
    if (-not $env:DEXCOM_CLIENT_ID) {
        $env:DEXCOM_CLIENT_ID = (Read-Host 'Dexcom Client ID').Trim()
    }
    if (-not $env:DEXCOM_CLIENT_SECRET) {
        $secret = Read-Host 'Dexcom Client Secret' -AsSecureString
        try {
            $env:DEXCOM_CLIENT_SECRET = [System.Net.NetworkCredential]::new('', $secret).Password
        } finally {
            $secret.Dispose()
        }
    }
    if ($Tailscale) {
        Write-Host "GlucoFree Sandbox su $env:CGM_PUBLIC_ORIGIN"
        & node (Join-Path $PSScriptRoot 'index.mjs')
    } else {
        & node (Join-Path $PSScriptRoot 'sandbox-local.mjs')
    }
    if ($LASTEXITCODE -ne 0) { throw "Il server Sandbox si è fermato con codice $LASTEXITCODE." }
} finally {
    $env:DEXCOM_CLIENT_ID = $existingId
    $env:DEXCOM_CLIENT_SECRET = $existingSecret
    $env:CGM_PUBLIC_ORIGIN = $existingOrigin
    $env:DEXCOM_ENV = $existingDexcomEnv
    $env:PORT = $existingPort
}
