import { lookup as dnsLookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import ipaddr from 'ipaddr.js'

export const FETCH_REQUEST = 'chemclaw:web-fetch'
export const FETCH_CANCEL = 'chemclaw:web-fetch-cancel'
export const FETCH_RESULT = 'chemclaw:web-fetch-result'
export const BODY_CHARS = 48_000
export const BROWSER_TIMEOUT_MS = 9_000

const GLOBAL_IPV6 = ipaddr.parseCIDR('2000::/3')
const hostOf = value => value.replace(/^\[|\]$/gu, '').replace(/\.$/u, '').toLowerCase()

function isPublicAddress(address) {
  if (!isIP(address)) return false
  const ip = ipaddr.process(address)
  return ip.range() === 'unicast' && (ip.kind() === 'ipv4' || ip.match(GLOBAL_IPV6))
}

export function publicUrl(value) {
  if (typeof value !== 'string' || value.length > 2048) throw new Error('Provide a public HTTP or HTTPS URL')
  const url = new URL(value)
  if (!['http:', 'https:'].includes(url.protocol) || url.port || url.username || url.password) {
    throw new Error('Use HTTP or HTTPS on its standard port without credentials')
  }
  const host = hostOf(url.hostname)
  if (isIP(host) ? !isPublicAddress(host) : !host.includes('.') || /\.(?:localhost|local|internal|home\.arpa)$/u.test(host)) {
    throw new Error('The automatic fetch provider reads public addresses only')
  }
  return url
}

// Return the checked records to the caller to use for the actual connection.
// Resolving again after validation would permit an address change between checks.
export async function publicAddresses(hostname, lookup = dnsLookup) {
  const host = hostOf(hostname)
  const family = isIP(host)
  const records = family ? [{ address: host, family }] : await lookup(host, { all: true })
  if (!records.length || records.some(record => !isPublicAddress(record.address) || isIP(record.address) !== record.family)) {
    throw Object.assign(new Error('The hostname did not resolve exclusively to public addresses'), { code: 'WEB_BLOCKED_URL' })
  }
  return records
}
