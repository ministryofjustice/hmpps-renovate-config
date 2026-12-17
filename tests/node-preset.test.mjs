import { readFile } from 'node:fs/promises'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { applyPackageRules } from '/usr/local/renovate/dist/util/package-rules/index.js'
import { extractPackageJson } from '/usr/local/renovate/dist/modules/manager/npm/extract/common/package-file.js'
import { extractPackageFile as extractNvm } from '/usr/local/renovate/dist/modules/manager/nvm/extract.js'
import { extractPackageFile as extractNodenv } from '/usr/local/renovate/dist/modules/manager/nodenv/extract.js'
import { extractPackageFile as extractAsdf } from '/usr/local/renovate/dist/modules/manager/asdf/extract.js'
import { extractPackageFile as extractDocker } from '/usr/local/renovate/dist/modules/manager/dockerfile/extract.js'
import { extractPackageFile as extractGithubActions } from '/usr/local/renovate/dist/modules/manager/github-actions/extract.js'
import { getConfig } from '/usr/local/renovate/dist/config/defaults.js'
import { GlobalConfig } from '/usr/local/renovate/dist/config/global.js'
import { compile } from '/usr/local/renovate/dist/util/template/index.js'
import { generateBranchName } from '/usr/local/renovate/dist/workers/repository/updates/branch-name.js'

GlobalConfig.set({ localDir: '/workspace' })
const node = JSON.parse(await readFile('helpers/node.json', 'utf8'))
const docker = JSON.parse(await readFile('helpers/docker.json', 'utf8'))
const actions = JSON.parse(await readFile('helpers/github-actions.json', 'utf8'))
const preview = JSON.parse(await readFile('node-preview.json', 'utf8'))
const packageRules = [...docker.packageRules, ...node.packageRules, ...actions.packageRules]
const evaluate = dependency => applyPackageRules({ ...dependency, packageRules }, 'update-type')

test('pins external actions before lookup and retains their version comment', async () => {
  const workflow = await extractGithubActions(
    "jobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4.2.2\n      - uses: ministryofjustice/example-action@v1.0.0\n      - uses: actions/setup-python@v5\n        with:\n          python-version: '3.13'\n",
    '.github/workflows/test.yml',
  )
  const action = workflow.deps.find(dep => dep.depName === 'actions/checkout')
  const ministry = workflow.deps.find(dep => dep.depName === 'ministryofjustice/example-action')
  const runtime = workflow.deps.find(dep => dep.depName === 'python')
  const evaluateExtracted = dep => applyPackageRules({
    ...dep, manager: 'github-actions', packageName: dep.packageName ?? dep.depName,
    pinDigests: false, packageRules: actions.packageRules,
  }, 'pre-lookup')
  assert.equal((await evaluateExtracted(action)).pinDigests, true)
  assert.equal((await evaluateExtracted(ministry)).pinDigests, false)
  assert.equal((await evaluateExtracted(runtime)).pinDigests, false)
  assert.equal((await evaluateExtracted({ ...action, depType: 'workflow' })).pinDigests, true)
  assert.equal((await evaluateExtracted({ ...action, depType: 'container' })).pinDigests, false)
  const digest = '0123456789abcdef0123456789abcdef01234567'
  assert.equal(
    compile(action.autoReplaceStringTemplate, { ...action, newDigest: digest, newValue: 'v4.2.2' }),
    `actions/checkout@${digest} # v4.2.2`,
  )
})

test('preview groups non-major npm and Python dependencies together', async () => {
  const dependencies = [
    { manager: 'npm', datasource: 'npm', depType: 'dependencies', depName: 'express', packageName: 'express', updateType: 'minor' },
    { manager: 'npm', datasource: 'npm', depType: 'devDependencies', depName: 'jest', packageName: 'jest', updateType: 'pin' },
    { manager: 'pip_requirements', datasource: 'pypi', depName: 'requests', packageName: 'requests', updateType: 'patch' },
  ]
  const branches = await Promise.all(dependencies.map(async dep => {
    const config = await applyPackageRules({
      ...getConfig(), ...preview, ...dep,
      groupName: 'inherited group', groupSlug: 'inherited-group',
      packageRules: preview.packageRules,
    }, 'update-type')
    assert.equal(config.minimumReleaseAge, '7 days')
    generateBranchName(config)
    return config.branchName
  }))
  assert.equal(new Set(branches).size, 1)

  const major = await applyPackageRules({
    ...getConfig(), ...preview, ...dependencies[0], updateType: 'major',
    groupName: 'inherited major', groupSlug: 'inherited-major',
    packageRules: preview.packageRules,
  }, 'update-type')
  assert.equal(major.groupSlug, 'inherited-major')
})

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

test('selects internal npm registries before looking up updates', async () => {
  const dependency = { manager: 'npm', datasource: 'npm', depType: 'dependencies' }
  const registryFor = packageName => applyPackageRules({
    ...dependency, packageName, packageRules: node.packageRules,
  }, 'pre-lookup')
  assert.deepEqual((await registryFor('@ministryofjustice/example')).registryUrls, ['https://registry.npmjs.org/'])
  assert.deepEqual((await registryFor('@ministryofjustice/hmpps-security-assurance-db-client')).registryUrls, ['https://npm.pkg.github.com'])
  assert.equal((await registryFor('express')).registryUrls, undefined)
})

test('enables Node and npm engines and groups non-major Node runtime updates', async () => {
  const engine = { manager: 'npm', depType: 'engines', datasource: 'node-version', packageName: 'node' }
  const minor = await evaluate({ ...engine, enabled: false, updateType: 'minor' })
  const major = await evaluate({ ...engine, enabled: false, updateType: 'major' })
  const nvm = await evaluate({ manager: 'nvm', datasource: 'node-version', depName: 'node', packageName: 'node', updateType: 'patch' })
  const npm = await evaluate({ manager: 'npm', depType: 'engines', datasource: 'npm', packageName: 'npm' })
  const other = await evaluate({ ...engine, packageName: 'other', enabled: false })
  assert.equal(minor.enabled, true)
  assert.equal(minor.groupSlug, 'nodejs-runtime')
  assert.equal(nvm.groupSlug, minor.groupSlug)
  assert.equal(major.groupSlug, 'nodejs-runtime')
  assert.equal(major.separateMajorMinor, false)
  assert.equal(major.automerge, false)
  assert.equal(npm.enabled, true)
  assert.equal(other.enabled, false)
})

test('groups common updates into distinct branches and keeps runtime updates together', async () => {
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
  assert.equal(new Set(npmMajor).size, 2)
  assert.notEqual(npmMajor[0], npmNonMajor[0])
  assert.equal(engine, nvm)
  assert.equal(nvm, otherMajor)
  assert.equal(npmEngine, npmManager)
})

test('groups Node image updates without changing replacement policy', async () => {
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
  assert.equal(update.pinDigests, false)
  assert.equal(update.groupSlug, 'nodejs-runtime')
  assert.equal(update.automerge, false)
  assert.equal(update.platformAutomerge, false)
  assert.equal(replacement.replacementName, 'ghcr.io/ministryofjustice/hmpps-hardened-container-images/node-alpine')
  assert.equal(replacement.groupSlug, 'platform-updates')
  assert.equal(replacement.platformAutomerge, true)
  assert.equal(replacement.branchPrefix, 'feat/heat-1708-hardened-docker-image')
  assert.equal(other.pinDigests, true)
  assert.equal(similar.pinDigests, true)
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
  assert.equal(image.groupSlug, 'nodejs-runtime')
  assert.equal(image.replacementName, 'ghcr.io/ministryofjustice/hmpps-hardened-container-images/node-alpine')
  assert.equal(image26.replacementName, 'ghcr.io/ministryofjustice/hmpps-hardened-container-images/node-alpine')
})

test('groups extracted Node runtimes across version files, workflow and Docker into one branch', async () => {
  const workflow = await extractGithubActions(
    "jobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/setup-node@v4\n        with:\n          node-version: '24'\n",
    '.github/workflows/test.yml',
  )
  const entries = [
    ['npm', extractPackageJson({ name: 'fixture', engines: { node: '24' } }, 'package.json').deps.find(dep => dep.depName === 'node'), 'major'],
    ['nvm', extractNvm('24').deps[0], 'major'],
    ['nodenv', extractNodenv('24').deps[0], 'minor'],
    ['asdf', extractAsdf('nodejs 24.0.0\n').deps[0], 'major'],
    ['github-actions', workflow.deps.find(dep => dep.depName === 'node'), 'major'],
    ['dockerfile', extractDocker('FROM node:24-alpine\n', 'Dockerfile', {}).deps[0], 'major'],
  ]
  const branches = await Promise.all(entries.map(async ([manager, dep, updateType]) => {
    assert.ok(dep, manager)
    const config = await evaluate({
      ...getConfig(), ...dep, manager, packageName: dep.packageName ?? dep.depName,
      updateType, newMajor: 26, newMinor: 0,
    })
    assert.equal(config.automerge, false)
    generateBranchName(config)
    return config.branchName
  }))
  assert.equal(new Set(branches).size, 1)
})
