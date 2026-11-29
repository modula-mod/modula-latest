#!/usr/bin/env node
/**
 * GF-OPS-02: minimal S3-compatible client for off-host backups.
 *
 * Zero-dependency: node built-ins only (node:crypto for SigV4 signing,
 * global fetch for HTTP). No provider SDK, so any S3-compatible store
 * works (AWS S3, MinIO, or any S3-compatible endpoint). Path-style
 * addressing by default ({endpoint}/{bucket}/{key}) — the compatible
 * choice for S3-compatible stores, most of which lack wildcard DNS for
 * virtual-hosted style; opt out via MODULA_OFFHOST_S3_FORCE_PATH_STYLE=0.
 *
 * Credentials come from operator env vars only (see s3ConfigFromEnv) —
 * never from the target URI, code, tests, or docs. Error messages never
 * include the Authorization header or any credential value, and no
 * request headers are ever logged. No retries: a failed push is
 * re-runnable (the receipt is the commit marker, so a receipt-less
 * partial upload is an orphan, never a committed set).
 *
 * Payloads are sent as buffers whose SHA-256 is already computed by
 * inspectSet — consistent with the file:// target, which reads files
 * fully for hashing.
 */
import {createHash, createHmac, randomBytes} from 'node:crypto'

const REGION = /^[A-Za-z0-9-]+$/
const XML_ESCAPES = {'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;'}

/**
 * Read S3 config from operator env vars. Fails closed: endpoint and both
 * credential vars are required; the endpoint must be a bare http(s)
 * origin (no credentials, query, fragment, or path).
 */
export function s3ConfigFromEnv(env = process.env) {
  const endpointRaw = env.MODULA_OFFHOST_S3_ENDPOINT
  if (!endpointRaw) fail('MODULA_OFFHOST_S3_ENDPOINT is required for s3: targets')
  let endpoint
  try {
    endpoint = new URL(endpointRaw)
  } catch {
    fail('MODULA_OFFHOST_S3_ENDPOINT is not a valid URL')
  }
  if (endpoint.protocol !== 'http:' && endpoint.protocol !== 'https:') fail('MODULA_OFFHOST_S3_ENDPOINT must be http(s)')
  if (endpoint.username || endpoint.password || endpoint.search || endpoint.hash) fail('MODULA_OFFHOST_S3_ENDPOINT must not embed credentials, query or fragment')
  if (endpoint.pathname !== '/' && endpoint.pathname !== '') fail('MODULA_OFFHOST_S3_ENDPOINT must be a bare origin (no path)')
  const region = env.MODULA_OFFHOST_S3_REGION || 'us-east-1'
  if (!REGION.test(region)) fail('MODULA_OFFHOST_S3_REGION is invalid')
  const accessKeyId = env.MODULA_OFFHOST_S3_ACCESS_KEY_ID
  const secretAccessKey = env.MODULA_OFFHOST_S3_SECRET_ACCESS_KEY
  if (!accessKeyId || !secretAccessKey) fail('MODULA_OFFHOST_S3_ACCESS_KEY_ID and MODULA_OFFHOST_S3_SECRET_ACCESS_KEY are required for s3: targets')
  const forcePathStyle = env.MODULA_OFFHOST_S3_FORCE_PATH_STYLE
  if (forcePathStyle !== undefined && forcePathStyle !== '0' && forcePathStyle !== '1') fail('MODULA_OFFHOST_S3_FORCE_PATH_STYLE must be 0 or 1')
  return {endpoint: endpoint.origin, region, accessKeyId, secretAccessKey, pathStyle: forcePathStyle !== '0'}
}

/**
 * Pure URL construction (exported for tests): path-style
 * {endpoint}/{bucket}/{key} by default, virtual-hosted
 * {scheme}://{bucket}.{host}/{key} when pathStyle is false.
 */
export function buildS3Url(config, bucket, key, query = {}) {
  const encodedKey = String(key).split('/').map(segment => encodeRfc3986(segment)).join('/')
  const queryString = canonicalQueryString(query)
  const suffix = `${encodedKey}${queryString ? `?${queryString}` : ''}`
  if (config.pathStyle) return `${config.endpoint}/${bucket}/${suffix}`
  const endpoint = new URL(config.endpoint)
  return `${endpoint.protocol}//${bucket}.${endpoint.host}/${suffix}`
}

/** Create a client bound to one config. All operations throw on non-2xx. */
export function createS3Client(config) {
  const {region, accessKeyId, secretAccessKey} = config

  async function request(method, bucket, key, {query = {}, body = null, headers = {}} = {}) {
    const url = buildS3Url(config, bucket, key, query)
    const payload = body === null ? Buffer.alloc(0) : Buffer.isBuffer(body) ? body : Buffer.from(body)
    const payloadHash = createHash('sha256').update(payload).digest('hex')
    const now = new Date()
    const amzDate = now.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z')
    const dateStamp = amzDate.slice(0, 8)
    const urlObject = new URL(url)
    const signedHeaders = {'host': urlObject.host, 'x-amz-content-sha256': payloadHash, 'x-amz-date': amzDate}
    const signedHeaderNames = Object.keys(signedHeaders).sort()
    const scope = `${dateStamp}/${region}/s3/aws4_request`
    const canonicalHeaders = signedHeaderNames.map(name => `${name}:${signedHeaders[name]}\n`).join('')
    const canonicalRequest = [
      method,
      canonicalUri(urlObject.pathname),
      canonicalQueryString(Object.fromEntries(urlObject.searchParams.entries())),
      canonicalHeaders,
      signedHeaderNames.join(';'),
      payloadHash,
    ].join('\n')
    const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, createHash('sha256').update(canonicalRequest).digest('hex')].join('\n')
    const signingKey = ['AWS4' + secretAccessKey, dateStamp, region, 's3', 'aws4_request']
      .reduce((key, value) => createHmac('sha256', key).update(value).digest())
    const signature = createHmac('sha256', signingKey).update(stringToSign).digest('hex')
    const authorization = `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, SignedHeaders=${Object.keys(signedHeaders).sort().join(';')}, Signature=${signature}`
    let response
    try {
      response = await fetch(url, {
        method,
        headers: {...headers, 'x-amz-content-sha256': payloadHash, 'x-amz-date': amzDate, 'Authorization': authorization},
        body: method === 'HEAD' || method === 'GET' ? undefined : payload,
      })
    } catch (error) {
      fail(`S3 request failed: ${method} ${displayTarget(bucket, key)} (${error instanceof Error ? error.message : String(error)})`)
    }
    return {response, payload}
  }

  function displayTarget(bucket, key) {
    return key ? `${bucket}/${key}` : bucket
  }

  async function readBody(response, bucket, key, method) {
    const buffer = Buffer.from(await response.arrayBuffer())
    if (response.ok) return buffer
    const snippet = buffer.toString('utf8').replace(/\s+/g, ' ').slice(0, 300).trim()
    fail(`S3 ${method} ${displayTarget(bucket, key)} failed: HTTP ${response.status}${snippet ? ` — ${snippet}` : ''}`)
  }

  async function headBucket(bucket) {
    const {response} = await request('HEAD', bucket, '')
    if (response.status === 404) fail(`S3 bucket not found: ${bucket}`)
    await readBody(response, bucket, '', 'HEAD')
    return true
  }

  async function headObject(bucket, key) {
    const {response} = await request('HEAD', bucket, key)
    if (response.status === 404) return false
    await readBody(response, bucket, key, 'HEAD')
    return true
  }

  async function listObjects(bucket, prefix, {maxKeys = 1000} = {}) {
    const keys = []
    let continuationToken
    for (;;) {
      const query = {'list-type': '2', 'prefix': prefix, 'max-keys': String(maxKeys)}
      if (continuationToken) query['continuation-token'] = continuationToken
      const {response} = await request('GET', bucket, '', {query})
      const xml = (await readBody(response, bucket, '', 'GET')).toString('utf8')
      for (const match of xml.matchAll(/<Key>(.*?)<\/Key>/gs)) keys.push(decodeXml(match[1]))
      const truncated = /<IsTruncated>true<\/IsTruncated>/.test(xml)
      const next = xml.match(/<NextContinuationToken>(.*?)<\/NextContinuationToken>/s)?.[1]
      if (!truncated || !next) break
      continuationToken = decodeXml(next)
      if (keys.length > 100000) fail('S3 list exceeded 100000 objects')
    }
    return keys
  }

  async function putObject(bucket, key, body) {
    const {response} = await request('PUT', bucket, key, {body})
    await readBody(response, bucket, key, 'PUT')
    return {etag: response.headers.get('etag')}
  }

  async function getObject(bucket, key) {
    const {response} = await request('GET', bucket, key)
    if (response.status === 404) fail(`S3 object not found: ${displayTarget(bucket, key)}`)
    return readBody(response, bucket, key, 'GET')
  }

  async function deleteObject(bucket, key) {
    const {response} = await request('DELETE', bucket, key)
    if (response.status === 404) return true
    await readBody(response, bucket, key, 'DELETE')
    return true
  }

  async function deleteObjects(bucket, keys) {
    // Multi-object Delete is the efficient path, but some S3-compatible
    // stores implement it racy (parallel per-object deletes that trip
    // over a shared parent directory — observed with s3rver: ENOENT on
    // the payloads dir mid-batch, HTTP 500). On any failure, fall back
    // to sequential single-object DELETEs, which are idempotent (a
    // missing key is already gone), so a partially-applied batch still
    // converges. If the single deletes fail too, that error propagates.
    try {
      for (let index = 0; index < keys.length; index += 1000) {
        const chunk = keys.slice(index, index + 1000)
        const body = `<?xml version="1.0" encoding="UTF-8"?><Delete>${chunk.map(key => `<Object><Key>${escapeXml(key)}</Key></Object>`).join('')}</Delete>`
        const {response} = await request('POST', bucket, '', {query: {delete: ''}, body, headers: {'Content-Type': 'application/xml'}})
        await readBody(response, bucket, '', 'POST')
      }
      return true
    } catch {
      for (const key of keys) await deleteObject(bucket, key)
      return true
    }
  }

  /**
   * Enrolment verification: HeadBucket, then a throwaway marker object
   * is written, read back and compared, and deleted. Reports endpoint /
   * bucket / region only — never credentials.
   */
  async function probe(bucket, prefix) {
    const marker = `.offhost-probe-${randomBytes(8).toString('hex')}`
    const key = `${prefix}/${marker}`
    const body = Buffer.from('modula-offhost-probe-v1\n', 'utf8')
    await headBucket(bucket)
    await putObject(bucket, key, body)
    const back = await getObject(bucket, key)
    if (!back.equals(body)) fail('S3 probe read-back mismatch')
    await deleteObject(bucket, key)
    return {endpoint: config.endpoint, bucket, region, prefix}
  }

  return {config, headBucket, headObject, listObjects, putObject, getObject, deleteObject, deleteObjects, probe}
}

function canonicalUri(pathname) {
  return pathname.split('/').map(segment => encodeRfc3986(segment)).join('/')
}

function canonicalQueryString(query) {
  return Object.keys(query).sort().map(name => `${encodeRfc3986(name)}=${encodeRfc3986(query[name])}`).join('&')
}

function encodeRfc3986(value) {
  return encodeURIComponent(String(value)).replace(/[!'()*]/g, char => `%${char.charCodeAt(0).toString(16).toUpperCase()}`)
}

function escapeXml(value) {
  return String(value).replace(/[&<>"']/g, char => XML_ESCAPES[char])
}

function decodeXml(value) {
  return String(value).replace(/&(amp|lt|gt|quot|apos);/g, (_, name) => ({amp: '&', lt: '<', gt: '>', quot: '"', apos: "'"}[name]))
}

function fail(message) {
  throw new Error(message)
}
