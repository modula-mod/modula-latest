import {satisfiesSemverRange} from '@modula/greenfield-module-manifest'
import type {ModulaDb} from '../database/client.js'
import {GreenfieldModuleDependencyResolver, type DependencyResolutionPlan} from './dependency-resolver.js'
import {NOT_INSTALLED_STATUSES} from './installation-status.js'
import type {GreenfieldModuleReleaseRecord} from './module-domain.js'
import {moduleError} from './module-errors.js'
import {GreenfieldModuleRegistryService} from './registry-service.js'

export type ModuleDependencyState = 'satisfied' | 'installedDisabled' | 'notInstalled' | 'versionMismatch' | 'unavailable'

export type ModuleDependencyEntry = {
  moduleId: string
  versionRange: string
  kind: 'required' | 'optional'
  resolvedVersion: string | null
  state: ModuleDependencyState
  blocking: boolean
}

export type ModuleDependencyTreeNode = {
  moduleId: string
  version: string | null
  children: ModuleDependencyTreeNode[]
}

export type ModuleDependencyResolution = {
  moduleId: string
  version: string
  installable: boolean
  dependencies: ModuleDependencyEntry[]
  tree: ModuleDependencyTreeNode
  installOrder: Array<{moduleId: string; version: string}>
  errors: string[]
}

export type DeclaredDependency = {
  moduleId: string
  versionRange: string
  optional: boolean
  resolvedVersion: string | null
}

export type MissingDependency = {
  moduleId: string
  versionRange: string
  state: ModuleDependencyState
}

export type EnabledDependant = {
  moduleId: string
  versionRange: string
}

type AccountInstallation = {
  installationId: string
  moduleId: string
  version: string
  status: string
}

type PlanDependency = DependencyResolutionPlan['dependencies'][number]

/**
 * Account-relative dependency surfaces built on the single resolver of
 * record (GreenfieldModuleDependencyResolver). This service never forks
 * resolution: every published-version decision comes from the resolver;
 * this layer only joins its plans with the caller's installation state
 * (DESIGN module-dependencies §3).
 */
export class GreenfieldModuleDependencyResolutionService {
  private readonly resolver: GreenfieldModuleDependencyResolver
  private readonly registry: GreenfieldModuleRegistryService

  constructor(private readonly db: ModulaDb, registry?: GreenfieldModuleRegistryService) {
    this.resolver = new GreenfieldModuleDependencyResolver(db)
    this.registry = registry ?? new GreenfieldModuleRegistryService(db)
  }

  /** §3.1: account-relative resolution of the module's latest published release. */
  async resolveForAccount(accountId: string, moduleId: string): Promise<ModuleDependencyResolution> {
    const release = await this.registry.latestPublished(moduleId)
    const installations = await this.accountInstallations(accountId)
    const errors: string[] = []
    const plans = new Map<string, DependencyResolutionPlan>()
    const planFor = async (target: GreenfieldModuleReleaseRecord): Promise<DependencyResolutionPlan> => {
      const cacheKey = `${target.moduleId}@${target.version}`
      const cached = plans.get(cacheKey)
      if (cached) return cached
      const plan = await this.resolver.resolve({moduleId: target.moduleId, manifest: target.manifest, accountId})
      plans.set(cacheKey, plan)
      for (const error of plan.errors) if (!errors.includes(error)) errors.push(error)
      return plan
    }

    const buildTree = async (target: GreenfieldModuleReleaseRecord, path: string[]): Promise<ModuleDependencyTreeNode> => {
      const plan = await planFor(target)
      const children: ModuleDependencyTreeNode[] = []
      for (const dependency of moduleDependenciesOf(plan)) {
        const childId = dependency.resolvedModuleId ?? dependency.moduleId
        if (!dependency.resolvedVersion || path.includes(childId)) {
          children.push({moduleId: childId, version: dependency.resolvedVersion, children: []})
          continue
        }
        const childRelease = await this.registry.getVersion(childId, dependency.resolvedVersion)
        children.push(await buildTree(childRelease, [...path, target.moduleId]))
      }
      return {moduleId: target.moduleId, version: target.version, children}
    }
    const tree = await buildTree(release, [])

    const rootPlan = await planFor(release)
    const dependencies = moduleDependenciesOf(rootPlan).map(dependency => {
      const state = this.stateFor(dependency, installations)
      return {
        moduleId: dependency.resolvedModuleId ?? dependency.moduleId,
        versionRange: dependency.requestedRange,
        kind: dependency.optional ? 'optional' as const : 'required' as const,
        resolvedVersion: dependency.resolvedVersion,
        state,
        blocking: !dependency.optional && state !== 'satisfied',
      }
    })

    // Topological install order (dependencies first, root last) over the
    // required closure; optional edges are followed only for modules the
    // caller already has installed. Entries are limited to what this
    // caller still needs to install or update.
    const order: Array<{moduleId: string; version: string}> = []
    const visited = new Set<string>()
    const visit = async (target: GreenfieldModuleReleaseRecord, path: string[]): Promise<void> => {
      if (visited.has(target.moduleId) || path.includes(target.moduleId)) return
      visited.add(target.moduleId)
      const plan = await planFor(target)
      for (const dependency of moduleDependenciesOf(plan)) {
        const childId = dependency.resolvedModuleId ?? dependency.moduleId
        if (!dependency.resolvedVersion) continue
        if (dependency.optional && !installations.has(childId)) continue
        await visit(await this.registry.getVersion(childId, dependency.resolvedVersion), [...path, target.moduleId])
      }
      const installed = installations.get(target.moduleId)
      if (!installed || installed.version !== target.version) {
        order.push({moduleId: target.moduleId, version: target.version})
      }
    }
    await visit(release, [])

    return {
      moduleId: release.moduleId,
      version: release.version,
      installable: errors.length === 0,
      dependencies,
      tree,
      installOrder: order,
      errors,
    }
  }

  /** §3.2: declared dependencies of the latest published release (no account state). */
  async declaredDependencies(moduleId: string): Promise<DeclaredDependency[]> {
    const release = await this.registry.latestPublished(moduleId)
    const plan = await this.resolver.resolve({moduleId: release.moduleId, manifest: release.manifest})
    return moduleDependenciesOf(plan).map(dependency => ({
      moduleId: dependency.resolvedModuleId ?? dependency.moduleId,
      versionRange: dependency.requestedRange,
      optional: dependency.optional,
      resolvedVersion: dependency.resolvedVersion,
    }))
  }

  /**
   * §3.3 enable guard data: the module's required dependencies that are
   * not all installed AND enabled for this account. Direct dependencies
   * only — transitive integrity is maintained by the disable guard.
   */
  async missingRequiredDependencies(accountId: string, moduleId: string, manifest: GreenfieldModuleReleaseRecord['manifest']): Promise<MissingDependency[]> {
    const plan = await this.resolver.resolve({moduleId, manifest, accountId})
    const installations = await this.accountInstallations(accountId)
    const missing: MissingDependency[] = []
    for (const dependency of moduleDependenciesOf(plan)) {
      if (dependency.optional) continue
      const state = this.stateFor(dependency, installations)
      if (state !== 'satisfied') {
        missing.push({moduleId: dependency.resolvedModuleId ?? dependency.moduleId, versionRange: dependency.requestedRange, state})
      }
    }
    return missing
  }

  /**
   * §3.3 disable guard data: enabled installations of this account that
   * require the target (required relation, currently satisfied by the
   * target's installed version), directly or transitively, in reverse
   * topological order (disable these first).
   */
  async enabledDependants(accountId: string, moduleId: string): Promise<EnabledDependant[]> {
    const installations = await this.accountInstallations(accountId)
    const target = installations.get(moduleId)
    if (!target) return []
    const rows = await this.db
      .selectFrom('greenfield_module_dependencies')
      .innerJoin('greenfield_module_releases', 'greenfield_module_releases.release_id', 'greenfield_module_dependencies.release_id')
      .innerJoin('greenfield_extension_installations', 'greenfield_extension_installations.extension_version_id', 'greenfield_module_releases.extension_version_id')
      .select([
        'greenfield_module_releases.module_id as dependant_module_id',
        'greenfield_module_dependencies.dependency_module_id',
        'greenfield_module_dependencies.version_range',
      ])
      .where('greenfield_extension_installations.account_id', '=', accountId)
      .where('greenfield_extension_installations.status', '=', 'enabled')
      .where('greenfield_module_dependencies.optional', '=', false)
      .execute()
    // Edge dependant -> dependency counts only while the installed version
    // of the dependency satisfies the declared range.
    const edges = new Map<string, Array<{dependencyId: string; versionRange: string}>>()
    for (const row of rows) {
      if (row.dependant_module_id === row.dependency_module_id) continue
      const installedDependency = installations.get(row.dependency_module_id)
      if (!installedDependency || !satisfiesSemverRange(installedDependency.version, row.version_range)) continue
      const list = edges.get(row.dependant_module_id) ?? []
      list.push({dependencyId: row.dependency_module_id, versionRange: row.version_range})
      edges.set(row.dependant_module_id, list)
    }
    // Topological order (dependencies first) across the enabled graph.
    const topo: string[] = []
    const seen = new Set<string>()
    const visit = (id: string, path: string[]) => {
      if (seen.has(id) || path.includes(id)) return
      seen.add(id)
      for (const edge of edges.get(id) ?? []) visit(edge.dependencyId, [...path, id])
      topo.push(id)
    }
    for (const id of edges.keys()) visit(id, [])
    const dependants: EnabledDependant[] = []
    for (const candidate of [...topo].reverse()) {
      if (candidate === moduleId) continue
      const path = this.pathTo(candidate, moduleId, edges)
      if (path) dependants.push({moduleId: candidate, versionRange: path.versionRange})
    }
    return dependants
  }

  /**
   * The transitive required-dependency closure of a release in
   * topological order (dependencies first, the module itself last), with
   * every level resolved through the resolver of record. Throws the
   * resolver's own errors (naming the offending dependencies) when any
   * level cannot be resolved.
   */
  async requiredClosure(release: GreenfieldModuleReleaseRecord, accountId: string): Promise<Array<{moduleId: string; version: string}>> {
    const order: Array<{moduleId: string; version: string}> = []
    const visited = new Set<string>()
    const visit = async (target: GreenfieldModuleReleaseRecord, path: string[]): Promise<void> => {
      if (visited.has(target.moduleId)) return
      visited.add(target.moduleId)
      const plan = await this.resolver.resolve({moduleId: target.moduleId, manifest: target.manifest, accountId})
      if (!plan.installable) {
        throw moduleError('VALIDATION_FAILED', `Module dependencies cannot be resolved: ${plan.errors.join('; ')}`)
      }
      for (const dependency of moduleDependenciesOf(plan)) {
        if (dependency.optional || !dependency.resolvedVersion) continue
        const childId = dependency.resolvedModuleId ?? dependency.moduleId
        if (path.includes(childId)) continue
        await visit(await this.registry.getVersion(childId, dependency.resolvedVersion), [...path, target.moduleId])
      }
      order.push({moduleId: target.moduleId, version: target.version})
    }
    await visit(release, [])
    return order
  }

  private pathTo(from: string, target: string, edges: Map<string, Array<{dependencyId: string; versionRange: string}>>): {versionRange: string} | null {
    const queue: Array<{id: string; firstRange: string | null; seen: Set<string>}> = [{id: from, firstRange: null, seen: new Set([from])}]
    while (queue.length) {
      const current = queue.shift()!
      for (const edge of edges.get(current.id) ?? []) {
        const range = current.firstRange ?? edge.versionRange
        if (edge.dependencyId === target) return {versionRange: range}
        if (!current.seen.has(edge.dependencyId)) {
          queue.push({id: edge.dependencyId, firstRange: range, seen: new Set([...current.seen, edge.dependencyId])})
        }
      }
    }
    return null
  }

  private stateFor(dependency: PlanDependency, installations: Map<string, AccountInstallation>): ModuleDependencyState {
    const targetId = dependency.resolvedModuleId ?? dependency.moduleId
    const installed = installations.get(targetId) ?? installations.get(dependency.moduleId)
    if (installed) {
      if (!satisfiesSemverRange(installed.version, dependency.requestedRange)) return 'versionMismatch'
      return installed.status === 'enabled' ? 'satisfied' : 'installedDisabled'
    }
    return dependency.resolvedVersion ? 'notInstalled' : 'unavailable'
  }

  private async accountInstallations(accountId: string): Promise<Map<string, AccountInstallation>> {
    const rows = await this.db
      .selectFrom('greenfield_extension_installations')
      .innerJoin('greenfield_module_releases', 'greenfield_module_releases.extension_version_id', 'greenfield_extension_installations.extension_version_id')
      .select([
        'greenfield_extension_installations.installation_id',
        'greenfield_extension_installations.status',
        'greenfield_module_releases.module_id',
        'greenfield_module_releases.version',
      ])
      .where('greenfield_extension_installations.account_id', '=', accountId)
      .where('greenfield_extension_installations.status', 'not in', [...NOT_INSTALLED_STATUSES])
      .execute()
    const installations = new Map<string, AccountInstallation>()
    for (const row of rows) {
      const entry = {
        installationId: row.installation_id,
        moduleId: row.module_id,
        version: row.version,
        status: row.status as string,
      }
      const existing = installations.get(row.module_id)
      // Prefer the enabled row when historical duplicates exist.
      if (!existing || (existing.status !== 'enabled' && entry.status === 'enabled')) {
        installations.set(row.module_id, entry)
      }
    }
    return installations
  }
}

/** Direct product dependencies of a resolution plan (requires + optional relations with a module target). */
function moduleDependenciesOf(plan: DependencyResolutionPlan): PlanDependency[] {
  return plan.dependencies.filter(dependency =>
    (dependency.relation === 'requires' || dependency.relation === 'optional')
    && dependency.moduleId !== 'unknown'
    && !dependency.provides,
  )
}
