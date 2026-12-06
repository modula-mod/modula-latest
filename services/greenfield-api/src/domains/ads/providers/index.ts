import type {AdsConfig} from '../config.js'
import {HouseAdProvider} from './house.js'
import type {AdProvider} from './types.js'

/**
 * Ad-provider factory (v1: house only, D-A2). A third-party network
 * is a new AdProvider implementation + one case here — no domain or
 * route changes.
 */
export function createAdProvider(config: AdsConfig): AdProvider {
  return new HouseAdProvider(config)
}
