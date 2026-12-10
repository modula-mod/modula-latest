import type {GovernorDecision, IntelligenceApproval, ModulaActionProposal, TierDecision} from '@modula/intelligence-contracts'
import {IntelligenceError} from '@modula/intelligence-contracts'

export type CommandRevalidation = {
  proposal: ModulaActionProposal
  authorization: GovernorDecision
  approval?: IntelligenceApproval
  permissionGranted: boolean
  workspaceAccess: boolean
  schemaValid: boolean
  executionCompleted: boolean
  /**
   * Epoch ms the expiry check reads as "now". Defaults to Date.now().
   * The runtime passes its own clock so the dispatch-time expiry check
   * agrees with the decideApproval check; otherwise a caller on a
   * different clock could approve an approval the boundary then refuses
   * as expired (or vice versa).
   */
  nowMs?: number
}

export function assertCommandBoundary(input: CommandRevalidation): void {
  const {proposal, authorization, approval} = input
  if (authorization.proposalId !== proposal.id || authorization.missionId !== proposal.missionId) {
    throw new IntelligenceError('GOVERNOR_BLOCKED', 'Authorization identity does not match the proposal')
  }
  if (authorization.authorization === 'blocked') throw new IntelligenceError('GOVERNOR_BLOCKED', 'Governor blocked execution')
  if (!authorization.allowedCapabilities.includes(proposal.capability)) {
    throw new IntelligenceError('CAPABILITY_DENIED', 'Authorization does not allow the proposal capability')
  }
  if (!input.permissionGranted) throw new IntelligenceError('PERMISSION_DENIED', 'Permission was revoked before execution')
  if (!input.workspaceAccess) throw new IntelligenceError('MISSION_ACCESS_DENIED', 'Workspace access is no longer valid')
  if (!input.schemaValid) throw new IntelligenceError('INVALID_ACTION_SCHEMA', 'Current action schema rejected the proposal')
  if (authorization.authorization === 'human_required' || authorization.authorization === 'supervised') {
    if (!approval || approval.proposalId !== proposal.id || approval.status !== 'approved') {
      throw new IntelligenceError('APPROVAL_REQUIRED', 'A current approval is required')
    }
    if (approval.expiresAt && Date.parse(approval.expiresAt) <= (input.nowMs ?? Date.now())) {
      throw new IntelligenceError('APPROVAL_REQUIRED', 'Approval has expired')
    }
  }
  if (input.executionCompleted) throw new IntelligenceError('EXECUTION_ALREADY_COMPLETED', 'Proposal execution is already complete')
}

export type CommandTierGate = {
  outcome: 'dispatch' | 'approval_required' | 'blocked'
  reasonCodes: string[]
}

/**
 * The fresh governance tier at Command revalidation, for every mission and
 * not only grant citations. A stored Governor decision records the tier
 * authorisation saw; it is never a substitute for the tier the live
 * descriptor classifies now, so a descriptor that gains sensitivity after
 * authorisation (in-cycle, or across a crash and an execute() resume)
 * cannot dispatch on the stale autonomous decision.
 *
 * - T4 never dispatches, whatever the stored authorisation or approval:
 *   no T4 authority holder exists.
 * - T2/T3 dispatch only with a current approval for this exact proposal.
 *   Current means approved and unexpired, the same currency rule
 *   assertCommandBoundary applies, with an unparseable expiry failing
 *   closed rather than reading as no expiry.
 * - T0/T1 add nothing.
 *
 * This gate only narrows. It never authorises anything by itself:
 * assertCommandBoundary (identity, blocked, capability, permission,
 * workspace, schema, approval, not already executed) and any cited grant
 * still decide whether a dispatch outcome may actually run, so an
 * unregistered T3 or a revoked permission blocks there rather than being
 * turned into an approval request here.
 */
export function evaluateCommandTier(input: {
  tier: TierDecision
  proposal: ModulaActionProposal
  approval?: IntelligenceApproval
  nowMs?: number
}): CommandTierGate {
  const {tier, proposal, approval} = input
  if (tier.tier === 'T4') {
    return {outcome: 'blocked', reasonCodes: [...new Set(['T4_CONSTITUTIONAL_BLOCKED', ...tier.reasonCodes])]}
  }
  if (tier.tier !== 'T2' && tier.tier !== 'T3') return {outcome: 'dispatch', reasonCodes: []}
  const expiresMs = approval?.expiresAt ? Date.parse(approval.expiresAt) : undefined
  const current = approval?.proposalId === proposal.id &&
    approval.missionId === proposal.missionId &&
    approval.status === 'approved' &&
    (expiresMs === undefined || (Number.isFinite(expiresMs) && expiresMs > (input.nowMs ?? Date.now())))
  return current
    ? {outcome: 'dispatch', reasonCodes: []}
    : {outcome: 'approval_required', reasonCodes: [...new Set(['FRESH_TIER_APPROVAL_REQUIRED', ...tier.reasonCodes])]}
}
