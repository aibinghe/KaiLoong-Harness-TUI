import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const tuiRoot = resolve(__dirname, '..')
const kaiLoongOsRoot = resolve(tuiRoot, '..', 'KaiLoongOs')
const releaseOutDir = resolve(tuiRoot, 'dist-release')
const stageDir = join(releaseOutDir, 'fluxagent-tui')

function copyFilteredDist(srcDir, destDir) {
  mkdirSync(destDir, { recursive: true })
  for (const entry of readdirSync(srcDir, { withFileTypes: true })) {
    const srcPath = join(srcDir, entry.name)
    const destPath = join(destDir, entry.name)
    if (entry.isDirectory()) {
      copyFilteredDist(srcPath, destPath)
      continue
    }
    if (entry.name.endsWith('.d.ts') || entry.name.endsWith('.d.ts.map') || entry.name.endsWith('.js.map') || entry.name.endsWith('.mjs.map')) {
      continue
    }
    cpSync(srcPath, destPath)
  }
}

const tuiPkg = JSON.parse(readFileSync(join(tuiRoot, 'package.json'), 'utf8'))
const scratch = mkdtempSync(join(tmpdir(), 'kailoong-release-'))
process.on('exit', () => rmSync(scratch, { recursive: true, force: true }))
const git = (...args) => execFileSync('git', args, {
  cwd: kaiLoongOsRoot, env: { ...process.env, GIT_INDEX_FILE: join(scratch, 'index') },
}).toString().trim()
const pin = tuiPkg.kaiLoongOsRevision
if (!/^[a-f0-9]{40}$/.test(pin)) throw new Error('Invalid KaiLoongOs pin')
// Compare even files added or removed in the pinned tree, without touching
// the developer's index. A build from another source tree cannot use this pin.
function verifySources() {
  git('read-tree', pin)
  git('diff', '--quiet', pin, '--')
  if (git('ls-files', '--others', '--exclude-standard')) throw new Error('Unpinned KaiLoongOs files')
}
function digestTree(root) {
  const hash = createHash('sha256')
  for (const name of readdirSync(root, { recursive: true }).sort()) {
    const path = join(root, name)
    if (statSync(path).isFile()) hash.update(JSON.stringify([name, createHash('sha256').update(readFileSync(path)).digest('hex')]))
  }
  return hash.digest('hex')
}
const run = (args, cwd = tuiRoot) => execFileSync(process.execPath, [process.env.npm_execpath, ...args], { cwd, stdio: 'inherit' })
rmSync(releaseOutDir, { recursive: true, force: true })
verifySources()
run(['run', 'build:core'])
run(['run', 'type-check'])
run(['test'])
run(['run', 'build'])
mkdirSync(stageDir, { recursive: true })

// 1. Copy prebuilt TUI bundle + runtime support scripts + legal docs
copyFilteredDist(join(tuiRoot, 'dist'), join(stageDir, 'dist'))
mkdirSync(join(stageDir, 'scripts'), { recursive: true })
cpSync(
  join(tuiRoot, 'scripts', 'fix-node-pty-permissions.mjs'),
  join(stageDir, 'scripts', 'fix-node-pty-permissions.mjs'),
)
for (const doc of ['LICENSE', 'NOTICE', 'README.md']) {
  if (existsSync(join(tuiRoot, doc))) {
    cpSync(join(tuiRoot, doc), join(stageDir, doc))
  }
}

// 2. Vendor all 9 prebuilt @kailoongos/* runtime packages (runtime JS + assets only)
const fluxPackagesDir = join(kaiLoongOsRoot, 'packages')
const vendorFluxDir = join(stageDir, 'vendor', 'kailoongos')
mkdirSync(vendorFluxDir, { recursive: true })

const pkgDirs = readdirSync(fluxPackagesDir).filter(name =>
  statSync(join(fluxPackagesDir, name)).isDirectory()
  && existsSync(join(fluxPackagesDir, name, 'package.json')),
)

const fluxDepsForRoot = {}
for (const dirName of pkgDirs.sort()) {
  const srcPkgDir = join(fluxPackagesDir, dirName)
  const destPkgDir = join(vendorFluxDir, dirName)
  mkdirSync(destPkgDir, { recursive: true })

  const rawPkg = JSON.parse(readFileSync(join(srcPkgDir, 'package.json'), 'utf8'))
  const rewrittenDeps = {}
  for (const [depName, depVer] of Object.entries(rawPkg.dependencies ?? {})) {
    if (depName.startsWith('@kailoongos/')) {
      const sibling = depName.slice('@kailoongos/'.length)
      rewrittenDeps[depName] = `file:../${sibling}`
    } else {
      rewrittenDeps[depName] = depVer
    }
  }

  const cleanSubPkg = {
    name: rawPkg.name,
    version: rawPkg.version,
    description: rawPkg.description,
    type: rawPkg.type,
    license: rawPkg.license,
    sideEffects: rawPkg.sideEffects ?? false,
    exports: rawPkg.exports,
    engines: rawPkg.engines,
    ...(Object.keys(rewrittenDeps).length > 0 ? { dependencies: rewrittenDeps } : {}),
  }
  writeFileSync(join(destPkgDir, 'package.json'), `${JSON.stringify(cleanSubPkg, null, 2)}\n`, 'utf8')
  copyFilteredDist(join(srcPkgDir, 'dist'), join(destPkgDir, 'dist'))
  fluxDepsForRoot[rawPkg.name] = `file:./vendor/kailoongos/${dirName}`
}

// 3. Emit a standalone runtime package.
const runtimeDeps = { ...fluxDepsForRoot }
for (const [depName, depVer] of Object.entries(tuiPkg.dependencies ?? {})) {
  if (!depName.startsWith('@kailoongos/')) {
    runtimeDeps[depName] = depVer
  }
}

const releasePkg = {
  name: 'kailoong-harness',
  version: tuiPkg.version,
  private: true,
  type: 'module',
  description: tuiPkg.description,
  author: tuiPkg.author,
  license: tuiPkg.license,
  repository: tuiPkg.repository,
  bin: tuiPkg.bin,
  kaiLoongOsVersion: tuiPkg.kaiLoongOsVersion,
  kaiLoongOsRevision: pin,
  kaiLoongOsTree: git('rev-parse', pin + '^{tree}'),
  vendorSha256: digestTree(vendorFluxDir),
  cliSha256: createHash('sha256').update(readFileSync(join(stageDir, 'dist/cli.mjs'))).digest('hex'),
  scripts: {
    postinstall: 'node scripts/fix-node-pty-permissions.mjs',
  },
  dependencies: runtimeDeps,
  optionalDependencies: tuiPkg.optionalDependencies ?? {},
  allowScripts: { 'node-pty@1.1.0': tuiPkg.allowScripts['node-pty@1.1.0'] },
  engines: tuiPkg.engines,
}
writeFileSync(join(stageDir, 'package.json'), `${JSON.stringify(releasePkg, null, 2)}\n`, 'utf8')

// 4. Test the actual archive before publishing the release names.
const tarballName = 'fluxagent-tui.tar.gz'
const versionedTarballName = `fluxagent-tui-v${tuiPkg.version}.tar.gz`
const tarballPath = join(releaseOutDir, tarballName)
const versionedTarballPath = join(releaseOutDir, versionedTarballName)

const candidate = join(releaseOutDir, '.candidate')
execFileSync('tar', ['-czf', candidate, '-C', releaseOutDir, 'fluxagent-tui'], {
  stdio: 'inherit',
  env: { ...process.env, COPYFILE_DISABLE: '1' },
})
execFileSync('tar', ['-xzf', candidate, '-C', scratch])
const extracted = join(scratch, 'fluxagent-tui')
run(['install', '--prefer-offline', '--no-audit', '--no-fund'], extracted)
const binary = join(extracted, 'dist/cli.mjs')
if (digestTree(join(extracted, 'vendor/kailoongos')) !== releasePkg.vendorSha256
  || createHash('sha256').update(readFileSync(binary)).digest('hex') !== releasePkg.cliSha256) {
  throw new Error('Extracted release content differs from staged build')
}
execFileSync(process.execPath, [binary, '--help'], { cwd: extracted, timeout: 15000 })
for (const script of ['pty-smoke.ts', 'pty-recovery-smoke.ts']) {
  execFileSync(process.execPath, ['--import', 'tsx', join(tuiRoot, 'scripts', script)], {
    cwd: tuiRoot, stdio: 'inherit', timeout: 180000, env: { ...process.env, KAILOONG_TEST_CLI: binary },
  })
}
verifySources()
renameSync(candidate, tarballPath)
cpSync(tarballPath, versionedTarballPath)

const sha256 = filePath => createHash('sha256').update(readFileSync(filePath)).digest('hex')
const sums = [
  `${sha256(tarballPath)}  ${tarballName}`,
  `${sha256(versionedTarballPath)}  ${versionedTarballName}`,
].join('\n') + '\n'
writeFileSync(join(releaseOutDir, 'SHA256SUMS.txt'), sums, 'utf8')

const sizeKb = (statSync(tarballPath).size / 1024).toFixed(1)
console.log(`Packaged ${tarballName} (${sizeKb} KiB) + SHA256SUMS.txt in ${releaseOutDir}`)
