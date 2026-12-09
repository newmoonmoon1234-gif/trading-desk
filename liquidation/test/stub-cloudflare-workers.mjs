// Test-only replacement for the Cloudflare Workers runtime module.
// Production imports resolve to the real platform module; this class is
// used only by Node's module.register() hook during the test suite.
export class DurableObject {
  constructor(ctx, env) {
    this.ctx = ctx ?? null;
    this.env = env ?? {};
  }
}
