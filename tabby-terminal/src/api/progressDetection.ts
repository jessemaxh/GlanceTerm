/**
 * The `NN%` output heuristic behind `terminal.detectProgress` (off by default
 * in GlanceTerm). Returns the progress to show, null to clear it, or
 * undefined to leave it as it is.
 *
 * A chunk without a percentage leaves the progress alone: programs that
 * redraw several lines interleave chunks with and without one, which made the
 * bar flap on every write. Stale heuristic progress is cleared by
 * BaseTabComponent 5 s after the last update instead. On the alternate
 * screen (full-screen programs) the heuristic is off and clears what it set.
 */
export function progressFromOutput (data: string, alternateScreenActive: boolean): number | null | undefined {
    if (alternateScreenActive) {
        return null
    }
    const percentageMatch = /(^|[^\d])(\d+(\.\d+)?)%([^\d]|$)/.exec(data)
    if (!percentageMatch) {
        return undefined
    }
    const percentage = percentageMatch[3] ? parseFloat(percentageMatch[2]) : parseInt(percentageMatch[2])
    return percentage > 0 && percentage <= 100 ? percentage : undefined
}
