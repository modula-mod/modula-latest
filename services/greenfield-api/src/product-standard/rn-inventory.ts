import {createHash} from 'node:crypto'
import {verifyReactNativeBundleBytes, type NormalizedMpsProduct} from '@modula/greenfield-product-standard'
import type {ModulaDb} from '../database/client.js'
import {readTarGz} from '../lib/tar-gz.js'
import {moduleError} from '../modules/module-errors.js'

const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')

/** The schema checks the inventory. Check the content too, including source, assets and build metadata. */
export function verifyStudioInventory(product: NormalizedMpsProduct, file: (path: string) => Buffer | null) {
  if (!product.reactNative) return ['React Native inventory missing']
  const errors = verifyReactNativeBundleBytes(product.reactNative, file)
  const {frontend} = product.raw as {frontend: {reactNative: {files: Array<{path: string; sizeBytes: number; sha256: string}>}}}
  for (const meta of frontend.reactNative.files) {
    const bytes = file(meta.path)
    if (!bytes || bytes.length !== meta.sizeBytes || digest(bytes) !== meta.sha256) errors.push('Inventory mismatch for ' + meta.path)
  }
  return errors
}

/** Read the installation-scoped blob back. A caller-supplied "verified" flag,
 * stale artifact link or a standalone product JSON cannot establish this binding. */
export async function verifyStoredInventory(db: ModulaDb, releaseId: string, product: NormalizedMpsProduct, manifest: Buffer) {
  const row = await db.selectFrom('greenfield_module_releases as r')
    .innerJoin('greenfield_release_artifacts as a', 'a.release_id', 'r.release_id')
    .innerJoin('greenfield_release_asset_blobs as b', 'b.sha256', 'a.sha256')
    .select(['r.release_sha256', 'b.bytes', 'b.sha256', 'b.byte_size'])
    .where('r.release_id', '=', releaseId).where('r.module_id', '=', product.productId)
    .where('r.version', '=', product.version).where('r.publisher_id', '=', product.publisherId)
    .where('a.kind', '=', 'module-package').where('a.access_class', '=', 'installation')
    .where('a.artifact_id', '=', 'release:' + releaseId + ':module-package')
    .where('b.media_type', '=', 'application/gzip').executeTakeFirst()
  if (!row || row.release_sha256 !== row.sha256 || row.bytes.length !== Number(row.byte_size) || digest(row.bytes) !== row.sha256) {
    throw moduleError('VALIDATION_FAILED', 'Missing or inconsistent React Native release package')
  }
  const entries = readTarGz(row.bytes, {maxUncompressedBytes: 200 * 1024 * 1024})
  const file = (path: string) => entries.get('package/' + path) ?? null
  if (!file('modula.product.json')?.equals(manifest) || verifyStudioInventory(product, file).length) {
    throw moduleError('VALIDATION_FAILED', 'Stored React Native inventory differs from the release')
  }
}
