import { readFile } from 'node:fs/promises'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { applyPackageRules } from '/usr/local/renovate/dist/util/package-rules/index.js'
import { extractPackageFile as extractPep621 } from '/usr/local/renovate/dist/modules/manager/pep621/extract.js'
import { extractPackageFile as extractRequirements } from '/usr/local/renovate/dist/modules/manager/pip_requirements/extract.js'
import { getConfig } from '/usr/local/renovate/dist/config/defaults.js'
import { GlobalConfig } from '/usr/local/renovate/dist/config/global.js'
import { generateBranchName } from '/usr/local/renovate/dist/workers/repository/updates/branch-name.js'

GlobalConfig.set({ localDir: '/workspace' })
const python = JSON.parse(await readFile('helpers/python.json', 'utf8'))
const preview = JSON.parse(await readFile('node-preview.json', 'utf8'))
const evaluate = dependency => applyPackageRules({ ...dependency, packageRules: python.packageRules }, 'update-type')

test('preview includes the Python helper', () => {
  assert.ok(preview.extends.some(preset => preset.includes('//helpers/python#')))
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
  assert.equal((await evaluate({ ...runtime, manager: 'pep621', updateType: 'minor' })).groupSlug, undefined)
  assert.equal((await evaluate({ datasource: 'npm', manager: 'npm', updateType: 'minor' })).groupSlug, undefined)
  assert.equal((await evaluate({ datasource: 'pypi', updateType: 'digest' })).groupSlug, undefined)
})
