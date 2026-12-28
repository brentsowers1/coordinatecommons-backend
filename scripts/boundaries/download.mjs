// Downloads the pinned source of every built category into
// generated/boundaries/sources/ and checks its checksum. Files already present
// are only checked.
import { createWriteStream, promises as fs } from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { categories, sources } from './config.mjs';
import { fileExists, sourceDirectory } from './lib.mjs';
import { verifiedSourcePath } from './sources.mjs';

async function download(source) {
  const filePath = path.join(sourceDirectory, source.file);
  if ((await fileExists(filePath)) || source.manualDownload) {
    return;
  }
  console.log(`Downloading ${source.url}`);
  const response = await fetch(source.url, { redirect: 'error' });
  if (!response.ok || !response.body) {
    throw new Error(`Download of ${source.url} failed with HTTP ${response.status}.`);
  }
  await fs.mkdir(sourceDirectory, { recursive: true });
  const partialPath = `${filePath}.partial`;
  await pipeline(response.body, createWriteStream(partialPath));
  await fs.rename(partialPath, filePath);
}

async function main() {
  const problems = [];
  for (const name of new Set(categories.map(({ source }) => source))) {
    await download(sources[name]);
    await verifiedSourcePath(name).then(
      (filePath) => console.log(`OK ${filePath}`),
      (error) => problems.push(error.message)
    );
  }
  if (problems.length > 0) {
    throw new Error(problems.join('\n'));
  }
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
