#!/usr/bin/env node
/**
 * One-off: mint a personal Huly workspace token from email + password.
 *
 * Reads config from a local `.env` file if present, or from environment vars:
 *   HULY_URL, HULY_WORKSPACE, HULY_EMAIL, HULY_PASSWORD
 *
 * Usage:
 *   npm run token
 *   # or, from npm: HULY_URL=... HULY_WORKSPACE=... HULY_EMAIL=... HULY_PASSWORD=... npx -p @mina_ibrahem/huly-mcp huly-mcp-token
 *   # or: HULY_URL=... HULY_WORKSPACE=... HULY_EMAIL=... HULY_PASSWORD=... node get-token.js
 *
 * The token is printed once. Paste it into your MCP config as HULY_TOKEN.
 * Your password is never written to disk by this script.
 */
import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'

const require = createRequire(import.meta.url)
const { getWorkspaceToken } = require('@hcengineering/api-client')

// tiny .env loader (no dependency) — only fills vars not already set
try {
  const env = readFileSync(new URL('./.env', import.meta.url), 'utf8')
  for (const line of env.split('\n')) {
    const m = line.match(/^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.*)\s*$/)
    if (m && process.env[m[1]] === undefined) {
      process.env[m[1]] = m[2].replace(/^["']|["']$/g, '')
    }
  }
} catch { /* no .env file — rely on real env vars */ }

const { HULY_URL, HULY_WORKSPACE, HULY_EMAIL, HULY_PASSWORD } = process.env
if (!HULY_URL || !HULY_WORKSPACE || !HULY_EMAIL || !HULY_PASSWORD) {
  console.error('Missing config. Set HULY_URL, HULY_WORKSPACE, HULY_EMAIL, HULY_PASSWORD')
  console.error('(copy .env.example to .env and fill in HULY_EMAIL + HULY_PASSWORD, then run `npm run token`)')
  process.exit(1)
}

const ws = await getWorkspaceToken(HULY_URL, {
  email: HULY_EMAIL,
  password: HULY_PASSWORD,
  workspace: HULY_WORKSPACE,
})

console.log('\n✅ Your personal Huly workspace token (paste into HULY_TOKEN):\n')
console.log(ws.token)
console.log('\nKeep it private — it grants your Huly access. Re-run this anytime to mint a fresh one.\n')
