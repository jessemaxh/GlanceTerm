/**
 * Hooks the PTY layer calls while remote access is running. PTYManager holds
 * `PtyObserver | null`; null (the default, and always when the feature is
 * off) means no headless mirrors and no resize arbitration.
 */
export interface PtyObserver {
    onPtySpawn: (id: string, cols: number, rows: number) => void
    onPtyData: (id: string, data: Buffer) => void
    onPtyExit: (id: string) => void
    /** The mini's renderer asked for this size; the observer decides the
     *  actual PTY size (smallest visible viewer). */
    reportMiniSize: (id: string, cols: number, rows: number) => void
}

export interface ResizablePty {
    setMiniSize: (cols: number, rows: number) => void
    resize: (cols: number, rows: number) => void
}

/**
 * The renderer's `pty:resize`. Feature off → resize the PTY directly, exactly
 * as before. Feature on → it is only the mini's size report; the observer
 * arbitrates. The mini size is recorded either way so that turning the
 * feature on/off later knows what the mini wants.
 */
export function routeResize (pty: ResizablePty, observer: PtyObserver | null, id: string, cols: number, rows: number): void {
    pty.setMiniSize(cols, rows)
    if (observer) {
        observer.reportMiniSize(id, cols, rows)
    } else {
        pty.resize(cols, rows)
    }
}
