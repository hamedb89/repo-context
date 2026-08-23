import { execFileSync } from 'node:child_process';

const packageDirectory = 'packages/repo-context';
const output = execFileSync('npm', ['pack', '--dry-run', '--json'], {
  cwd: packageDirectory,
  encoding: 'utf8',
});
const [pack] = JSON.parse(output);
if (pack.name !== '@hamedb89/repo-context') {
  throw new Error(`Unexpected package name: ${pack.name}`);
}
if (!pack.files.some(({ path }) => path === 'src/index.js')) {
  throw new Error('Public core entry point is missing from npm package contents.');
}
if (pack.files.some(({ path }) => path === 'bin/repo-context.js')) {
  throw new Error('Private CLI must not be included in the public package.');
}
console.log(`Validated ${pack.name}@${pack.version} (${pack.entryCount} files)`);
