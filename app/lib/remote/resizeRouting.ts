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
 * Run a remote-access hook so that it can never break the user's own
 * terminal path: any throw is swallowed (and reported as false).
 */
export function safely (fn: () => void): boolean {
    try {
        fn()
        return true
    } catch {
        return false
    }
}

/**
 * The renderer's `pty:resize`. Feature off → resize the PTY directly, exactly
 * as before. Feature on → it is only the mini's size report; the observer
 * arbitrates. The mini size is recorded either way so that turning the
 * feature on/off later knows what the mini wants. If the observer throws,
 * the PTY is resized directly as if the feature were off.
 */
export function routeResize (pty: ResizablePty, observer: PtyObserver | null, id: string, cols: number, rows: number): void {
    pty.setMiniSize(cols, rows)
    if (!observer || !safely(() => observer.reportMiniSize(id, cols, rows))) {
        pty.resize(cols, rows)
    }
}
