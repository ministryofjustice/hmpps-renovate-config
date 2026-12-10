import { readFile } from 'node:fs/promises'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { applyPackageRules } from '/usr/local/renovate/dist/util/package-rules/index.js'
import { extractPackageJson } from '/usr/local/renovate/dist/modules/manager/npm/extract/common/package-file.js'
import { extractPackageFile as extractNvm } from '/usr/local/renovate/dist/modules/manager/nvm/extract.js'
import { extractPackageFile as extractDocker } from '/usr/local/renovate/dist/modules/manager/dockerfile/extract.js'
import { getConfig } from '/usr/local/renovate/dist/config/defaults.js'
import { generateBranchName } from '/usr/local/renovate/dist/workers/repository/updates/branch-name.js'

const node = JSON.parse(await readFile('helpers/node.json', 'utf8'))
const docker = JSON.parse(await readFile('helpers/docker.json', 'utf8'))
const packageRules = [...docker.packageRules, ...node.packageRules]
const evaluate = dependency => applyPackageRules({ ...dependency, packageRules }, 'update-type')

test('separately groups major and non-major npm dependencies and applies the release cooldown', async () => {
  const dependency = { manager: 'npm', datasource: 'npm', depType: 'dependencies', packageName: 'express' }
  const minor = await evaluate({ ...dependency, updateType: 'minor' })
  const major = await evaluate({ ...dependency, updateType: 'major' })
  assert.equal(minor.groupSlug, 'npm-non-major')
  assert.equal(minor.minimumReleaseAge, '7 days')
  assert.equal(major.groupSlug, 'npm-major')
  assert.equal(major.automerge, false)
  assert.equal(major.minimumReleaseAge, '7 days')
})

test('enables Node and npm engines and groups non-major Node runtime updates', async () => {
  const engine = { manager: 'npm', depType: 'engines', datasource: 'node-version', packageName: 'node' }
  const minor = await evaluate({ ...engine, enabled: false, updateType: 'minor' })
  const major = await evaluate({ ...engine, enabled: false, updateType: 'major' })
  const nvm = await evaluate({ manager: 'nvm', datasource: 'node-version', packageName: 'node', updateType: 'patch' })
  const npm = await evaluate({ manager: 'npm', depType: 'engines', datasource: 'npm', packageName: 'npm' })
  const other = await evaluate({ ...engine, packageName: 'other', enabled: false })
  assert.equal(minor.enabled, true)
  assert.equal(minor.groupSlug, 'nodejs-runtime')
  assert.equal(nvm.groupSlug, minor.groupSlug)
  assert.equal(major.groupSlug, 'nodejs-runtime')
  assert.equal(major.separateMultipleMajor, true)
  assert.equal(npm.enabled, true)
  assert.equal(other.enabled, false)
})

test('groups common updates into distinct branches and separates runtime major targets', async () => {
  const branch = async dep => {
    const config = await evaluate({ ...getConfig(), ...dep })
    generateBranchName(config)
    return config.branchName
  }
  const dependency = { manager: 'npm', datasource: 'npm' }
  const npmNonMajor = await Promise.all([
    branch({ ...dependency, depType: 'dependencies', depName: 'express', packageName: 'express', updateType: 'minor' }),
    branch({ ...dependency, depType: 'overrides', depName: 'debug', packageName: 'debug', updateType: 'patch' }),
    branch({ ...dependency, depType: 'pnpm.catalog.shared', depName: 'jest', packageName: 'jest', updateType: 'pin' }),
  ])
  const npmMajor = await Promise.all([
    branch({ ...dependency, depType: 'dependencies', depName: 'express', packageName: 'express', updateType: 'major', newMajor: 5 }),
    branch({ ...dependency, depType: 'devDependencies', depName: 'jest', packageName: 'jest', updateType: 'major', newMajor: 30 }),
  ])
  const runtime = { datasource: 'node-version', depName: 'node', packageName: 'node', updateType: 'major' }
  const engine = await branch({ ...runtime, manager: 'npm', depType: 'engines', newMajor: 26 })
  const nvm = await branch({ ...runtime, manager: 'nvm', newMajor: 26 })
  const otherMajor = await branch({ ...runtime, manager: 'nvm', newMajor: 24 })
  const npmEngine = await branch({ ...dependency, depType: 'engines', depName: 'npm', packageName: 'npm', updateType: 'minor' })
  const npmManager = await branch({ ...dependency, depType: 'packageManager', depName: 'npm', packageName: 'npm', updateType: 'patch' })
  assert.equal(new Set(npmNonMajor).size, 1)
  assert.equal(new Set(npmMajor).size, 1)
  assert.notEqual(npmMajor[0], npmNonMajor[0])
  assert.equal(engine, nvm)
  assert.notEqual(engine, otherMajor)
  assert.equal(npmEngine, npmManager)
})

test('pins Node images without overriding shared Docker grouping or replacements', async () => {
  const image = {
    manager: 'dockerfile',
    datasource: 'docker',
    packageName: 'ghcr.io/ministryofjustice/hmpps-node',
    currentValue: '24-alpine',
  }
  const update = await evaluate({ ...image, updateType: 'minor' })
  const replacement = await evaluate({ ...image, updateType: 'replacement' })
  const other = await evaluate({ ...image, packageName: 'postgres', updateType: 'minor' })
  const similar = await evaluate({ ...image, packageName: 'node-exporter', updateType: 'minor' })
  assert.equal(update.pinDigests, true)
  assert.equal(update.groupSlug, 'platform-updates')
  assert.equal(replacement.replacementName, 'ghcr.io/ministryofjustice/hmpps-hardened-container-images/node-alpine')
  assert.equal(replacement.groupSlug, 'platform-updates')
  assert.equal(other.pinDigests, undefined)
  assert.equal(similar.pinDigests, undefined)
})

test('rules match dependencies extracted from a Node project and Dockerfile', async () => {
  const project = extractPackageJson(
    { name: 'fixture', engines: { node: '^24.0.0' }, dependencies: { express: '^4.0.0' } },
    'package.json',
  )
  const nvm = extractNvm('24.0.0')
  const dockerfile = extractDocker('FROM node:24-alpine\n', 'Dockerfile', {})
  const resolve = (manager, dep) =>
    evaluate({ ...dep, manager, packageName: dep.packageName ?? dep.depName, updateType: 'minor' })
  const dependency = await resolve('npm', project.deps.find(dep => dep.depName === 'express'))
  const engine = await resolve('npm', project.deps.find(dep => dep.depName === 'node'))
  const versionFile = await resolve('nvm', nvm.deps[0])
  const image = await resolve('dockerfile', dockerfile.deps[0])
  const docker26 = extractDocker('FROM node:26-alpine\n', 'Dockerfile', {})
  const image26 = await resolve('dockerfile', docker26.deps[0])
  assert.equal(dependency.groupSlug, 'npm-non-major')
  assert.equal(engine.groupSlug, 'nodejs-runtime')
  assert.equal(versionFile.groupSlug, 'nodejs-runtime')
  assert.equal(image.pinDigests, true)
  assert.equal(image.replacementName, 'ghcr.io/ministryofjustice/hmpps-hardened-container-images/node-alpine')
  assert.equal(image26.replacementName, 'ghcr.io/ministryofjustice/hmpps-hardened-container-images/node-alpine')
})
