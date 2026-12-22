/**
 * Test-only stand-in for `tabby-core`. The real package is resolved from its
 * built output, which CI's plugin-test job does not build, so tests that load
 * middleware would fail to resolve it. Only what those tests touch is here.
 */
export class SubscriptionContainer {
    subscribe (): void { /* unused in tests */ }
    cancelAll (): void { /* unused in tests */ }
}
