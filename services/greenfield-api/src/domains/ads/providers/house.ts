/**
 * House ad provider (D-A2: house ads only in v1).
 *
 * Serves Modula's own house inventory from a static campaign list:
 * ads for Modula's own products. No network calls, no third-party
 * SDK, no external dependency — `configured` is always true. A real
 * ad network is a new AdProvider implementation + one factory case
 * (providers/index.ts).
 *
 * Campaign selection is deterministic per slot: the same slot always
 * gets the same campaign (stable for the client), while different
 * slots spread across the house inventory.
 */
import {createHash} from 'node:crypto'
import type {AdFormat, AdsConfig} from '../config.js'
import type {AdCreative, AdFill, AdProvider, FillAdInput} from './types.js'

type HouseCampaign = {
  id: string
  formats: AdFormat[]
  creative: AdCreative
}

const HOUSE_CAMPAIGNS: HouseCampaign[] = [
  {
    id: 'house-vault-notes',
    formats: ['banner', 'interstitial'],
    creative: {
      title: 'Vault Notes',
      body: 'Your notes, everywhere you are.',
      actionUrl: 'https://modula.digital/products/vault-notes',
      actionLabel: 'Open Vault Notes',
    },
  },
  {
    id: 'house-gubic',
    formats: ['banner', 'interstitial', 'rewarded'],
    creative: {
      title: 'Gubic',
      body: 'Play games inside Modula.',
      actionUrl: 'https://modula.digital/products/gubic',
      actionLabel: 'Open Gubic',
    },
  },
  {
    id: 'house-moliboo',
    formats: ['banner', 'rewarded'],
    creative: {
      title: 'Meet your Moliboo',
      body: 'A personal agent that knows you.',
      actionUrl: 'https://modula.digital/products/moliboo',
      actionLabel: 'Meet Moliboo',
    },
  },
]

export class HouseAdProvider implements AdProvider {
  readonly id = 'modula-house' as const
  readonly configured = true

  constructor(private readonly config: AdsConfig) {}

  async fill(input: FillAdInput): Promise<AdFill | null> {
    const candidates = HOUSE_CAMPAIGNS.filter(campaign => campaign.formats.includes(input.format))
    if (candidates.length === 0) return null
    const campaign = candidates[pickIndex(`${input.moduleId}:${input.slotId}:${input.format}`, candidates.length)]!
    return {
      campaignId: campaign.id,
      creative: {...campaign.creative},
      format: input.format,
      valueImpressionMinor: this.config.rateCard.impressionMinor[input.format],
      valueClickMinor: this.config.rateCard.clickMinor[input.format],
    }
  }
}

function pickIndex(key: string, count: number): number {
  const digest = createHash('sha256').update(key, 'utf8').digest()
  return digest.readUInt32BE(0) % count
}
