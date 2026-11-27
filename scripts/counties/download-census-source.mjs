import { createWriteStream } from 'node:fs';
import { promises as fs } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import {
  ensureDirectory,
  fileExists,
  parseArguments,
  pathsForVintage,
  requiredArgument,
  resolveSource,
  sha256File,
  writeJson,
} from './lib.mjs';

async function download(vintage, force) {
  const source = resolveSource(vintage);
  const paths = pathsForVintage(vintage);
  await ensureDirectory(paths.sourceDirectory);

  if ((await fileExists(paths.archivePath)) && !force) {
    console.log(`Using existing source archive: ${paths.archivePath}`);
  } else {
    console.log(`Downloading ${source.sourceUrl}`);
    const response = await fetch(source.sourceUrl, { redirect: 'error' });
    if (!response.ok || !response.body) {
      throw new Error(`Census source download failed with HTTP ${response.status}.`);
    }

    const temporaryPath = `${paths.archivePath}.partial`;
    await fs.rm(temporaryPath, { force: true });
    await pipeline(response.body, createWriteStream(temporaryPath));
    await fs.rename(temporaryPath, paths.archivePath);
  }

  const stat = await fs.stat(paths.archivePath);
  if (stat.size === 0) {
    throw new Error(`Downloaded source archive is empty: ${paths.archivePath}`);
  }

  const sourceReceipt = {
    vintage,
    sourceVintage: source.sourceVintage,
    sourceUrl: source.sourceUrl,
    archiveName: source.archiveName,
    downloadedAt: new Date().toISOString(),
    byteLength: stat.size,
    sha256: await sha256File(paths.archivePath),
  };
  await writeJson(`${paths.archivePath}.receipt.json`, sourceReceipt);

  console.log(`Downloaded ${stat.size.toLocaleString()} bytes.`);
  console.log(`SHA-256: ${sourceReceipt.sha256}`);
  console.log(`Receipt: ${paths.archivePath}.receipt.json`);
}

async function main() {
  const argumentsByName = parseArguments(process.argv.slice(2));
  const vintage = requiredArgument(argumentsByName, 'vintage');
  await download(vintage, argumentsByName.get('force') === true);
}

main().catch((error) => {
  console.error(error.stack || error.message);
  process.exitCode = 1;
});
