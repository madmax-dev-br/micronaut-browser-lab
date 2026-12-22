# Project rules (Micronaut Browser Lab)

Standing rules for every session and every contributor. They override convenience.

## What this is
A static web page that runs a real Micronaut 4 `.jar` (Java 8–21 bytecode) inside the browser's Web Worker, paired with an optional local companion relay (`relay/`) that exposes the in-browser Micronaut HTTP server on a real `127.0.0.1:<port>` address on the machine and relays outbound HTTP/TCP requests without CORS.

## No app-specific code or names
- Nothing specific to a third-party or user application goes into the repository: no package names, company/product names, business-domain strings, or special cases for a tested JAR.
- Describe every gap by the JDK or Micronaut API it requires, and test with synthetic fixtures compiled here.
- Never copy third-party JARs or proprietary artifacts into the repo or `dist/`.

## No faked success
- The JAR's own `.class` bytecode executes faithfully in the JVM interpreter. Never hard-code endpoint responses or pretend a controller ran when it did not.
- An unimplemented JDK or Micronaut API fails explicitly with its class name, method name, descriptor, and Java stack trace.
- In tolerant mode (`void`, `primitives`, `all`), missing APIs return neutral defaults (void, 0, false, null) and are recorded explicitly as `STUB-VOID` / `STUB-RETURN` in the execution log and diagnostics summary — never silently.
- Method return overrides, endpoint mocks, blocked calls, and host redirects are strictly user-configured debugging tools, never shipped by default, always counted, shown on the page, and listed in diagnostics.

## Runs everywhere & privacy
- Zero external runtime dependencies, no telemetry, no analytics, no third-party CDNs/fonts/scripts.
- `src/` runs inside browser Web Workers and Node tests: never use `process.*` or Node-only APIs in `src/`.
- The local relay (`relay/`) listens on `127.0.0.1` only, enforces an explicit Origin allowlist on HTTP and WebSocket upgrades, protects its status page against DNS rebinding, and stores no request/response payloads on disk.

## Evidence
- Any claim that a Micronaut JAR runs faithfully must be backed by automated tests and an oracle comparison running the exact same compiled Micronaut 4 shadow JAR on OpenJDK 21 (`java -jar`) vs Micronaut Browser Lab + local relay.
- No local home-directory paths in committed files or `dist/`.
