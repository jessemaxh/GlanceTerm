import { distinctUntilChanged, map } from 'rxjs'
import { ipcRenderer } from 'electron'
import { Injectable, NgZone } from '@angular/core'
import { AppService, HostAppService, Platform } from 'tabby-core'
import { TouchBarSender, touchBarLabel, touchBarTabIndex } from '../windowChrome'

/** @hidden */
@Injectable({ providedIn: 'root' })
export class TouchbarService {
    // A tab title can change every 100 ms (an agent's spinner); see
    // TouchBarSender for what is sent when.
    private sender = new TouchBarSender((state, urgent) => {
        ipcRenderer.send('window-set-touch-bar', state.segments, state.selectedIndex, urgent)
    })

    private constructor (
        private app: AppService,
        private hostApp: HostAppService,
        private zone: NgZone,
    ) {
        if (this.hostApp.platform !== Platform.macOS) {
            return
        }
        // Tabs opened, closed, moved or selected: show at once.
        app.tabsChanged$.subscribe(() => this.update(true))
        app.activeTabChange$.subscribe(() => this.update(true))

        app.tabOpened$.subscribe(tab => {
            tab.titleChange$.subscribe(() => this.update())
            tab.activity$.pipe(
                map(x => !x || tab === app.activeTab),
                distinctUntilChanged(),
            ).subscribe(() => this.update())
        })

        ipcRenderer.on('touchbar-selection', (_event, index) => this.zone.run(() => {
            // Labels can lag the tab list; ignore a tap on a segment that
            // no longer names a tab.
            const i = touchBarTabIndex(index, this.app.tabs.length)
            if (i !== null) {
                this.app.selectTab(this.app.tabs[i])
            }
        }))
    }

    update (layoutChanged = false): void {
        if (this.hostApp.platform !== Platform.macOS) {
            return
        }

        const tabSegments = this.app.tabs.map(tab => ({
            label: touchBarLabel(tab.title),
            hasActivity: this.app.activeTab !== tab && tab.hasActivity,
        }))

        this.sender.push({
            segments: tabSegments,
            selectedIndex: this.app.activeTab ? this.app.tabs.indexOf(this.app.activeTab) : undefined,
        }, layoutChanged)
    }
}
