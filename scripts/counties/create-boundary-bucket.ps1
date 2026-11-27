[CmdletBinding()]
param(
  [Parameter()]
  [string]$Bucket = 'coordinatecommons-boundaries',

  [Parameter(Mandatory = $true)]
  [string]$Region,

  [Parameter()]
  [string]$Profile
)

$ErrorActionPreference = 'Stop'

$awsGlobalArguments = @()
if ($Profile) {
  $awsGlobalArguments += @('--profile', $Profile)
}
$awsGlobalArguments += @('--region', $Region)

function Invoke-Aws {
  param([Parameter(ValueFromRemainingArguments = $true)][string[]]$Arguments)

  & aws @awsGlobalArguments @Arguments
  if ($LASTEXITCODE -ne 0) {
    throw "AWS CLI command failed with exit code ${LASTEXITCODE}: aws $($Arguments -join ' ')"
  }
}

Write-Host "Checking bucket $Bucket in $Region"
& aws @awsGlobalArguments s3api head-bucket --bucket $Bucket 2>$null
$bucketExists = $LASTEXITCODE -eq 0

if (-not $bucketExists) {
  Write-Host "Creating bucket $Bucket"
  if ($Region -eq 'us-east-1') {
    Invoke-Aws s3api create-bucket --bucket $Bucket
  } else {
    Invoke-Aws s3api create-bucket --bucket $Bucket --create-bucket-configuration "LocationConstraint=$Region"
  }
} else {
  Write-Host "Bucket already exists and is accessible. It will not be replaced."
}

$encryptionConfigurationPath = Join-Path $PSScriptRoot 'config\s3-encryption.json'
$encryptionConfigurationUri = "file://$($encryptionConfigurationPath.Replace('\', '/'))"

Write-Host 'Enabling all S3 Block Public Access settings'
Invoke-Aws s3api put-public-access-block --bucket $Bucket --public-access-block-configuration `
  'BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true'

Write-Host 'Enforcing bucket-owner object ownership'
Invoke-Aws s3api put-bucket-ownership-controls --bucket $Bucket --ownership-controls `
  'Rules=[{ObjectOwnership=BucketOwnerEnforced}]'

Write-Host 'Applying default AES256 server-side encryption'
Invoke-Aws s3api put-bucket-encryption --bucket $Bucket --server-side-encryption-configuration $encryptionConfigurationUri

Write-Host 'Enabling bucket versioning'
Invoke-Aws s3api put-bucket-versioning --bucket $Bucket --versioning-configuration 'Status=Enabled'

Write-Host 'Verifying bucket configuration'
Invoke-Aws s3api get-public-access-block --bucket $Bucket
Invoke-Aws s3api get-bucket-ownership-controls --bucket $Bucket
Invoke-Aws s3api get-bucket-encryption --bucket $Bucket
Invoke-Aws s3api get-bucket-versioning --bucket $Bucket

Write-Host "Bucket provisioning completed for $Bucket."
