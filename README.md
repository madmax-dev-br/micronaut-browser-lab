# Micronaut Browser Lab

A local-first workbench (modeled on **APK Browser Lab** and **iOS Browser Lab**) that **runs, decompiles, debugs, and DI-mocks real Micronaut 4 `.jar` files** using a dual-engine runtime:

1. **Local Java (OpenJDK 21 + JDWP)** — runs the Micronaut JAR on a project-local Adoptium Temurin OpenJDK 21 runtime (`.local-jdk/`, downloadable with one command or directly from the UI), instrumented with a zero-dependency Java agent for Micronaut DI class mocking and full JDWP wire-protocol debugging, exposed directly on `http://127.0.0.1:<port>`.
2. **Browser JS Bytecode VM (Web Worker)** — runs real Java 8–21 `.class` bytecode directly inside an isolated browser Web Worker with zero installation, paired with the optional companion relay (`relay/`) to expose the in-browser Micronaut HTTP server on `127.0.0.1:<port>` and relay outbound HTTP without CORS.

Public site: <https://madmax-dev-br.github.io/micronaut-browser-lab/>

## How it works

```
 .jar file ──► Dual-Engine Runtime (Auto | Local OpenJDK 21 | Browser JS VM)
                  │
                  ├─ Local Java (via relay on 127.0.0.1:8788):
                  │    ├─ Project-local .local-jdk/ OpenJDK 21 (Adoptium Temurin)
                  │    ├─ Java agent: Micronaut DI Class Mocking (stub, spy, custom Java source)
                  │    │    + live route / bean / property introspection
                  │    ├─ Pure Node.js JDWP debugger client (breakpoints, conditions, logpoints,
                  │    │    stepping, locals, watch expressions, exception & field watchpoints)
                  │    └─ HTTP tap proxy on 127.0.0.1:<port> (curl & Workbench HTTP Client)
                  │
                  └─ Browser JS VM (isolated Web Worker):
                       ├─ Lazy ZIP/JAR reader + Java 8–21 .class parser + bytecode decompiler
                       ├─ JVM bytecode interpreter (~205 opcodes + invokedynamic)
                       ├─ In-place SharedArrayBuffer debugger + Code Service (Java, Bytecode, Info)
                       ├─ Micronaut 4 runtime host (DI container + DI Class Mocking, router, filters)
                       └─ Companion Relay service bridge (ws://127.0.0.1:8788/service -> 127.0.0.1:<port>)
```

- **The JAR runs as is.** Real compiled Micronaut 4 shadow/fat JARs (or thin application JARs) execute their own `.class` bytecode for `Application.main`, `@Singleton` constructors, `@PostConstruct`, `@Controller` routes, `@ServerFilter` interceptors, `@Error` handlers, lambdas, streams, and Java 21 records.
- **Interactive Code Browser & Unified Debugger.** Inspect any class in the JAR as readable decompiled **Java**, exact **Bytecode**, or **Info** (hierarchy, annotations, fields, methods), search classes/methods/fields/strings/files, set line/location/exception/field breakpoints with conditions, hit counts, and logpoints, step (`F8` Resume, `F9` Toggle Breakpoint, `F10` Step Over, `F11` Step Into, `Shift+F11` Step Out), inspect/edit locals, evaluate watch expressions, and force early return — across both Local Java (JDWP) and Browser JS VM!
- **Micronaut DI Class Mocking.** Replace or wrap any injectable bean (`stub`, `spy`, or custom Java `source` compiled in-process on Local Java) directly from **Controls › Debugging › Class mocks** or the **"Mock bean"** button in **Beans & Config**. Every mock hit is counted, traced, and reported in **App modified** and Diagnostics.
- **No faked success.** In Browser JS VM strict mode (`off`, default), unimplemented JDK or Micronaut APIs fail explicitly by class, method, descriptor, and Java stack trace. Tolerant mode (`void`, `primitives`, `all`) stubs missing APIs neutrally and lists every stub in the execution log and diagnostics summary.

## Quick start

Requirements: Node.js 22+ (zero npm runtime dependencies).

```sh
npm run setup:java       # optional: downloads project-local OpenJDK 21 into .local-jdk/
npm run build:agent      # compiles the Micronaut DI-mock & introspection Java agent
npm run build:fixtures   # compiles the real Micronaut 4 shadow & thin JAR examples
npm run build            # builds the static site into dist/
make start               # starts the lab page (127.0.0.1:8772) + local relay (127.0.0.1:8788)
```

Or use the Makefile shortcuts: `make setup-java`, `make agent`, `make build`, `make start`.
You can also download OpenJDK 21 directly from the browser UI under **Controls › Execution › Local OpenJDK 21**.

Open <http://127.0.0.1:8772/>, click **Run tasks demo** (or drop your own Micronaut `.jar`), and call the live service directly from your terminal:

```sh
curl -i http://127.0.0.1:8080/health
curl -i http://127.0.0.1:8080/api/tasks
curl -i -X POST -H 'Content-Type: application/json' -H 'X-Actor: cli' \
  -d '{"title":"Hello from terminal","priority":"high"}' \
  http://127.0.0.1:8080/api/tasks
```

## Relay CLI options

```sh
node relay/src/relay.cjs [options]
  --port <n>          Relay control port on 127.0.0.1 (default 8788)
  --service-port <n>  Default exposed Micronaut HTTP port (default 8080)
  --origin <url>      Additional allowed browser lab origin (repeatable)
  --strict-port       Fail instead of picking the next free port if busy
```

Security guarantees (same discipline as `apk-lab-relay`):
- Listens on `127.0.0.1` only.
- Enforces an explicit `Origin` allowlist on `/hello`, `/local-java/*`, outbound proxy, and WebSocket `/service` & `/local-java` upgrades.
- Status page (`http://127.0.0.1:8788/`) checks `Host` against loopback names to prevent DNS rebinding.
- Stores no request/response payloads on disk; uploaded JARs for Local Java live only in ephemeral private temp files deleted immediately on stop/exit.

## Tests & Oracle Verification

```sh
npm test                 # JAR reader, JVM bytecode VM, debugger, class mocks, decompiler, relay, and E2E tests
npm run check:oracle     # runs the exact same Micronaut 4 shadow JAR on OpenJDK 21 (`java -jar`) vs Browser Lab + Relay
npm run check            # syntax check across src/, relay/src/, and scripts/
```

## Honest limits

- The **Browser JS VM** engine is a browser-hosted JVM bytecode interpreter + Micronaut 4 host runtime, not a full HotSpot/Netty server. Features requiring native OS bindings, raw Netty channels, JDBC binary drivers, or custom Java source compilation either fail explicitly by name or require switching to the **Local Java (OpenJDK 21)** engine.
- In-place stepping on the Browser JS VM requires cross-origin isolation (`SharedArrayBuffer`), which `npm run serve` (`scripts/serve.mjs`) enables automatically via `COOP`/`COEP` headers on `127.0.0.1:8772`. Without cross-origin isolation, host-stack stops are reported honestly as snapshots.
- Outbound HTTP from the JAR passes through the lab's network policy (Blocked calls → Endpoint mocks → Allowed hosts → Host redirects → Local Relay / browser `fetch`).

## License

MIT — see [LICENSE](LICENSE).
