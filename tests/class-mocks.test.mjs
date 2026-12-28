import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createEngineSession } from '../src/worker.js';
import { defaultConfig, exportConfigBundle, validateConfigBundle } from '../src/config-bundle.js';
import { buildDiagnosticsReport, buildCompactSummary } from '../src/diagnostics.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const tasksFatJar = resolve(root, 'fixtures/jars/micronaut-tasks-demo-all.jar');

test('DI Class Mocking (stub mode): replaces injected bean WITHOUT calling its real constructor or @PostConstruct, supports JSON returns, throws, neutral defaults, hit counting, and live updates', async () => {
  const logs = [];
  const mockHits = [];
  const traces = [];
  const session = createEngineSession({
    onEvent(ev) {
      if (ev.type === 'log') logs.push(ev.entry);
      if (ev.type === 'mock_hit') mockHits.push(ev);
      if (ev.type === 'trace') traces.push(ev.message);
    },
  });

  const initialMocks = [
    {
      id: 'stub-tasks',
      enabled: true,
      className: 'lab.demo.tasks.service.TaskService',
      mode: 'stub',
      methods: [
        {
          name: 'list',
          returnJson: JSON.stringify([
            { id: 101, title: 'Injected Stub Task', done: true, priority: 'high', createdBy: 'mock', createdAt: '2026-01-01T00:00:00Z' },
          ]),
        },
        {
          name: 'get',
          throwClass: 'lab.demo.tasks.service.TaskNotFoundException',
          throwMessage: 'Simulated missing task from stub',
        },
        {
          name: 'getGreeting',
          returnJson: JSON.stringify('Stub Hello'),
        },
      ],
    },
  ];

  const boot = await session.loadAndRun({
    bytes: readFileSync(tasksFatJar),
    fileName: 'micronaut-tasks-demo-all.jar',
    config: {
      execution: { tolerantMode: 'off' },
      debugging: { classMocks: initialMocks },
    },
  });

  // Real TaskService @PostConstruct seed() MUST NOT have run!
  assert.ok(!logs.some((l) => l.message.includes('Seeded 3 initial tasks')), 'Stub mode must bypass real constructor & @PostConstruct');
  const taskServiceBean = boot.beans.find((b) => b.className === 'lab.demo.tasks.service.TaskService');
  assert.equal(taskServiceBean?.mockMode, 'stub');

  // 1. GET /api/tasks -> TaskController runs REAL bytecode and invokes stubbed TaskService.list()!
  const listRes = await session.handleRequest({ method: 'GET', path: '/api/tasks' });
  assert.equal(listRes.status, 200);
  const items = JSON.parse(listRes.bodyText);
  assert.equal(items.length, 1);
  assert.equal(items[0].id, 101);
  assert.equal(items[0].title, 'Injected Stub Task');
  assert.equal(items[0].done, true);

  // 2. GET /api/tasks/5 -> stubbed TaskService.get() throws TaskNotFoundException -> handled by TaskController @Error!
  const errRes = await session.handleRequest({ method: 'GET', path: '/api/tasks/5' });
  assert.equal(errRes.status, 404);
  assert.equal(JSON.parse(errRes.bodyText).error, 'NOT_FOUND');

  // 3. GET /health -> calls unstubbed TaskService.count() & getEnvironment() -> neutral defaults (0 & null) without crashing!
  const healthRes = await session.handleRequest({ method: 'GET', path: '/health' });
  assert.equal(healthRes.status, 200);
  assert.equal(JSON.parse(healthRes.bodyText).tasks, 0);

  // 4. Verify hit counting & mock_hit events
  assert.ok(mockHits.length >= 3, `Expected >=3 mock_hit events, got ${mockHits.length}`);
  assert.ok(traces.some((t) => t.includes('CLASS-MOCK [stub]')));

  // 5. Hot-update stub method rules LIVE without restarting!
  session.updateClassMocks([
    {
      ...initialMocks[0],
      methods: [
        {
          name: 'list',
          returnJson: JSON.stringify([
            { id: 202, title: 'Hot Updated Stub Task', done: false, priority: 'urgent', createdBy: 'live', createdAt: '2026-01-02T00:00:00Z' },
          ]),
        },
        { name: 'count', returnJson: '42' },
      ],
    },
  ]);

  const liveList = await session.handleRequest({ method: 'GET', path: '/api/tasks' });
  assert.equal(liveList.status, 200);
  assert.equal(JSON.parse(liveList.bodyText)[0].id, 202);

  const liveHealth = await session.handleRequest({ method: 'GET', path: '/health' });
  assert.equal(JSON.parse(liveHealth.bodyText).tasks, 42);

  const stats = session.runtime.getClassMockStats();
  assert.equal(stats.length, 1);
  assert.ok(stats[0].hits >= 5, `Expected accumulated hits >= 5, got ${stats[0].hits}`);
});

test('DI Class Mocking (stub mode) can inject a mock for an unimplemented interface/class with no real bean definition', async () => {
  const session = createEngineSession();
  await session.loadAndRun({
    bytes: readFileSync(tasksFatJar),
    fileName: 'micronaut-tasks-demo-all.jar',
  });

  // Add stub mock for a synthetic external interface not present as a @Singleton bean in the JAR
  session.updateClassMocks([
    {
      id: 'stub-ext',
      enabled: true,
      className: 'com.synthetic.ExternalPaymentGateway',
      mode: 'stub',
      methods: [
        { name: 'charge', returnJson: '"approved-tx-99"' },
      ],
    },
  ]);

  const bean = await session.runtime.getBean('com/synthetic/ExternalPaymentGateway');
  assert.ok(bean);
  assert.equal(session.vm.isInstanceOf(bean, 'com/synthetic/ExternalPaymentGateway'), true);

  const res = await session.vm.invoke(
    'com/synthetic/ExternalPaymentGateway',
    'charge',
    '(I)Ljava/lang/String;',
    bean,
    [500],
    false
  );
  assert.equal(session.vm.readString(res), 'approved-tx-99');
});

test('DI Class Mocking (spy mode): keeps real bean & delegates unconfigured methods while intercepting configured methods and supporting live toggle', async () => {
  const logs = [];
  const session = createEngineSession({
    onEvent(ev) {
      if (ev.type === 'log') logs.push(ev.entry);
    },
  });

  await session.loadAndRun({
    bytes: readFileSync(tasksFatJar),
    fileName: 'micronaut-tasks-demo-all.jar',
    config: {
      debugging: {
        classMocks: [
          {
            id: 'spy-tasks',
            enabled: true,
            className: 'lab.demo.tasks.service.TaskService',
            mode: 'spy',
            methods: [
              { name: 'getGreeting', returnJson: '"Spied Greeting"' },
              { name: 'delete', throwClass: 'java.lang.IllegalStateException', throwMessage: 'Deletes locked by spy' },
            ],
          },
        ],
      },
    },
  });

  // Real bean constructor & @PostConstruct DID run!
  assert.ok(logs.some((l) => l.message.includes('Seeded 3 initial tasks')), 'Spy mode must run real bean initialization');

  // Unconfigured method list() delegates to REAL bytecode and returns all 3 seeded tasks!
  const listRes = await session.handleRequest({ method: 'GET', path: '/api/tasks' });
  assert.equal(listRes.status, 200);
  assert.equal(JSON.parse(listRes.bodyText).length, 3);

  // Configured method getGreeting() is intercepted by spy!
  const greetRes = await session.handleRequest({ method: 'GET', path: '/api/greet/Spy' });
  assert.equal(greetRes.status, 200);
  assert.equal(greetRes.bodyText, 'Spied Greeting, Spy!');

  // Configured method delete() throws configured exception!
  const delRes = await session.handleRequest({ method: 'DELETE', path: '/api/tasks/1' });
  assert.equal(delRes.status, 500);
  assert.match(delRes.bodyText, /Deletes locked by spy/);

  // Disable spy live -> real delete() works again!
  session.updateClassMocks([
    {
      id: 'spy-tasks',
      enabled: false,
      className: 'lab.demo.tasks.service.TaskService',
      mode: 'spy',
      methods: [
        { name: 'getGreeting', returnJson: '"Spied Greeting"' },
        { name: 'delete', throwClass: 'java.lang.IllegalStateException', throwMessage: 'Deletes locked by spy' },
      ],
    },
  ]);

  const realDel = await session.handleRequest({ method: 'DELETE', path: '/api/tasks/1' });
  assert.equal(realDel.status, 204);
});

test('DI Class Mocking (source mode): explicitly reports Local Java (OpenJDK 21) requirement with zero faked success', async () => {
  const session = createEngineSession();
  await assert.rejects(
    () => session.loadAndRun({
      bytes: readFileSync(tasksFatJar),
      fileName: 'micronaut-tasks-demo-all.jar',
      config: {
        debugging: {
          classMocks: [
            {
              id: 'src-mock',
              enabled: true,
              className: 'lab.demo.tasks.service.TaskService',
              mode: 'source',
              javaSource: 'package lab.demo.tasks.service; public class TaskService {}',
              methods: [],
            },
          ],
        },
      },
    }),
    /Local Java \(OpenJDK 21\)/
  );
});

test('config-bundle validates execution.engine and debugging.classMocks (backward-compatible) and diagnostics reports engine, mocks & debugger state', () => {
  const def = defaultConfig();
  assert.equal(def.execution.engine, 'auto');
  assert.deepEqual(def.debugging.classMocks, []);

  // Backward compatibility: older v1 config without engine or classMocks imports cleanly
  const legacyValid = validateConfigBundle({
    schema: 'micronaut-browser-lab-config-v1',
    config: {
      execution: { tolerantMode: 'void' },
      debugging: { methodOverrides: [] },
    },
  });
  assert.equal(legacyValid.ok, true);
  assert.equal(legacyValid.config.execution.engine, 'auto');
  assert.deepEqual(legacyValid.config.debugging.classMocks, []);

  // Valid roundtrip with engine + classMocks
  def.execution.engine = 'local-java';
  def.debugging.classMocks = [
    {
      id: 'm1',
      enabled: true,
      className: 'com.example.FooService',
      mode: 'spy',
      methods: [{ name: 'bar', descriptor: '()Ljava/lang/String;', returnJson: '"ok"' }],
      hits: 3,
    },
  ];
  const exported = exportConfigBundle(def);
  const reimported = validateConfigBundle(JSON.stringify(exported));
  assert.equal(reimported.ok, true);
  assert.equal(reimported.config.execution.engine, 'local-java');
  assert.equal(reimported.config.debugging.classMocks.length, 1);
  assert.equal(reimported.config.debugging.classMocks[0].mode, 'spy');

  // Invalid engine or mock mode rejected cleanly
  assert.equal(
    validateConfigBundle({ schema: 'micronaut-browser-lab-config-v1', config: { execution: { engine: 'invalid' } } }).ok,
    false
  );
  assert.equal(
    validateConfigBundle({
      schema: 'micronaut-browser-lab-config-v1',
      config: { debugging: { classMocks: [{ className: 'com.example.A', mode: 'bogus' }] } },
    }).ok,
    false
  );

  // Diagnostics report & compact summary include engine, javaVersion, classMocks, and debuggerState
  const diagInput = {
    status: 'running',
    engine: 'browser-js',
    javaVersion: '21.0.12-lab',
    appName: 'demo',
    port: 8080,
    tolerantMode: 'off',
    classMocks: def.debugging.classMocks,
    debuggerState: { attached: true, engine: 'browser-js', paused: true, held: ['1'], inPlace: true, breakpoints: [{ id: 'bp1' }] },
  };
  const report = buildDiagnosticsReport(diagInput);
  assert.match(report, /Engine: browser-js \(Java 21\.0\.12-lab\)/);
  assert.match(report, /Active DI Class Mocks \(1\)/);
  assert.match(report, /\[spy\] com\.example\.FooService \(1 method rule, hits=3\)/);
  assert.match(report, /Debugger: attached \(engine=browser-js, paused=true, held=1, inPlace=true, breakpoints=1\)/);

  const compact = buildCompactSummary(diagInput);
  assert.match(compact, /ENGINE: browser-js \(Java 21\.0\.12-lab\)/);
  assert.match(compact, /CLASS MOCKS: 1/);
  assert.match(compact, /DEBUGGER: attached \(paused, breakpoints=1\)/);

  // Local Java memory shape (usedHeapBytes/maxHeapBytes/loadedClasses without heapObjects/instructions)
  // + debuggerController.state() shape (boolean held, channel, stops)
  const localDiagInput = {
    status: 'running',
    engine: 'local-java',
    javaVersion: '21.0.5',
    appName: 'demo',
    port: 8080,
    tolerantMode: 'off',
    memory: { usedHeapBytes: 32 * 1024 * 1024, maxHeapBytes: 512 * 1024 * 1024, loadedClasses: 1420 },
    classMocks: def.debugging.classMocks,
    debuggerState: { attached: true, engine: 'local-java', paused: true, held: true, channel: true, stops: [{ thread: '1' }], breakpoints: [{ id: 'bp1' }] },
  };
  const localReport = buildDiagnosticsReport(localDiagInput);
  assert.match(localReport, /Engine: local-java \(Java 21\.0\.5\)/);
  assert.match(localReport, /Memory: 32\.00 MiB \/ 512\.00 MiB heap, 1420 loaded classes/);
  assert.match(localReport, /Debugger: attached \(engine=local-java, paused=true, held=1, inPlace=true, breakpoints=1\)/);

  const localCompact = buildCompactSummary(localDiagInput);
  assert.match(localCompact, /ENGINE: local-java \(Java 21\.0\.5\)/);
  assert.match(localCompact, /MEMORY: 32\.00 MiB \/ 512\.00 MiB heap \(1420 classes\)/);
});
