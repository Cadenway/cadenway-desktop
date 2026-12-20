# The Windows installers of one build, for release.yml: exactly one NSIS installer and one MSI,
# each holding exactly one application executable of the environment, and every one of these four
# files with the Authenticode status the release mode expects: `Valid` when Windows is signed,
# `NotSigned` while DESKTOP_UNSIGNED_PLATFORMS lists it. The executable left in the Cargo output
# is the one the bundler restores, so it proves nothing: the MSI's files are unpacked by an
# administrative installation (nothing is installed), the NSIS installer's by the runner's 7-Zip.
#
#   pwsh windows-installers.ps1 -Bundle <bundle dir> -Binary <executable name> `
#     -Signature Valid|NotSigned -Extracted <empty work dir>
param(
  [Parameter(Mandatory)] [string] $Bundle,
  [Parameter(Mandatory)] [ValidatePattern('^[a-z0-9-]+$')] [string] $Binary,
  [Parameter(Mandatory)] [ValidateSet('Valid', 'NotSigned')] [string] $Signature,
  [Parameter(Mandatory)] [string] $Extracted
)
$ErrorActionPreference = 'Stop'

$setup = @(Get-ChildItem "$Bundle/nsis/*-setup.exe")
$msi = @(Get-ChildItem "$Bundle/msi/*.msi")
if ($setup.Count -ne 1 -or $msi.Count -ne 1) { throw 'expected one NSIS installer and one MSI' }

function Assert-Signature($file) {
  $status = (Get-AuthenticodeSignature $file.FullName)
  if ("$($status.Status)" -cne $Signature) {
    throw "$($file.Name): $($status.Status), expected $Signature"
  }
  if ($Signature -eq 'Valid') {
    Write-Output "$($file.Name): signed by $($status.SignerCertificate.Subject)"
  } else {
    Write-Output "$($file.Name): not signed, as DESKTOP_UNSIGNED_PLATFORMS asks"
  }
}

Assert-Signature $setup[0]
Assert-Signature $msi[0]
$administrative = Start-Process msiexec.exe -Wait -PassThru -ArgumentList @(
  '/a', "`"$($msi[0].FullName)`"", '/qn', "TARGETDIR=`"$Extracted\msi`"")
if ($administrative.ExitCode -ne 0) { throw "msiexec /a failed: $($administrative.ExitCode)" }
if ($null -eq (Get-Command 7z -ErrorAction SilentlyContinue)) { throw '7-Zip is not on the runner' }
& 7z x $setup[0].FullName "-o$Extracted\nsis" -y | Out-Null
if ($LASTEXITCODE -ne 0) { throw "7-Zip could not extract $($setup[0].Name)" }
foreach ($installer in 'msi', 'nsis') {
  $application = @(Get-ChildItem "$Extracted\$installer" -Recurse -Filter "$Binary.exe")
  if ($application.Count -ne 1) { throw "$installer`: expected one $Binary.exe, found $($application.Count)" }
  Assert-Signature $application[0]
}
