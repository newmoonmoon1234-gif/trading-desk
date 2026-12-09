// Minimal in-memory stand-in for the Cloudflare `agents` SDK (package
// `agents`, NOT installed in this working copy). It is used ONLY by the
// test files via test/stub-agents-hooks.mjs, which redirects the bare
// specifier "agents" to this file with module.register().
//
// How the stub works:
//   * `Agent` is a plain base class: constructor(ctx, env) stores
//     ctx/env; setState(state) REPLACES this.state wholesale —
//     exactly like the real agents SDK (agents 0.34.1:
//     `this._state.set(state, "server")`). It does NOT merge: a
//     setState call that forgets `...this.state` wipes every other
//     field, in tests as in production. (The stub used to
//     shallow-merge, which hid the OperationsRoom wipe that broke
//     wallet login with "no_challenge" — appendEvent replaced the
//     whole room state and deleted the just-issued challenge.)
//     Unlike the real SDK it does NOT initialise this.state from
//     initialState (class fields initialise after super() returns),
//     so each test must set `instance.state =
//     structuredClone(instance.initialState)` after construction.
//   * `getAgentByName(binding, name)` is async, like the real SDK
//     (agents 0.34.1 declares it as returning
//     Promise<DurableObjectStub<T>>), and returns a Promise of the
//     instance the test registered in `__stubRegistry` under that exact
//     binding object. Callers MUST await it: the old synchronous stub
//     let un-awaited calls work in tests while they broke live with
//     "<method> is not a function".
//     Tests build a fake `env` whose DO bindings are distinct `{}`s
//     and register one MonitorAgent / ExecutorAgent / OperationsRoom
//     instance per binding before exercising the code under test.
//   * No Durable Object storage, no SQLite, no network: state lives
//     only in the instance. A test that wants "restart" behaviour must
//     construct a fresh instance and re-hydrate state by hand.
//   * The real SDK is still required for production: tests that pass
//     here prove the state-machine logic, not SDK wiring.
export class Agent {
  constructor(ctx, env) {
    this.ctx = ctx ?? null;
    this.env = env || {};
    this.state = undefined;
  }

  setState(state) {
    // Production parity: the real agents SDK replaces the whole
    // state (see agents 0.34.1 Agent.setState). Callers must spread
    // ...this.state themselves when they only change some fields.
    this.state = state;
  }
}

export const __stubRegistry = new Map();

export async function getAgentByName(binding, name) {
  const instance = __stubRegistry.get(binding);
  if (!instance) {
    throw new Error(`No stub Agent registered for binding "${name}"`);
  }
  return instance;
}

export function __resetStubRegistry() {
  __stubRegistry.clear();
}
