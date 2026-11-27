import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import {
  fileExists,
  parseArguments,
  pathsForVintage,
  requiredArgument,
  resolveSource,
} from './lib.mjs';

const scriptDirectory = path.dirname(fileURLToPath(import.meta.url));

function run(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      stdio: options.capture ? ['ignore', 'pipe', 'pipe'] : 'inherit',
      shell: process.platform === 'win32',
    });

    let stdout = '';
    let stderr = '';
    if (options.capture) {
      child.stdout.on('data', (chunk) => {
        stdout += chunk;
      });
      child.stderr.on('data', (chunk) => {
        stderr += chunk;
      });
    }

    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) {
        resolve({ stdout, stderr });
      } else {
        const error = new Error(`${command} exited with code ${code}.`);
        error.stdout = stdout;
        error.stderr = stderr;
        reject(error);
      }
    });
  });
}

function awsArguments(argumentsByName) {
  const argumentsForAws = [];
  const profile = argumentsByName.get('profile');
  const region = argumentsByName.get('region');
  if (profile && profile !== true) {
    argumentsForAws.push('--profile', profile);
  }
  if (region && region !== true) {
    argumentsForAws.push('--region', region);
  }
  return argumentsForAws;
}

async function remoteManifestExists(bucket, key, awsOptions) {
  try {
    await run('aws', [...awsOptions, 's3api', 'head-object', '--bucket', bucket, '--key', key], {
      capture: true,
    });
    return true;
  } catch (error) {
    const output = `${error.stdout || ''}\n${error.stderr || ''}`;
    if (/\b(404|Not Found|NoSuchKey)\b/i.test(output)) {
      return false;
    }
    throw new Error(`Could not determine whether s3://${bucket}/${key} exists. ${output.trim()}`);
  }
}

async function main() {
  const argumentsByName = parseArguments(process.argv.slice(2));
  const vintage = requiredArgument(argumentsByName, 'vintage');
  const bucket = requiredArgument(argumentsByName, 'bucket');
  const dryRun = argumentsByName.get('dry-run') === true;
  const skipValidation = argumentsByName.get('skip-validation') === true;
  const source = resolveSource(vintage);
  const paths = pathsForVintage(vintage);
  const awsOptions = awsArguments(argumentsByName);

  if (!(await fileExists(paths.manifestPath)) || !(await fileExists(paths.catalogPath))) {
    throw new Error(
      `Missing generated artifacts. Run the download and build scripts for vintage ${vintage} first.`
    );
  }

  if (!skipValidation) {
    await run(process.execPath, [
      path.join(scriptDirectory, 'validate-county-tiles.mjs'),
      '--vintage',
      vintage,
    ]);
  }

  const prefix = `us-county/${source.sourceVintage}`;
  const manifestKey = `${prefix}/manifest.json`;
  if (!dryRun && (await remoteManifestExists(bucket, manifestKey, awsOptions))) {
    throw new Error(
      `Refusing to overwrite existing vintage at s3://${bucket}/${prefix}/. ` +
        'Publish a new vintage prefix instead.'
    );
  }

  const dryRunArguments = dryRun ? ['--dryrun'] : [];
  const destination = `s3://${bucket}/${prefix}`;

  console.log(`${dryRun ? 'Dry-run: ' : ''}Publishing to ${destination}/`);

  await run('aws', [
    ...awsOptions,
    's3',
    'sync',
    paths.tileDirectory,
    `${destination}/tiles`,
    '--exclude',
    '*',
    '--include',
    '*.geojson.gz',
    '--content-type',
    'application/geo+json',
    '--content-encoding',
    'gzip',
    '--cache-control',
    'public, max-age=31536000, immutable',
    ...dryRunArguments,
  ]);

  await run('aws', [
    ...awsOptions,
    's3',
    'cp',
    paths.catalogPath,
    `${destination}/catalog.json.gz`,
    '--content-type',
    'application/json',
    '--content-encoding',
    'gzip',
    '--cache-control',
    'public, max-age=31536000, immutable',
    ...dryRunArguments,
  ]);

  // Publish the manifest last. A later Lambda configuration change can use
  // this file as the signal that a complete vintage is available.
  await run('aws', [
    ...awsOptions,
    's3',
    'cp',
    paths.manifestPath,
    `${destination}/manifest.json`,
    '--content-type',
    'application/json',
    '--cache-control',
    'no-cache',
    ...dryRunArguments,
  ]);

  console.log(`${dryRun ? 'Dry-run completed' : 'Published'} ${destination}/`);
}

main().catch((error) => {
  console.error(error.stack || error.message);
  process.exitCode = 1;
});
