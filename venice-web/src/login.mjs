#!/usr/bin/env node
/**
 * venice-web login - stores the venice.ai web session (Clerk `__client` cookie)
 * in a local session file. Nothing is sent anywhere except venice.ai/Clerk.
 *
 *   node src/login.mjs                                  # auto-detect browser
 *   node src/login.mjs --browser brave --profile Default
 *   node src/login.mjs --cookie "__client=…" --ua "Mozilla/5.0 …"
 *   node src/login.mjs --print                          # also print the UA to copy
 */
import { chmodSync, mkdirSync, renameSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { clerkBase, clerkVersion, sessionFile } from './lib/config.mjs'
import { findCookies, clientFromString, veniceAuthFromString } from './lib/cookies.mjs'
import { isCloudflareBlock } from './lib/curl.mjs'
import { clerkHasNoSession, fetchWalletIdentity } from './lib/venice.mjs'
import { log, warn } from './lib/log.mjs'

const args = process.argv.slice(2)
const flag = (name, fallback) => {
  const index = args.indexOf(`--${name}`)
  return index >= 0 ? args[index + 1] : fallback
}

const options = {
  browser: flag('browser'),
  profile: flag('profile'),
  cookie: flag('cookie'),
  userAgent: flag('ua'),
}

const requestHeaders = (client, userAgent) => ({
  'user-agent': userAgent,
  origin: 'https://venice.ai',
  referer: 'https://venice.ai/',
  cookie: `__client=${client}`,
})

/** An error that keeps what Clerk answered, for `clerkHasNoSession()`. */
const clerkFailure = (message, details) => Object.assign(new Error(message), details)

/** Verifies the cookie against Clerk and returns the active session + user. */
async function resolveAccount(client, userAgent) {
  const headers = requestHeaders(client, userAgent)
  const response = await fetch(`${clerkBase}/v1/client${clerkVersion}`, { headers, redirect: 'error' })
  if (!response.ok) {
    throw clerkFailure(`Clerk rejected the session (HTTP ${response.status}); sign in to venice.ai again`, {
      status: response.status,
      challenged: isCloudflareBlock(response.status, response.headers),
    })
  }
  const data = await response.json()
  const sessions = (data.response?.sessions ?? data.client?.sessions ?? []).filter((item) => item.status === 'active')
  const session = sessions[0]
  if (!session) throw clerkFailure('no active Venice session found in those cookies', { noSession: true })
  const user = session.user ?? {}
  const email =
    user.email_addresses?.find((item) => item.id === user.primary_email_address_id)?.email_address ?? user.id ?? 'unknown'
  return { session, email, uid: user.id }
}

async function mint(client, userAgent, sessionId) {
  const response = await fetch(`${clerkBase}/v1/client/sessions/${sessionId}/tokens${clerkVersion}`, {
    method: 'POST',
    headers: { ...requestHeaders(client, userAgent), 'content-type': 'application/x-www-form-urlencoded' },
    body: 'organization_id=&tab_state=focused&force_origin=true',
  })
  if (!response.ok) throw new Error(`could not mint a session token (HTTP ${response.status})`)
  const { jwt } = await response.json()
  const claims = JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString('utf8'))
  return { jwt, expires: claims.exp * 1000 }
}

async function main() {
  let client = null
  let veniceAuth = null
  let userAgent = options.userAgent
  let source = 'manual'

  if (options.cookie) {
    try { client = clientFromString(options.cookie) } catch { /* maybe a wallet cookie only */ }
    try { veniceAuth = veniceAuthFromString(options.cookie) } catch { /* maybe a Clerk cookie only */ }
    if (!client && !veniceAuth) {
      throw new Error('no __client or __venice-auth.session-token cookie found in the given value (copy __client from a clerk.venice.ai request, or __venice-auth.session-token from any venice.ai request)')
    }
  } else {
    const found = findCookies({ browser: options.browser, profile: options.profile })
    client = found.client
    veniceAuth = found.veniceAuth
    userAgent ??= found.userAgent
    source = found.source
  }
  userAgent ??= 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

  if (args.includes('--print')) log(`User-Agent: ${userAgent}`)

  const writeSession = (state) => {
    mkdirSync(path.dirname(sessionFile), { recursive: true })
    const tmp = `${sessionFile}.${randomUUID()}.tmp`
    writeFileSync(tmp, JSON.stringify(state, null, 1), { mode: 0o600 })
    renameSync(tmp, sessionFile)
    chmodSync(sessionFile, 0o600)
  }
  const done = () => {
    log(`session file: ${sessionFile}`)
    warn('keep this file private: it contains a live session cookie.')
  }

  let clerkError = null
  if (client) {
    try {
      const { session, email, uid } = await resolveAccount(client, userAgent)
      const { jwt, expires } = await mint(client, userAgent, session.id)
      writeSession({ version: 1, authType: 'clerk', source, userAgent, client, uid, sessionId: session.id, email, access: jwt, expires })
      log(`signed in as ${email} (via ${source})`)
      done()
      return
    } catch (error) {
      clerkError = error
    }
  }

  // A wallet sign-in leaves the Clerk client signed out (and a stale __client
  // next to a live wallet cookie fails the Clerk check outright), so a Clerk
  // answer that the cookie has no session falls through to the wallet cookie.
  // Anything else (Clerk unreachable, rate limited, failing, behind a
  // Cloudflare challenge, or a mint that failed for an active session) says
  // nothing about the session and surfaces as is: a passing Clerk hiccup must
  // not swap an email account for a wallet one. When both fail, the original
  // Clerk error is the more useful one and is what surfaces.
  if (!veniceAuth || (clerkError && !clerkHasNoSession(clerkError))) {
    if (clerkError) throw clerkError
    throw new Error('no active Venice session found in those cookies')
  }

  try {
    const identity = await fetchWalletIdentity(veniceAuth, userAgent)
    const short = identity.uid.length > 12 ? `${identity.uid.slice(0, 6)}…${identity.uid.slice(-4)}` : identity.uid
    writeSession({ version: 1, authType: 'venice-auth', source, userAgent, veniceAuth, uid: identity.uid, email: identity.email })
    if (clerkError) warn('no usable Clerk session in these cookies; using the wallet session instead')
    log(`signed in as wallet ${short} (via ${source})`)
    done()
  } catch (error) {
    if (clerkError) throw clerkError
    throw error
  }
}

main().catch((error) => {
  warn(`login failed: ${error.message}`)
  process.exit(1)
})
