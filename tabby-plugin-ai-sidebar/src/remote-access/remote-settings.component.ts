import { Component, OnDestroy, OnInit } from '@angular/core'
import { NgbActiveModal } from '@ng-bootstrap/ng-bootstrap'
import { Subscription } from 'rxjs'

import { RemoteAccessConfig, RemoteBridgeService, RemoteNetwork, RemoteStatus } from './remote-bridge.service'

/**
 * Remote Access settings (AI sidebar gear → Remote Access): account
 * (username + password), enable + port, approved networks, the local CA
 * (fingerprint, regenerate), optional tailnet certificate, devices.
 */
@Component({
    selector: 'gt-remote-settings',
    template: `
        <div class="content-box p-3 gt-remote">
            <div class="d-flex align-items-center mb-2">
                <h3 class="m-0">Remote Access</h3>
                <button type="button" class="btn-close btn-close-white ms-auto" aria-label="Close" (click)="modal.dismiss()"></button>
            </div>
            <p class="text-muted small mb-3">
                View and type into this Mac's tabs from a browser on another device — on a network you approve
                below (home Wi-Fi / Ethernet), or anywhere through <b>Tailscale</b>. Every connection is HTTPS,
                and a browser must log in with the username and password set here.
            </p>

            <div *ngIf="!bridge.available" class="alert alert-warning small">Remote Access needs the desktop app.</div>

            <!-- Account -->
            <div class="border rounded p-3 mb-3" *ngIf="status as s">
                <strong>Account</strong>
                <span class="small text-muted ms-2" *ngIf="s.account.set">
                    {{ s.account.username }} · password set {{ s.account.changedAt | date:'mediumDate' }}
                </span>
                <div class="d-flex gap-2 mt-2 flex-wrap">
                    <input class="form-control form-control-sm" style="max-width: 12em" placeholder="username" autocomplete="off"
                           [value]="username" (input)="username = val($event)"/>
                    <input class="form-control form-control-sm" style="max-width: 14em" type="password" placeholder="new password (8+ chars)" autocomplete="new-password"
                           [value]="password" (input)="password = val($event)"/>
                    <input class="form-control form-control-sm" style="max-width: 14em" type="password" placeholder="repeat password" autocomplete="new-password"
                           [value]="password2" (input)="password2 = val($event)"/>
                    <button class="btn btn-sm btn-primary" [disabled]="savingPassword" (click)="savePassword(s)">
                        {{ s.account.set ? 'Change password' : 'Set password' }}
                    </button>
                </div>
                <div class="small mt-1" [class.text-danger]="!passwordResult.ok" [class.text-success]="passwordResult.ok" *ngIf="passwordResult">{{ passwordResult.message }}</div>
                <div class="small text-muted mt-1" *ngIf="s.account.set">Changing the password signs out every device; each must then be allowed here again.</div>
                <div class="small text-warning mt-1" *ngIf="s.loginLockedUntil">
                    Logins are paused after repeated wrong passwords (until {{ s.loginLockedUntil | date:'shortTime' }}).
                    <button class="btn btn-link btn-sm p-0 align-baseline" (click)="unlock()">Allow logins again</button>
                </div>
            </div>

            <!-- Enable + status + networks: one block. Each network row carries
                 its approval checkbox and, when served, its URL(s). -->
            <div class="border rounded p-3 mb-3">
                <div class="d-flex align-items-center flex-wrap gap-3">
                    <label class="form-check-label" [class.text-muted]="!status?.account?.set">
                        <input type="checkbox" class="form-check-input me-1" [checked]="cfg.enabled"
                               [disabled]="!status?.account?.set && !cfg.enabled" (change)="toggle($event)"/>
                        Enable remote access
                    </label>
                    <span class="small text-muted" *ngIf="!status?.account?.set">Set a password first.</span>
                    <label class="small d-flex align-items-center gap-2 ms-auto">
                        Port
                        <input type="number" class="form-control form-control-sm" style="width: 6.5em" min="1024" max="65534"
                               [value]="cfg.port" (change)="setPort($event)"/>
                    </label>
                </div>
                <ng-container *ngIf="status as s">
                    <div class="small mt-2 d-flex align-items-center">
                        <span class="gt-dot" [attr.data-state]="s.state"></span>
                        <ng-container [ngSwitch]="s.state">
                            <span *ngSwitchCase="'off'" class="text-muted">Off</span>
                            <span *ngSwitchCase="'starting'">Starting…</span>
                            <span *ngSwitchCase="'listening'">Listening — open an address below on the other device</span>
                            <span *ngSwitchDefault class="text-warning">{{ s.message }}</span>
                        </ng-container>
                        <button class="btn btn-sm btn-outline-secondary ms-auto" [disabled]="refreshing" (click)="refreshNetworks()"
                                title="Networks are rechecked every 30 s; click to check now (e.g. right after Tailscale connects)">
                            {{ refreshing ? 'Checking…' : 'Refresh' }}
                        </button>
                    </div>
                    <div *ngIf="s.state === 'listening' && s.message" class="small text-warning">{{ s.message }}</div>

                    <div class="mt-2">
                        <div *ngIf="!s.networks.length && !missingApproved(s).length" class="small text-muted">No private network on this Mac right now.</div>
                        <div *ngFor="let n of s.networks" class="gt-net small">
                            <div class="form-check mb-0">
                                <input class="form-check-input" type="checkbox" [id]="'gt-net-' + n.key" [checked]="n.approved"
                                       (change)="approve(n, $event, s)"/>
                                <label class="form-check-label" [for]="'gt-net-' + n.key">
                                    {{ n.label }}
                                    <span class="badge bg-success ms-1" *ngIf="n.kind === 'tailscale'">WireGuard</span>
                                    <span class="badge bg-warning text-dark ms-1" *ngIf="isNew(n)">new, not approved</span>
                                    <span class="text-muted ms-1" *ngIf="!n.recommended && !n.approved">(not recommended)</span>
                                </label>
                            </div>
                            <div *ngFor="let e of endpointsOf(s, n.key)" class="gt-url">
                                <code class="user-select-all">{{ e.url }}</code>
                                <button class="btn btn-link btn-sm p-0 ms-2 align-baseline" (click)="copy(e.url)">copy</button>
                            </div>
                        </div>
                        <!-- Approved but absent right now (e.g. Tailscale disconnected):
                             the approval is kept and serving resumes when it is back. -->
                        <div *ngFor="let key of missingApproved(s)" class="gt-net small text-muted">
                            <div class="form-check mb-0">
                                <input class="form-check-input" type="checkbox" [id]="'gt-net-' + key" checked
                                       title="Untick to forget this network" (change)="forget(key, s)"/>
                                <label class="form-check-label" [for]="'gt-net-' + key">
                                    {{ missingLabel(key) }} — not connected
                                </label>
                            </div>
                        </div>
                    </div>

                    <div class="small text-muted mt-2">
                        Only ticked networks are served. Anyone on a served network can reach the login page, so tick only
                        networks you trust (your home Wi-Fi, Tailscale). A network that appears later is not served until you tick it.
                    </div>
                    <div *ngIf="s.state === 'listening' && s.setupPort" class="small text-muted mt-1">
                        First time on a device? <code>http://&lt;address&gt;:{{ s.setupPort }}/</code> only explains how to
                        install the certificate (no login there).
                    </div>
                    <div *ngIf="s.connected.length" class="small text-muted mt-1">
                        {{ s.connected.length }} browser{{ s.connected.length === 1 ? '' : 's' }} connected
                        ({{ visibleCount(s) }} visible)
                    </div>
                </ng-container>
            </div>

            <!-- Certificates -->
            <div class="border rounded p-3 mb-3" *ngIf="status as s">
                <strong>Certificate authority</strong>
                <p class="small text-muted mb-1 mt-1">
                    Connections use HTTPS with a certificate from this Mac's own certificate authority. Install the CA once on
                    each device you log in from (the login page has a download link and step-by-step instructions) and
                    check that its fingerprint matches this one. A browser that hasn't trusted it shows a certificate
                    warning — install the CA instead of clicking through. The CA is restricted to private-network IP
                    addresses, so it can't vouch for any website. On macOS, in Keychain Access set <b>only</b>
                    “Secure Sockets Layer (SSL)” to <i>Always Trust</i> — not “When using this certificate”.
                </p>
                <div class="alert alert-warning small py-2" *ngIf="s.caNotice">{{ s.caNotice }}</div>
                <div class="small" *ngIf="s.ca">
                    SHA-256 fingerprint:<br>
                    <code class="user-select-all gt-fp">{{ s.ca.fingerprint }}</code>
                    <div class="mt-1">
                        <button class="btn btn-sm btn-outline-secondary me-2" (click)="bridge.revealCa()">Show CA file</button>
                        <button class="btn btn-sm btn-outline-danger" (click)="regenerateCa()">Regenerate CA…</button>
                    </div>
                </div>
                <div class="small text-muted" *ngIf="!s.ca">Created when remote access is first enabled.</div>

                <hr class="my-2">
                <div class="d-flex align-items-center">
                    <strong class="small">Tailscale certificate (optional)</strong>
                    <span class="ms-2 small" *ngIf="s.tlsNames.length">✓ {{ s.tlsNames.join(', ') }} · valid until {{ s.tlsValidTo | date:'mediumDate' }}</span>
                    <button class="btn btn-sm btn-outline-secondary ms-auto" [disabled]="fetchingCert" (click)="fetchCert()">
                        {{ fetchingCert ? 'Requesting…' : (s.tlsNames.length ? 'Renew' : 'Get from Tailscale') }}
                    </button>
                </div>
                <div class="small text-muted">
                    With HTTPS certificates enabled for your tailnet, the Tailscale address is served under its
                    <code>*.ts.net</code> name with a publicly trusted certificate — no CA install needed there.
                    Tailscale must already be connected (logged in); GlanceTerm never starts a Tailscale login and only
                    runs the Tailscale command when you click this button.
                </div>
                <div class="small text-warning" *ngIf="s.tlsProblem">{{ s.tlsProblem }}</div>
                <div class="small" [class.text-danger]="!certResult.ok" [class.text-success]="certResult.ok" *ngIf="certResult">{{ certResult.message }}</div>
                <details class="small">
                    <summary class="text-muted">Use a certificate from elsewhere</summary>
                    <div class="d-flex gap-2 mt-2">
                        <input class="form-control form-control-sm" placeholder="certificate (.crt / .pem) path" [value]="cfg.tlsCertPath" (change)="setPath('tlsCertPath', $event)"/>
                        <input class="form-control form-control-sm" placeholder="private key path" [value]="cfg.tlsKeyPath" (change)="setPath('tlsKeyPath', $event)"/>
                    </div>
                </details>
            </div>

            <!-- Devices -->
            <div class="border rounded p-3" *ngIf="status as s">
                <strong>Signed-in devices</strong>
                <div *ngIf="!s.devices.length" class="small text-muted mt-1">None yet. Tab screens start being mirrored once a device logs in.</div>
                <div *ngFor="let d of s.devices" class="d-flex align-items-center py-2 border-bottom">
                    <div class="flex-grow-1 small" style="min-width: 0">
                        <div>
                            <b *ngIf="d.peerName">{{ d.peerName }}</b>
                            <span [class.text-muted]="d.peerName" [class.ms-1]="d.peerName">{{ browserLabel(d) }}</span>
                            <span *ngIf="isConnected(s, d.id)" class="badge bg-success ms-1">connected</span>
                            <span *ngIf="d.expiresAt <= now()" class="badge bg-secondary ms-1">expired</span>
                        </div>
                        <div class="text-muted text-truncate" [title]="d.userAgent">
                            <ng-container *ngIf="d.lastIp; else noIp">{{ d.lastIp }}<span *ngIf="isTailnetIp(d.lastIp)"> (Tailscale)</span></ng-container>
                            <ng-template #noIp>IP unknown until it connects again</ng-template> ·
                            signed in {{ d.createdAt | date:'mediumDate' }} · last seen {{ d.lastSeenAt | date:'short' }} ·
                            expires {{ d.expiresAt | date:'mediumDate' }}
                        </div>
                    </div>
                    <button class="btn btn-sm btn-outline-danger ms-2" (click)="revoke(d.id, d.name)">Revoke</button>
                </div>
            </div>
        </div>
    `,
    styles: [`
        /* Readable sizes: the bootstrap .small (12px) and 0.9em code (11px)
           were too small for URLs and help text. */
        .gt-remote { font-size: 15px; }
        .gt-remote .small { font-size: 14px; }
        .gt-remote code { font-size: 14px; }
        .gt-remote .text-muted { color: #B4BAC2 !important; opacity: 1; }
        .gt-remote .badge { font-size: 12px; }
        .gt-remote .btn-sm, .gt-remote .form-control-sm { font-size: 14px; }
        .gt-remote .btn-link.btn-sm { font-size: 13px; }
        .gt-fp { word-break: break-all; }
        .gt-net { padding: 3px 0; }
        .gt-url { padding-left: 1.5em; }
        .gt-dot { display: inline-block; width: 8px; height: 8px; border-radius: 50%; margin-right: 6px; background: #6B7178; }
        .gt-dot[data-state="listening"] { background: #54D183; }
        .gt-dot[data-state="starting"] { background: #5B9EF5; }
        .gt-dot[data-state="no-network"], .gt-dot[data-state="no-password"], .gt-dot[data-state="error"] { background: #FF9F45; }
    `],
})
export class RemoteSettingsComponent implements OnInit, OnDestroy {
    status: RemoteStatus | null = null
    fetchingCert = false
    refreshing = false
    certResult: { ok: boolean, message: string } | null = null
    username = ''
    password = ''
    password2 = ''
    savingPassword = false
    passwordResult: { ok: boolean, message: string } | null = null
    private sub?: Subscription

    constructor (public modal: NgbActiveModal, public bridge: RemoteBridgeService) { }

    get cfg (): RemoteAccessConfig {
        return this.bridge.settings
    }

    ngOnInit (): void {
        this.sub = this.bridge.status$.subscribe(s => {
            this.status = s
            if (s?.account.username && !this.username) {
                this.username = s.account.username
            }
        })
        void this.bridge.refreshStatus()
    }

    ngOnDestroy (): void {
        this.sub?.unsubscribe()
    }

    val (ev: Event): string {
        return (ev.target as HTMLInputElement).value
    }

    now (): number {
        return Date.now()
    }

    async savePassword (s: RemoteStatus): Promise<void> {
        this.passwordResult = null
        if (this.password !== this.password2) {
            this.passwordResult = { ok: false, message: 'The passwords don\'t match' }
            return
        }
        if (s.account.set && !confirm('Change the password? Every signed-in device will be signed out.')) {
            return
        }
        this.savingPassword = true
        try {
            const r = await this.bridge.setPassword(this.username, this.password)
            this.passwordResult = r?.ok
                ? { ok: !r.message, message: r.message ?? (s.account.set ? 'Password changed — all devices signed out' : 'Password set') }
                : { ok: false, message: r?.message ?? 'Failed' }
            if (r?.ok) {
                this.password = ''
                this.password2 = ''
            }
        } finally {
            this.savingPassword = false
        }
    }

    unlock (): void {
        void this.bridge.unlockLogin()
    }

    async toggle (ev: Event): Promise<void> {
        await this.bridge.setEnabled((ev.target as HTMLInputElement).checked)
        await this.bridge.refreshStatus()
    }

    async setPort (ev: Event): Promise<void> {
        const port = Number((ev.target as HTMLInputElement).value)
        if (Number.isInteger(port) && port >= 1024 && port <= 65534) {
            await this.bridge.update({ port })
        }
    }

    async setPath (key: 'tlsCertPath' | 'tlsKeyPath', ev: Event): Promise<void> {
        await this.bridge.update({ [key]: (ev.target as HTMLInputElement).value.trim() })
    }

    isNew (n: RemoteNetwork): boolean {
        return !n.approved && this.cfg.networksReviewed && !this.cfg.knownNetworks.includes(n.key)
    }

    async approve (n: RemoteNetwork, ev: Event, s: RemoteStatus): Promise<void> {
        const on = (ev.target as HTMLInputElement).checked
        if (on && !n.recommended && !confirm(`Serve remote access on "${n.label}"? Anyone on that network can reach the login page.`)) {
            (ev.target as HTMLInputElement).checked = false
            return
        }
        await this.bridge.setNetworkApproved(n.key, on, s.networks.map(x => x.key))
        setTimeout(() => void this.bridge.refreshStatus(), 300)
    }

    /** URLs served for one network (several when the tailnet cert has names). */
    endpointsOf (s: RemoteStatus, key: string): RemoteStatus['endpoints'] {
        return s.state === 'listening' ? s.endpoints.filter(e => e.networkKey === key) : []
    }

    /** Approved networks that are not on this Mac right now. */
    missingApproved (s: RemoteStatus): string[] {
        return this.cfg.approvedNetworks.filter(k => !s.networks.some(n => n.key === k))
    }

    /** "Chrome on Mac" → "Chrome 158 on Mac" (two browsers of the same
     *  kind on different machines usually differ in version). */
    browserLabel (d: { name: string, userAgent: string }): string {
        const m = /(Edg|OPR|Firefox|Chrome|Version)\/(\d+)/.exec(d.userAgent)
        const kind = d.name.split(' ')[0]
        if (!m || !d.name.includes(' on ')) {
            return d.name
        }
        return d.name.replace(kind, `${kind} ${m[2]}`)
    }

    isTailnetIp (ip: string): boolean {
        const m = /^100\.(\d+)\./.exec(ip)
        return !!m && Number(m[1]) >= 64 && Number(m[1]) <= 127
    }

    missingLabel (key: string): string {
        return key === 'tailscale' ? 'Tailscale' : key.split('|').join(' ')
    }

    async forget (key: string, s: RemoteStatus): Promise<void> {
        await this.bridge.setNetworkApproved(key, false, s.networks.map(x => x.key))
        setTimeout(() => void this.bridge.refreshStatus(), 300)
    }

    async refreshNetworks (): Promise<void> {
        this.refreshing = true
        try {
            await this.bridge.refreshNetworks()
        } finally {
            this.refreshing = false
        }
    }

    async regenerateCa (): Promise<void> {
        if (confirm('Regenerate the certificate authority? Every device must download and trust the new CA again (they stay signed in, but browsers will show certificate warnings until then).')) {
            await this.bridge.regenerateCa()
        }
    }

    async fetchCert (): Promise<void> {
        this.fetchingCert = true
        this.certResult = null
        try {
            this.certResult = await this.bridge.fetchCert()
        } finally {
            this.fetchingCert = false
        }
    }

    revoke (id: string, name: string): void {
        if (confirm(`Revoke "${name}"? It is disconnected now. To come back it has to log in and be allowed here again.`)) {
            void this.bridge.revoke(id)
        }
    }

    copy (text: string): void {
        void navigator.clipboard.writeText(text)
    }

    isConnected (s: RemoteStatus, id: string): boolean {
        return s.connected.some(c => c.deviceId === id)
    }

    visibleCount (s: RemoteStatus): number {
        return s.connected.filter(c => c.visible).length
    }
}
