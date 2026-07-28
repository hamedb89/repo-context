import { execFile } from 'node:child_process'
import { appendFile, mkdir, readFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { promisify } from 'node:util'

import { estimateTextTokens } from './output.js'

const execFileAsync = promisify(execFile)

const searchProfile = (context) =>
  context.config.search.profiles[context.config.usage.baselineProfile]
  ?? context.config.search.profiles.default

export const measureRepositorySavings = async (context, receipt) => {
  const profile = searchProfile(context)
  const ignoredPaths = [...new Set([
    ...context.config.source.ignoredPaths,
    ...(profile.ignoredPaths ?? []),
  ])]
  const args = [
    '--files',
    ...ignoredPaths.flatMap((path) => ['-g', `!${path}`, '-g', `!${path}/**`]),
    ...(profile.include ?? []).flatMap((glob) => ['-g', glob]),
    ...(profile.exclude ?? []).flatMap((glob) => ['-g', `!${glob}`]),
    ...(profile.roots ?? context.config.commands.fallbackSearchRoots),
  ]
  let paths = []
  try {
    const { stdout } = await execFileAsync('rg', args, {
      cwd: context.rootDirectory,
      maxBuffer: 20 * 1024 * 1024,
    })
    paths = stdout.split('\n').filter(Boolean)
  } catch {
    return {
      baseline: 'configured-search-roots-v1',
      available: false,
      reason: 'ripgrep could not enumerate configured search roots',
    }
  }
  let bytes = 0
  for (const path of paths) {
    try {
      bytes += (await readFile(resolve(context.rootDirectory, path))).byteLength
    } catch {
      // Files that disappear during measurement do not invalidate the receipt.
    }
  }
  const estimatedRepositoryTokens = Math.ceil(bytes / 4)
  const estimatedCoreReceiptTokens = estimateTextTokens(JSON.stringify(receipt))
  return {
    baseline: 'configured-search-roots-v1',
    available: true,
    profile: context.config.usage.baselineProfile,
    filesMeasured: paths.length,
    estimatedRepositoryTokens,
    estimatedCoreReceiptTokens,
    estimatedTokensSaved: Math.max(estimatedRepositoryTokens - estimatedCoreReceiptTokens, 0),
    exact: false,
  }
}

export const recordRepositorySavings = async (context, entry) => {
  const path = resolve(context.rootDirectory, context.config.usage.artifactPath)
  await mkdir(dirname(path), { recursive: true })
  await appendFile(path, `${JSON.stringify({
    recordedAt: new Date().toISOString(),
    ...entry,
  })}\n`)
  return path
}
