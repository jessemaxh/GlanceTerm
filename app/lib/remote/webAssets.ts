// Static files of the browser client, inlined into main.js at build time
// (webpack `?raw` → asset/source, `?inline` → asset/inline data URL; see
// webpack.config.main.mjs) so nothing has to be located on disk at runtime.
import indexHtml from './web/index.html?raw'
import setupHtml from './web/setup.html?raw'
import appJs from './web/app.js?raw'
import termSafetyJs from './web/term-safety.js?raw'
import tabUtilsJs from './web/tab-utils.js?raw'
import styleCss from './web/style.css?raw'
import swJs from './web/sw.js?raw'
import manifest from './web/manifest.webmanifest?raw'
import xtermJs from '@xterm/xterm/lib/xterm.js?raw'
import xtermCss from '@xterm/xterm/css/xterm.css?raw'
import logoSvg from '../../assets/logo.svg?raw'
import icon256 from '../../../build/icons/256x256.png?inline'

import type { WebAsset } from './remoteHost'

function dataUrlToBuffer (url: string): Buffer {
    return Buffer.from(url.slice(url.indexOf(',') + 1), 'base64')
}

let cache: Record<string, WebAsset> | null = null

export function webAssets (): Record<string, WebAsset> {
    cache ??= {
        '/index.html': { type: 'text/html; charset=utf-8', body: indexHtml },
        // Only for the plain-HTTP setup listener (not routed on HTTPS).
        '/setup.html': { type: 'text/html; charset=utf-8', body: setupHtml },
        '/app.js': { type: 'text/javascript; charset=utf-8', body: appJs },
        '/term-safety.js': { type: 'text/javascript; charset=utf-8', body: termSafetyJs },
        '/tab-utils.js': { type: 'text/javascript; charset=utf-8', body: tabUtilsJs },
        '/style.css': { type: 'text/css; charset=utf-8', body: styleCss },
        '/sw.js': { type: 'text/javascript; charset=utf-8', body: swJs },
        '/manifest.webmanifest': { type: 'application/manifest+json; charset=utf-8', body: manifest },
        '/xterm.js': { type: 'text/javascript; charset=utf-8', body: xtermJs },
        '/xterm.css': { type: 'text/css; charset=utf-8', body: xtermCss },
        '/icon.svg': { type: 'image/svg+xml', body: logoSvg },
        '/icon-256.png': { type: 'image/png', body: dataUrlToBuffer(icon256) },
    }
    return cache
}
