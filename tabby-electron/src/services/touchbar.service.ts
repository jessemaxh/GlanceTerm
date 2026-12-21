import deepEqual from 'deep-equal'
import { Subject, asyncScheduler, distinctUntilChanged, map, throttleTime } from 'rxjs'
import { ipcRenderer } from 'electron'
import { Injectable, NgZone } from '@angular/core'
import { AppService, HostAppService, Platform } from 'tabby-core'
import { touchBarLabel } from '../windowChrome'

/** @hidden */
@Injectable({ providedIn: 'root' })
export class TouchbarService {
    private touchbarState$ = new Subject<any>()

    private constructor (
        private app: AppService,
        private hostApp: HostAppService,
        private zone: NgZone,
    ) {
        if (this.hostApp.platform !== Platform.macOS) {
            return
        }
        app.tabsChanged$.subscribe(() => this.update())
        app.activeTabChange$.subscribe(() => this.update())

        app.tabOpened$.subscribe(tab => {
            tab.titleChange$.subscribe(() => this.update())
            tab.activity$.pipe(
                map(x => !x || tab === app.activeTab),
                distinctUntilChanged(),
            ).subscribe(() => this.update())
        })

        ipcRenderer.on('touchbar-selection', (_event, index) => this.zone.run(() => {
            this.app.selectTab(this.app.tabs[index])
        }))

        // A tab title can change every 100 ms (an agent's spinner). Rebuilding
        // the Touch Bar that often costs the main process for nothing.
        this.touchbarState$.pipe(
            throttleTime(1000, asyncScheduler, { leading: true, trailing: true }),
            distinctUntilChanged(deepEqual),
        ).subscribe(state => {
            ipcRenderer.send('window-set-touch-bar', ...state)
        })
    }

    update (): void {
        if (this.hostApp.platform !== Platform.macOS) {
            return
        }

        const tabSegments = this.app.tabs.map(tab => ({
            label: touchBarLabel(tab.title),
            hasActivity: this.app.activeTab !== tab && tab.hasActivity,
        }))

        this.touchbarState$.next([tabSegments, this.app.activeTab ? this.app.tabs.indexOf(this.app.activeTab) : undefined])
    }
}
