import {readFileSync} from 'node:fs'

const files = [
  'ops/nginx/api.modula.digital.conf',
  'ops/nginx/api.modula.digital.greenfield.conf',
]
// Nginx requires a regular expression containing `{64}` to be quoted so the
// quantifier is not parsed as configuration-block syntax.
const immutableRoute = 'location ~ "^/v1/registry/(?:artifacts/[0-9a-f]{64}|releases/[^/]+/assets/[^/]+)$" {'

for (const file of files) {
  const source = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8')
  const format = /^log_format (\w+) escape=json\n((?:    '[^\n]*'\s*;?\n)+)/m.exec(source)
  const fields = format?.[2].match(/\$\w+/g) ?? []
  const allowed = new Set(['$time_iso8601', '$request_id', '$request_method', '$status', '$body_bytes_sent', '$request_time'])
  if (!format || !fields.length || fields.some(name => !allowed.has(name))) {
    throw new Error(file + ' must limit access logs to operational fields')
  }
  for (const server of source.split(/^server \{/m).slice(1)) {
    const logs = server.match(/^\s*access_log\s+[^;]+;/gm) ?? []
    if (logs.length !== 1 || !logs[0].endsWith(' ' + format[1] + ';')) throw new Error(file + ' uses an unexpected access log')
    const locations = server.split(/^    location /m)
    for (const location of locations.slice(1)) {
      if (!location.includes('proxy_pass')) continue
      for (const header of ['Host $server_name', 'X-Forwarded-Host $server_name', 'X-Forwarded-Port 443', 'Forwarded ""']) {
        if (!location.includes('proxy_set_header ' + header + ';')) throw new Error(file + ' must set ' + header)
      }
      // A local add_header disables inherited add_header directives.
      const policy = location.includes('add_header ') ? location : locations[0]
      for (const header of ['X-Content-Type-Options nosniff', 'X-Frame-Options DENY', 'Referrer-Policy no-referrer']) {
        if (!policy.includes('add_header ' + header + ' always;')) throw new Error(file + ' lacks ' + header)
      }
    }
  }
  const start = source.indexOf(immutableRoute)
  if (start < 0) throw new Error(`${file} does not isolate immutable registry delivery from the catch-all cache policy`)
  const end = source.indexOf('\n    }', start)
  if (end < 0) throw new Error(`${file} immutable registry location is incomplete`)
  const block = source.slice(start, end)
  if (block.includes('no-store')) throw new Error(`${file} appends no-store to immutable registry delivery`)
  if (!block.includes('proxy_pass http://127.0.0.1:4020;')) throw new Error(`${file} immutable registry location does not proxy to GreenField`)
}

process.stdout.write('MODULE-DISTRIBUTION-03 nginx immutable cache contract: PASS\n')
