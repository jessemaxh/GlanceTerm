import { ApprovalRequest } from './approvals'

/** Never resolved or loaded: the window cancels these navigations and reads
 *  the answer from them, so the page needs no script and no IPC. */
export const ALLOW_URL = 'https://glanceterm-approval.invalid/allow'
/** Allow does nothing until the window has been up this long: a click meant
 *  for something else must not land on it. */
export const ALLOW_DELAY_MS = 1500
export const DENY_URL = 'https://glanceterm-approval.invalid/deny'

/** Every value below comes from the network: keep it one line, bounded, free
 *  of control / bidi characters (which could reorder what the owner reads),
 *  and HTML-escaped. */
export function safeText (value: string, max: number): string {
    const line = value.replace(/[\p{C}\p{Zl}\p{Zp}]/gu, ' ').replace(/\s+/g, ' ').trim()
    const cut = [...line].length > max ? `${[...line].slice(0, max).join('')}…` : line
    return cut.replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`)
}

export function approvalPage (r: ApprovalRequest): string {
    const row = (label: string, value: string) => `<dt>${label}</dt><dd>${value}</dd>`
    return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<title>Allow a new device?</title>
<style>
:root { color-scheme: dark; }
* { box-sizing: border-box; }
body { margin: 0; padding: 22px 24px; background: #1C1F23; color: #E6E8EB; font: 14px/1.45 -apple-system, "Segoe UI", system-ui, sans-serif; cursor: default; user-select: none; }
h1 { font-size: 17px; margin: 0 0 6px; }
p { margin: 0 0 14px; color: #B4BAC2; }
dl { display: grid; grid-template-columns: auto minmax(0, 1fr); gap: 5px 14px; margin: 0 0 14px; }
dt { color: #B4BAC2; } dd { margin: 0; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.code { font: 600 22px/1.2 ui-monospace, Menlo, Consolas, monospace; letter-spacing: 4px; }
nav { display: flex; justify-content: flex-end; gap: 10px; }
a { padding: 8px 16px; border-radius: 7px; text-decoration: none; font-weight: 600; background: #343941; color: #E6E8EB; }
/* Matches ALLOW_DELAY_MS, which is what actually enforces it. */
a.allow { background: #B4432F; color: #fff; animation: arm ${ALLOW_DELAY_MS}ms step-end; }
@keyframes arm { from { opacity: .35; pointer-events: none; } }
a:focus-visible { outline: 2px solid #7FB2FF; outline-offset: 2px; }
</style></head><body>
<h1>Allow a new device to control this Mac?</h1>
<p>It entered the right password. Once allowed, it can view and type into your terminals.</p>
<dl>
${row(r.tailscale ? 'Computer' : 'Computer (unverified)', r.peerName ? safeText(r.peerName, 63) : 'unknown')}
${row('Address', `${safeText(r.ip, 64)}${r.tailscale ? ' (Tailscale)' : ' (local network)'}`)}
${row('Calls itself', safeText(r.name, 80))}
${row('Code', `<span class="code">${safeText(r.code, 8)}</span>`)}
</dl>
<p>Only allow it if the same code is on the device in front of you.</p>
<nav><a class="deny" href="${DENY_URL}">Don't allow</a><a class="allow" tabindex="-1" href="${ALLOW_URL}">Allow</a></nav>
</body></html>`
}
