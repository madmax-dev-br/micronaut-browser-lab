# Micronaut Browser Lab

A browser lab (modeled on **APK Browser Lab** and **iOS Browser Lab**) that **runs real Micronaut 4 `.jar` files inside a browser Web Worker**, paired with a local companion relay (`relay/`) that **exposes the in-browser Micronaut HTTP service on a real `127.0.0.1:<port>` address on your machine** and relays outbound HTTP calls without CORS errors.

Public site: <https://madmax-dev-br.github.io/micronaut-browser-lab/>

## How it works

```
 .jar file ──► Browser Web Worker (isolated from the UI thread)
                  ├─ Fast lazy ZIP/JAR reader (synchronous RFC 1951 inflate)
                  ├─ Java 8–21 .class parser + bytecode disassembler
                  ├─ JVM bytecode interpreter (~205 opcodes + invokedynamic:
                  │    StringConcatFactory, LambdaMetafactory, ObjectMethods records)
                  ├─ JDK 21 host stdlib (java.lang, util, streams, time, math, io, net.http, SLF4J, Jackson)
                  └─ Micronaut 4 runtime host (DI container, YAML/properties, @Controller router,
                       @ServerFilter, @Error handlers, virtual EmbeddedServer)
 page ◄──► Local Relay (127.0.0.1:8788, Node 22+, zero dependencies)
                  ├─ ws://127.0.0.1:8788/service ──► binds http://127.0.0.1:<port> on this machine
                  │    (curl, browsers, Postman, local apps hit the Micronaut JAR running in the tab!)
                  └─ http://127.0.0.1:8788/?url=… ──► CORS-free outbound HTTP relay for HttpClient
```

- **The JAR runs as is.** Real compiled Micronaut 4 shadow/fat JARs (or thin application JARs) execute their own `.class` bytecode for `Application.main`, `@Singleton` constructors, `@PostConstruct`, `@Controller` routes, `@ServerFilter` interceptors, `@Error` handlers, lambdas, streams, and Java 21 records.
- **No faked success.** Unimplemented JDK or Micronaut APIs fail explicitly by class, method, descriptor, and Java stack trace in strict mode (`off`, default). Tolerant mode (`void`, `primitives`, `all`) stubs missing APIs neutrally and lists every stub in the execution log and diagnostics summary.
- **Machine exposure via local relay.** Start the companion relay (`make relay` or `make start`), open the lab, and run any Micronaut JAR. The page auto-discovers the relay and binds `http://127.0.0.1:<port>` (e.g. `http://127.0.0.1:8080`) on your machine so you can call the service with `curl` or any local client.

## Quick start

Requirements: Node.js 22+ (JDK 21 is only required to rebuild the sample Micronaut 4 JARs or run the OpenJDK oracle check).

```sh
npm run build:fixtures   # compiles the real Micronaut 4 shadow & thin JAR examples
npm run build            # builds the static site into dist/
make start               # starts the lab page (127.0.0.1:8772) + local relay (127.0.0.1:8788)
```

Then open <http://127.0.0.1:8772/>, click **Run tasks demo** (or drop your own Micronaut `.jar`), and call the live service directly from your terminal:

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
- Enforces an explicit `Origin` allowlist on `/hello`, outbound proxy, and WebSocket `/service` upgrades.
- Status page (`http://127.0.0.1:8788/`) checks `Host` against loopback names to prevent DNS rebinding.
- Stores nothing on disk; all traffic lives in memory only.

## Tests & Oracle Verification

```sh
npm test                 # JAR reader, JVM bytecode VM, Micronaut 4 runtime, relay, and machine E2E tests
npm run check:oracle     # runs the exact same Micronaut 4 shadow JAR on OpenJDK 21 (`java -jar`) vs Browser Lab + Relay
npm run check            # syntax check across worker, UI, and relay
```

## Honest limits

- This is a browser-hosted JVM bytecode interpreter + Micronaut 4 host runtime, not a full HotSpot/Netty server.
- Features that depend on native OS bindings, raw Netty `ByteBuf`/Epoll/KQueue channels, JDBC binary database drivers, gRPC/HTTP2, or unimplemented JDK internals fail explicitly by name (or can be explored via tolerant mode).
- Outbound HTTP from the JAR uses `java.net.http.HttpClient` through the lab's network policy (Blocked calls → Endpoint mocks → Allowed hosts → Host redirects → Local Relay / browser `fetch`).

## License

MIT — see [LICENSE](LICENSE).
