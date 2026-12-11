import { Component, OnDestroy, OnInit } from '@angular/core'
import { NgbActiveModal } from '@ng-bootstrap/ng-bootstrap'
import { Subscription } from 'rxjs'

import { RemoteAccessConfig, RemoteBridgeService, RemoteStatus } from './remote-bridge.service'

/**
 * Remote Access settings (AI sidebar gear → Remote Access). Toggle + port,
 * live server status, HTTPS certificate, pairing code, paired devices.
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
                View and type into this Mac's tabs from a browser on another device — on the same
                Wi-Fi / LAN, or anywhere through <b>Tailscale</b>. The server listens only on this Mac's
                private addresses (home network and Tailscale), never on a public one. Anyone on the same
                network can open the page, but they can't see or do anything without pairing with a
                one-time code shown here.
            </p>

            <div *ngIf="!bridge.available" class="alert alert-warning small">Remote Access needs the desktop app.</div>

            <div class="border rounded p-3 mb-3">
                <div class="d-flex align-items-center flex-wrap gap-3">
                    <label class="form-check-label">
                        <input type="checkbox" class="form-check-input me-1" [checked]="cfg.enabled" (change)="toggle($event)"/>
                        Enable remote access
                    </label>
                    <label class="small d-flex align-items-center gap-2 ms-auto">
                        Port
                        <input type="number" class="form-control form-control-sm" style="width: 6.5em" min="1024" max="65535"
                               [value]="cfg.port" (change)="setPort($event)"/>
                    </label>
                </div>
                <div class="small mt-2" *ngIf="status as s">
                    <span class="gt-dot" [attr.data-state]="s.state"></span>
                    <ng-container [ngSwitch]="s.state">
                        <span *ngSwitchCase="'off'" class="text-muted">Off</span>
                        <span *ngSwitchCase="'starting'">Starting…</span>
                        <span *ngSwitchCase="'listening'">Listening — open one of these on the other device:</span>
                        <span *ngSwitchDefault class="text-warning">{{ s.message }}</span>
                    </ng-container>
                    <div *ngIf="s.state === 'listening' && s.message" class="text-warning">{{ s.message }}</div>
                    <table *ngIf="s.state === 'listening'" class="mt-1 gt-endpoints">
                        <tr *ngFor="let e of s.endpoints">
                            <td class="text-muted pe-2">{{ e.kind === 'tailscale' ? 'Tailscale' : 'Wi-Fi / LAN' }}<span *ngIf="e.iface"> ({{ e.iface }})</span></td>
                            <td><code class="user-select-all">{{ e.url }}</code></td>
                            <td><button class="btn btn-link btn-sm p-0 ms-2 align-baseline" (click)="copy(e.url)">copy</button></td>
                            <td class="text-muted ps-2">{{ e.secure ? 'HTTPS' : 'HTTP' }}</td>
                        </tr>
                    </table>
                    <div *ngIf="s.state === 'listening'" class="text-muted mt-1">
                        Wi-Fi / LAN addresses only work on the same network; use the Tailscale one when away.
                    </div>
                    <div *ngIf="s.connected.length" class="text-muted mt-1">
                        {{ s.connected.length }} browser{{ s.connected.length === 1 ? '' : 's' }} connected
                        ({{ visibleCount(s) }} visible)
                    </div>
                </div>
            </div>

            <div class="border rounded p-3 mb-3" *ngIf="status as s">
                <div class="d-flex align-items-center mb-1">
                    <strong>HTTPS (optional, Tailscale only)</strong>
                    <span class="ms-2 small" *ngIf="s.secure">
                        ✓ {{ s.tlsNames.join(', ') }} · valid until {{ s.tlsValidTo | date:'mediumDate' }}
                    </span>
                    <button class="btn btn-sm btn-outline-secondary ms-auto" [disabled]="fetchingCert" (click)="fetchCert()">
                        {{ fetchingCert ? 'Requesting…' : (s.secure ? 'Renew certificate' : 'Get certificate from Tailscale') }}
                    </button>
                </div>
                <div class="small text-warning" *ngIf="s.tlsProblem">{{ s.tlsProblem }}</div>
                <div class="small" [class.text-danger]="!certResult.ok" [class.text-success]="certResult.ok" *ngIf="certResult">{{ certResult.message }}</div>
                <p class="small text-muted mb-1 mt-1">
                    Plain-network (Wi-Fi / LAN) addresses are always served over HTTP: everything works,
                    but the browser won't allow system notifications or "Install app" there — you get an
                    in-page sound and a title badge instead. On an untrusted Wi-Fi prefer Tailscale.
                    With a Tailscale certificate, the Tailscale address is served over HTTPS under the
                    certificate's name (notifications + Install app work). To get one, turn on
                    <i>HTTPS Certificates</i> in the Tailscale
                    admin console (DNS page), then click the button above — or run
                    <code class="user-select-all">tailscale cert --cert-file ~/.glanceterm/remote-tls/HOST.crt --key-file ~/.glanceterm/remote-tls/HOST.key HOST</code>
                    with your machine's MagicDNS name as HOST. Certificates last 90 days.
                </p>
                <details class="small">
                    <summary class="text-muted">Use a certificate from elsewhere</summary>
                    <div class="d-flex gap-2 mt-2">
                        <input class="form-control form-control-sm" placeholder="certificate (.crt / .pem) path" [value]="cfg.tlsCertPath" (change)="setPath('tlsCertPath', $event)"/>
                        <input class="form-control form-control-sm" placeholder="private key path" [value]="cfg.tlsKeyPath" (change)="setPath('tlsKeyPath', $event)"/>
                    </div>
                </details>
            </div>

            <div class="border rounded p-3 mb-3" *ngIf="status as s">
                <div class="d-flex align-items-center">
                    <strong>Pair a browser</strong>
                    <button class="btn btn-sm btn-primary ms-auto" [disabled]="!cfg.enabled" (click)="newCode()">
                        {{ s.pairing ? 'New code' : 'Show pairing code' }}
                    </button>
                    <button class="btn btn-sm btn-outline-secondary ms-2" *ngIf="s.pairing" (click)="cancelCode()">Cancel</button>
                </div>
                <div *ngIf="s.pairing as p" class="mt-2 text-center">
                    <div class="gt-code user-select-all">{{ p.code.slice(0, 3) }} {{ p.code.slice(3) }}</div>
                    <div class="small text-muted">Open the address above on the other device and enter this code.
                        Expires in {{ remaining(p.expiresAt) }} · single use.</div>
                </div>
                <div *ngIf="s.pairingLockedUntil" class="small text-warning mt-2">
                    Too many wrong codes — pairing is locked for {{ remaining(s.pairingLockedUntil) }}.
                </div>
                <div *ngIf="!cfg.enabled" class="small text-muted mt-1">Enable remote access first.</div>
                <div *ngIf="cfg.enabled && !s.devices.length" class="small text-muted mt-1">
                    Tab screens start being mirrored for browsers once the first device is paired.
                </div>
            </div>

            <div class="border rounded p-3" *ngIf="status as s">
                <strong>Paired devices</strong>
                <div *ngIf="!s.devices.length" class="small text-muted mt-1">None yet.</div>
                <div *ngFor="let d of s.devices" class="d-flex align-items-center py-2 border-bottom">
                    <div class="flex-grow-1 small" style="min-width: 0">
                        <div>
                            {{ d.name }}
                            <span *ngIf="isConnected(s, d.id)" class="badge bg-success ms-1">connected</span>
                        </div>
                        <div class="text-muted text-truncate" [title]="d.userAgent">
                            paired {{ d.createdAt | date:'mediumDate' }} · last seen {{ d.lastSeenAt | date:'short' }}
                        </div>
                    </div>
                    <button class="btn btn-sm btn-outline-danger ms-2" (click)="revoke(d.id, d.name)">Revoke</button>
                </div>
            </div>
        </div>
    `,
    styles: [`
        .gt-remote code { font-size: 0.9em; }
        .gt-endpoints td { padding: 1px 0; vertical-align: baseline; }
        .gt-code { font: 600 2.2rem/1.2 ui-monospace, Menlo, monospace; letter-spacing: 0.25em; margin: 4px 0; }
        .gt-dot { display: inline-block; width: 8px; height: 8px; border-radius: 50%; margin-right: 6px; background: #6B7178; }
        .gt-dot[data-state="listening"] { background: #54D183; }
        .gt-dot[data-state="starting"] { background: #5B9EF5; }
        .gt-dot[data-state="no-lan-address"], .gt-dot[data-state="error"] { background: #FF9F45; }
    `],
})
export class RemoteSettingsComponent implements OnInit, OnDestroy {
    status: RemoteStatus | null = null
    fetchingCert = false
    certResult: { ok: boolean, message: string } | null = null
    private sub?: Subscription
    private ticker?: ReturnType<typeof setInterval>

    constructor (public modal: NgbActiveModal, public bridge: RemoteBridgeService) { }

    get cfg (): RemoteAccessConfig {
        return this.bridge.settings
    }

    ngOnInit (): void {
        this.sub = this.bridge.status$.subscribe(s => { this.status = s })
        void this.bridge.refreshStatus()
        // Re-render the code countdown; also expires the code display.
        this.ticker = setInterval(() => {
            if (this.status?.pairing && this.status.pairing.expiresAt <= Date.now()) {
                void this.bridge.refreshStatus()
            }
        }, 1000)
    }

    ngOnDestroy (): void {
        this.sub?.unsubscribe()
        if (this.ticker) {
            clearInterval(this.ticker)
        }
    }

    async toggle (ev: Event): Promise<void> {
        await this.bridge.update({ enabled: (ev.target as HTMLInputElement).checked })
    }

    async setPort (ev: Event): Promise<void> {
        const port = Number((ev.target as HTMLInputElement).value)
        if (Number.isInteger(port) && port >= 1024 && port <= 65535) {
            await this.bridge.update({ port })
        }
    }

    async setPath (key: 'tlsCertPath' | 'tlsKeyPath', ev: Event): Promise<void> {
        await this.bridge.update({ [key]: (ev.target as HTMLInputElement).value.trim() })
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

    newCode (): void { void this.bridge.newCode() }
    cancelCode (): void { void this.bridge.cancelCode() }

    revoke (id: string, name: string): void {
        if (confirm(`Revoke "${name}"? It is disconnected now and has to pair again.`)) {
            void this.bridge.revoke(id)
        }
    }

    copy (text: string): void {
        void navigator.clipboard.writeText(text)
    }

    remaining (at: number): string {
        const s = Math.max(0, Math.round((at - Date.now()) / 1000))
        return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
    }

    isConnected (s: RemoteStatus, id: string): boolean {
        return s.connected.some(c => c.deviceId === id)
    }

    visibleCount (s: RemoteStatus): number {
        return s.connected.filter(c => c.visible).length
    }
}
