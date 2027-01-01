# Vendored Engram TypeScript Core SDK

`@engram/core` 0.1.0 is not published in the public npm registry at the supported service pin.
These files are from `sdk/engram-ts/src` at Engram commit `c80441029e27aa43b747a9e3ceee25209eaa1bc7`
(tree `15ed70c05736d88cd24d3bdd715ea1f4fd14a6b0`). The source license is copied here.

Relative TypeScript module specifiers end in `.js` instead of `.ts` for NodeNext. A comment example uses a caller-provided key instead of suggesting an environment key. The port applies repository formatting and a lint annotation to the SDK. The private-recall cryptography and wire logic are unchanged.
The pre-rewrite Git blob identities are:

| File              | Git blob                                   |
| ----------------- | ------------------------------------------ |
| `client.ts`       | `2675c2c454798c260f657ac1656fe00f3810f0b2` |
| `contract.gen.ts` | `c9e18cfad69ea36b11fe0b687f6cec88d6b1145c` |
| `errors.ts`       | `eb7eea9c15734ff95b36a0a01c3d01e0736ea5df` |
| `index.ts`        | `5ef470deb237ba0a5573abbfeff0648b36a7f61f` |
| `types.ts`        | `0a63b8753f4dddd57efaee6c4ea27c1bee84158f` |

The integration only invokes `whoami`, `privacyRecall`, and `remember`. The surrounding transport
rejects any other method/path or origin, and the SDK is not exported from the adapters package.
