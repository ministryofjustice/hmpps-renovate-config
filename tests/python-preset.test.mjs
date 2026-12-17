import { readFile } from 'node:fs/promises'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { applyPackageRules } from '/usr/local/renovate/dist/util/package-rules/index.js'
import { extractPackageFile as extractPep621 } from '/usr/local/renovate/dist/modules/manager/pep621/extract.js'
import { extractPackageFile as extractRequirements } from '/usr/local/renovate/dist/modules/manager/pip_requirements/extract.js'
import { extractPackageFile as extractPyenv } from '/usr/local/renovate/dist/modules/manager/pyenv/extract.js'
import { extractPackageFile as extractAsdf } from '/usr/local/renovate/dist/modules/manager/asdf/extract.js'
import { extractPackageFile as extractDocker } from '/usr/local/renovate/dist/modules/manager/dockerfile/extract.js'
import { extractPackageFile as extractGithubActions } from '/usr/local/renovate/dist/modules/manager/github-actions/extract.js'
import { getConfig } from '/usr/local/renovate/dist/config/defaults.js'
import { GlobalConfig } from '/usr/local/renovate/dist/config/global.js'
import { generateBranchName } from '/usr/local/renovate/dist/workers/repository/updates/branch-name.js'

GlobalConfig.set({ localDir: '/workspace' })
const python = JSON.parse(await readFile('helpers/python.json', 'utf8'))
const docker = JSON.parse(await readFile('helpers/docker.json', 'utf8'))
const node = JSON.parse(await readFile('helpers/node.json', 'utf8'))
const actions = JSON.parse(await readFile('helpers/github-actions.json', 'utf8'))
const preview = JSON.parse(await readFile('node-preview.json', 'utf8'))
const packageRules = [...docker.packageRules, ...node.packageRules, ...python.packageRules, ...actions.packageRules]
const evaluate = dependency => applyPackageRules({ ...dependency, packageRules }, 'update-type')

test('preview includes the Python helper', () => {
  assert.ok(preview.extends.includes('./helpers/python'))
})

test('preview retains the seven-day cooldown across package and runtime rules', async () => {
  const dependencies = [
    { manager: 'npm', datasource: 'npm', depType: 'dependencies', depName: 'express', packageName: 'express' },
    { manager: 'pep621', datasource: 'pypi', depType: 'project.dependencies', depName: 'requests', packageName: 'requests' },
    { manager: 'pep621', datasource: 'python-version', depType: 'requires-python', packageName: 'python' },
    { manager: 'nvm', datasource: 'node-version', depName: 'node', packageName: 'node' },
    { manager: 'github-actions', datasource: 'github-releases', depType: 'uses-with', depName: 'python', packageName: 'actions/python-versions' },
    { manager: 'github-actions', datasource: 'github-tags', depType: 'action', depName: 'actions/checkout', packageName: 'actions/checkout' },
    { manager: 'dockerfile', datasource: 'docker', depName: 'python', packageName: 'python' },
    { manager: 'dockerfile', datasource: 'docker', depName: 'node', packageName: 'node', currentValue: '24-alpine' },
  ]
  for (const dep of dependencies) {
    const config = await evaluate({ ...getConfig(), ...preview, ...dep, updateType: 'minor' })
    assert.equal(config.minimumReleaseAge, '7 days', dep.packageName)
    assert.equal(config.minimumReleaseAgeBehaviour, 'timestamp-required')
    assert.equal(config.internalChecksFilter, 'strict')
  }
  assert.equal(preview.vulnerabilityAlerts.minimumReleaseAge, '7 days')
})

test('groups extracted Python packages across managers by update type', async () => {
  const project = await extractPep621(
    '[project]\nname = "example"\nversion = "1.0.0"\nrequires-python = ">=3.10"\ndependencies = ["requests>=2.0"]\n',
    'pyproject.toml',
    {},
  )
  const requirements = extractRequirements('flask==2.0.0\n')
  const branch = async (manager, dep, updateType, newMajor) => {
    const config = await evaluate({
      ...getConfig(), ...dep, manager, packageName: dep.packageName ?? dep.depName, updateType, newMajor,
    })
    generateBranchName(config)
    return config
  }
  const request = project.deps.find(dep => dep.depName === 'requests')
  const flask = requirements.deps.find(dep => dep.depName === 'flask')
  const minor = await branch('pep621', request, 'minor')
  const patch = await branch('pip_requirements', flask, 'patch')
  const pin = await branch('pep621', request, 'pin')
  const major = await branch('pep621', request, 'major', 3)
  const otherMajor = await branch('pip_requirements', flask, 'major', 4)
  assert.equal(minor.groupSlug, 'python-non-major')
  assert.equal(minor.branchName, patch.branchName)
  assert.equal(minor.branchName, pin.branchName)
  assert.equal(major.groupName, 'Python major dependencies')
  assert.equal(major.branchName, otherMajor.branchName)
  assert.notEqual(minor.branchName, major.branchName)
  assert.equal(major.automerge, false)

  const runtime = project.deps.find(dep => dep.depType === 'requires-python')
  assert.equal((await evaluate({ ...runtime, manager: 'pep621', updateType: 'minor' })).groupSlug, 'python-runtime')
  assert.equal((await evaluate({ ...runtime, manager: 'pep621', depType: 'other', updateType: 'minor' })).groupSlug, undefined)
  assert.equal((await evaluate({ datasource: 'npm', manager: 'npm', updateType: 'minor' })).groupSlug, undefined)
  assert.equal((await evaluate({ datasource: 'pypi', updateType: 'digest' })).groupSlug, undefined)
})

test('groups extracted Python runtimes across project, version files, workflow and Docker into one branch', async () => {
  const project = await extractPep621(
    '[project]\nname = "example"\nversion = "1.0.0"\nrequires-python = ">=3.13"\n',
    'pyproject.toml',
    {},
  )
  const workflow = await extractGithubActions(
    "jobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/setup-python@v5\n        with:\n          python-version: '3.13'\n",
    '.github/workflows/test.yml',
  )
  const entries = [
    ['pep621', project.deps.find(dep => dep.depType === 'requires-python'), 'minor'],
    ['pyenv', extractPyenv('3.13').deps[0], 'minor'],
    ['asdf', extractAsdf('python 3.13.0\n').deps[0], 'minor'],
    ['github-actions', workflow.deps.find(dep => dep.depName === 'python'), 'minor'],
    ['dockerfile', extractDocker('FROM python:3.13-slim\n', 'Dockerfile', {}).deps[0], 'major'],
  ]
  const branches = await Promise.all(entries.map(async ([manager, dep, updateType]) => {
    assert.ok(dep, manager)
    const config = await evaluate({
      ...getConfig(), ...dep, manager, packageName: dep.packageName ?? dep.depName,
      updateType, newMajor: 3, newMinor: 14,
    })
    assert.equal(config.automerge, false)
    assert.equal(config.platformAutomerge, false)
    generateBranchName(config)
    return config.branchName
  }))
  assert.equal(new Set(branches).size, 1)

  const unrelated = await evaluate({
    manager: 'github-actions', depType: 'uses-with', depName: 'node',
    packageName: 'actions/node-versions', datasource: 'github-releases', updateType: 'major',
  })
  assert.equal(unrelated.groupSlug, 'nodejs-runtime')
  const otherImage = await evaluate({ manager: 'dockerfile', datasource: 'docker', packageName: 'postgres', updateType: 'minor' })
  assert.equal(otherImage.groupSlug, 'platform-updates')
})
