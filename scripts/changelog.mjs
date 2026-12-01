#!/usr/bin/env node
/**
 * Rewrite addon/CHANGELOG.md from the commit history.
 *
 * Home Assistant shows an add-on's CHANGELOG.md in the update dialog, so this
 * is the only place a user finds out what an update does before taking it.
 * Writing it by hand means forgetting it, so the release job regenerates it
 * from what actually landed.
 *
 * A change belongs to the version its own commit declared in package.json,
 * not to the Release commit that follows it: the manifest is only advanced
 * once both images are built, which happens after the work landed, so
 * grouping by Release commits would put every change one version too late.
 *
 * Regenerating the whole file rather than prepending to it keeps the result
 * the same however often it runs — history does not change, so neither do the
 * old entries.
 */
import { execSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'addon', 'CHANGELOG.md');

const git = (args) => execSync(`git ${args}`, { cwd: ROOT, encoding: 'utf8', maxBuffer: 32 << 20 });

const commits = git('log --no-merges --format=%H%x1f%s')
  .split('\n')
  .filter(Boolean)
  .map((line) => {
    const [hash, subject] = line.split('\x1f');
    return { hash, subject };
  })
  // The release job's own commits, which describe no change.
  .filter((commit) => !/^Release \S+ \[skip ci\]$/.test(commit.subject));

const order = [];
const byVersion = new Map();

for (const commit of commits) {
  let version;
  try {
    version = JSON.parse(git(`show ${commit.hash}:package.json`)).version;
  } catch {
    // Before package.json existed, or a commit that did not include it.
    continue;
  }
  if (!byVersion.has(version)) {
    byVersion.set(version, []);
    order.push(version);
  }
  byVersion.get(version).push(commit.subject);
}

const lines = [
  '# Changelog',
  '',
  'What changed in each version, newest first. Home Assistant shows the entry',
  'for a version in its update dialog, so this is what there is to read before',
  'taking an update.',
  '',
  'Entries before 1.2.0 were written back from the commit history rather than',
  'at the time.',
  '',
];

for (const version of order) {
  lines.push(`## ${version}`, '');
  for (const subject of byVersion.get(version)) lines.push(`- ${subject}`);
  lines.push('');
}

writeFileSync(OUT, lines.join('\n'), 'utf8');
console.log(`wrote ${path.relative(ROOT, OUT)}: ${order.length} version(s)`);
