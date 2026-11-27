npm# US County Boundary Backend Runbook

This runbook covers the backend-only work for US county boundaries. Complete the data build, S3 upload, Lambda deployment, API Gateway route, CORS, throttling, and WAF configuration before beginning frontend work.

The repository does not yet use SAM or CloudFormation. The commands below make data operations repeatable, while the API Gateway/Lambda/WAF wiring remains a documented manual AWS Console operation.

## What this deploys

- A private, versioned S3 boundary-data bucket.
- One versioned Census-derived county dataset under `us-county/<vintage>/`.
- The `GetCountyBoundaries` Lambda, which reads only that S3 prefix.
- A public `GET /county-boundaries` API route with strict browser-origin checks and bounded requests.

It does **not** deploy frontend code. It also does not give the browser direct access to S3.

## Prerequisites

- Node.js 24, matching the backend's Lambda runtime.
- AWS CLI v2 authenticated to the intended Coordinate Commons AWS account.
- Permission to configure the bucket, Lambda, API Gateway, IAM role, and regional AWS WAF Web ACL.
- At least 4 GB of free memory available to Node while building the national topology.
- Several hundred MB of local disk space for the 80 MB Census archive, extracted shapefile, intermediate topology, and generated artifacts.

From the backend workspace:

```powershell
cd C:\Code\coordinatecommons-backend
npm ci
```

## 1. Verify and configure the bucket

The bucket `coordinatecommons-boundaries` has already been created. Run the provisioning script once to apply and verify its required settings.

```powershell
npm run counties:provision-bucket -- -Region <your-aws-region>
```

Use `-Profile <profile-name>` when required:

```powershell
npm run counties:provision-bucket -- -Region <your-aws-region> -Profile <profile-name>
```

The script is idempotent. It does not delete or replace an accessible bucket. It configures:

- Block Public Access for all four settings.
- Bucket-owner-enforced object ownership.
- Default `AES256` server-side encryption.
- Bucket versioning.

The encryption configuration is passed from `scripts/counties/config/s3-encryption.json`, avoiding the PowerShell JSON-quoting issue that can occur with an inline AWS CLI argument.

## 2. Download, build, and validate a Census vintage

The initial supported source is the 2026 Census TIGER/Line county archive.

```powershell
npm run counties:download -- --vintage 2026
npm run counties:build -- --vintage 2026
npm run counties:validate -- --vintage 2026
```

Generated source files and artifacts are written under:

```text
C:\Code\coordinatecommons-backend\generated\county-boundaries\2026\
```

That directory is ignored by Git.

The validator checks:

- the source archive checksum recorded in the manifest;
- the 50-state plus DC geography scope and expected county count;
- GEOID, name, state-FIPS, and geometry basics;
- all counties represented in every quality bucket;
- duplicate GEOIDs within a tile;
- generated artifact byte totals and catalog checksum;
- uncompressed tile size limits.

The build fails if the source count differs from 3,144 unless `--allow-count-change` is supplied. Use that override only after investigating an intentional Census geography change and updating the design expectations.

## 3. Review the generated manifest

Review this file before publishing:

```text
generated\county-boundaries\2026\artifacts\manifest.json
```

Confirm at least:

- `placeCategory` is `us-county`.
- `vintage` is `2026-01-01`.
- `countyCount` is expected.
- `sourceUrl` and checksum identify the downloaded archive.
- every quality bucket has a non-zero tile-object count.

## 4. Dry-run and publish the dataset

First run the upload as a dry run:

```powershell
npm run counties:publish -- --vintage 2026 --bucket coordinatecommons-boundaries --region <your-aws-region> --dry-run
```

Then publish:

```powershell
npm run counties:publish -- --vintage 2026 --bucket coordinatecommons-boundaries --region <your-aws-region>
```

The publisher runs validation by default. It uploads these objects:

```text
s3://coordinatecommons-boundaries/us-county/2026-01-01/
  manifest.json
  catalog.json.gz
  tiles/quality-*/z*/x*/y*.geojson.gz
```

The script refuses to overwrite an existing `manifest.json` at the target vintage prefix. It does not delete old S3 prefixes. Publish a new vintage when updating the data.

## 5. Create and configure the Lambda

Create a new Lambda named `GetCountyBoundaries` in the same AWS region as the existing Coordinate Commons API.

Recommended initial settings:

| Setting | Value |
| --- | --- |
| Runtime | Node.js 24.x |
| Handler | `index.handler` |
| Memory | 1,024 MB |
| Timeout | 10 seconds |
| Architecture | Match the existing Lambda architecture |
| VPC | None, unless a suitable S3 endpoint is configured |

Copy the contents of this repository file into the Lambda editor:

```text
lambdas\GetCountyBoundaries\index.js
```

The existing backend Lambdas use the AWS SDK v3 supplied by the Lambda runtime. The county Lambda follows that same convention and does not require uploading `node_modules`.

### Lambda environment variables

Set these values:

| Name | Value |
| --- | --- |
| `BOUNDARY_BUCKET` | `coordinatecommons-boundaries` |
| `BOUNDARY_PREFIX` | `us-county/2026-01-01` |
| `ALLOWED_ORIGINS` | `https://coordinatecommons.com,https://www.coordinatecommons.com,http://localhost:5173,http://127.0.0.1:5173` |
| `MAX_TILE_OBJECTS` | `32` |
| `MAX_RESPONSE_BYTES` | `1500000` |
| `MANIFEST_CACHE_TTL_MS` | `300000` |
| `TILE_CACHE_ENTRIES` | `64` |
| `MAX_LONGITUDE_SPAN` | `90` |
| `MAX_LATITUDE_SPAN` | `60` |

Do not set Census URLs, arbitrary S3 keys, AWS credentials, or a browser API key as environment variables.

### Lambda IAM policy

Attach a least-privilege policy to the Lambda execution role. Replace the bucket name only if the final name differs.

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "ReadCountyBoundaryObjects",
      "Effect": "Allow",
      "Action": "s3:GetObject",
      "Resource": "arn:aws:s3:::coordinatecommons-boundaries/us-county/*"
    }
  ]
}
```

The implementation computes exact object keys from the configured manifest and does not call `ListObjects`, so `s3:ListBucket` is not required.

## 6. Add the API Gateway route

In the existing Coordinate Commons API Gateway:

1. Add the resource `/county-boundaries`.
2. Add `GET` with Lambda proxy integration to `GetCountyBoundaries`.
3. Do **not** attach a Cognito authorizer to this route. It supports signed-out public shared county maps.
4. Add `OPTIONS` with Lambda proxy integration to the same Lambda, or configure an equivalent mocked preflight response with the exact same allowed origins and headers.
5. Enable API response compression with a minimum size of `1024` bytes when the selected API Gateway API type supports it.
6. Deploy to the appropriate stage.

The Lambda itself enforces the allowed `Origin` list for both `GET` and `OPTIONS` requests. API Gateway CORS configuration must match it exactly:

| CORS setting | Value |
| --- | --- |
| Allowed origins | The four `ALLOWED_ORIGINS` values above, never `*` |
| Allowed methods | `GET,OPTIONS` |
| Allowed headers | `Content-Type` |
| Credentials | Disabled |

### API Gateway throttling

Set initial stage or route throttling:

| Setting | Initial value |
| --- | ---: |
| Steady rate | 10 requests per second |
| Burst | 20 requests |

The frontend will debounce map movement and cache buffered map areas. These limits are intended as protection from loops and abusive traffic, not normal map navigation.

## 7. Add AWS WAF protection

Create or update a **regional** Web ACL and associate it with the API Gateway stage.

Add a rate-based rule with these initial values:

| Setting | Value |
| --- | ---: |
| Aggregate key | Source IP address |
| Limit | 300 requests |
| Evaluation window | 5 minutes |
| Action | Block |

Keep AWS WAF managed rules optional until real traffic indicates they are useful. The custom rate rule is the required first protection.

## 8. Test the API before frontend integration

After the S3 dataset is published and the Lambda/API Gateway are deployed, call the endpoint with an approved browser origin:

```powershell
curl.exe -i `
  "https://<api-host>/<stage>/county-boundaries?west=-123&south=37&east=-122&north=38&zoom=5" `
  -H "Origin: https://www.coordinatecommons.com"
```

Expected result:

- HTTP `200`.
- `Content-Type: application/geo+json`.
- `Access-Control-Allow-Origin: https://www.coordinatecommons.com`.
- A GeoJSON `FeatureCollection` with `metadata.vintage` and `metadata.qualityBucket`.

Repeat without the `Origin` header. Expected result: HTTP `403`.

Check these error paths too:

| Test | Expected result |
| --- | --- |
| `zoom=4` | `422` and a zoom-in message |
| invalid latitude/longitude | `400` |
| map extent wider than 90 degrees | `422` |
| unapproved `Origin` | `403` |
| `POST` | `405` |

## Security note

CORS and a Lambda origin allow-list prevent ordinary browser JavaScript on other origins from reading the response. They do **not** prove a caller is Coordinate Commons: a non-browser caller can forge an `Origin` header. The real protections are the private S3 bucket, strict endpoint shape, bounded work, API Gateway throttle, and WAF rate limit.

Do not expose the S3 bucket, add a client-side API key, or use `Access-Control-Allow-Origin: *`.

## Operational rollback

- To roll back a data vintage, change `BOUNDARY_PREFIX` on the Lambda to the prior complete vintage prefix and deploy the environment change.
- To halt county boundary access, disable the API Gateway route or set its throttle to zero while diagnosing an issue.
- Never delete a published vintage until a replacement has been validated in production and normal rollback retention has passed.

## Handoff to frontend work

Before frontend implementation begins, confirm all of the following:

- [ ] `npm run counties:validate -- --vintage 2026` passes.
- [ ] Dataset is published to `s3://coordinatecommons-boundaries/us-county/2026-01-01/`.
- [ ] Lambda returns approved-origin requests and rejects missing/unapproved origins.
- [ ] The S3 bucket stays private.
- [ ] API Gateway throttling is configured.
- [ ] A regional WAF rate rule is attached and active.
- [ ] The endpoint is tested against the deployed API URL.

The frontend can then add the `us-county` category, dynamic viewport fetcher, Google Maps Data-layer overlay, category-aware summaries, and public shared county-map rendering.
