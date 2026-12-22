import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createEngineSession } from '../src/worker.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const tasksFatJar = resolve(root, 'fixtures/jars/micronaut-tasks-demo-all.jar');
const calcFatJar = resolve(root, 'fixtures/jars/micronaut-calculator-demo-all.jar');

test('Runs real Micronaut 4 Tasks Shadow JAR end-to-end (DI, CRUD, Filter, @Error, Streams, Outbound Mocks/Blocks)', async () => {
  const logs = [];
  const network = [];
  const session = createEngineSession({
    onEvent(ev) {
      if (ev.type === 'log') logs.push(ev.entry);
      if (ev.type === 'network') network.push(ev.entry);
    },
  });

  const boot = await session.loadAndRun({
    bytes: readFileSync(tasksFatJar),
    fileName: 'micronaut-tasks-demo-all.jar',
    config: {
      service: { propertiesText: 'app.greeting=Ola Micronaut Lab\napp.environment=unit-test' },
      execution: { tolerantMode: 'off' },
    },
  });

  assert.equal(boot.appName, 'micronaut-tasks-demo');
  assert.equal(boot.port, 8080);
  assert.ok(boot.routes.length >= 10, `Expected >=10 routes, got ${boot.routes.length}`);
  assert.equal(boot.stubbedApis.length, 0, 'Strict mode must run with zero stubs');
  assert.ok(logs.some((l) => l.message.includes('Seeded 3 initial tasks')));

  // 1. GET /health + verify @ServerFilter response headers
  const health = await session.handleRequest({ method: 'GET', path: '/health' });
  assert.equal(health.status, 200);
  assert.equal(health.headers['X-Micronaut-Service'], 'micronaut-tasks-demo');
  assert.equal(health.headers['X-Request-Path'], '/health');
  const healthJson = JSON.parse(health.bodyText);
  assert.equal(healthJson.status, 'UP');
  assert.equal(healthJson.tasks, 3);
  assert.equal(healthJson.environment, 'unit-test');

  // 2. GET /api/tasks (seeded 3 tasks, sorted by id via Comparator.comparingLong)
  const listAll = await session.handleRequest({ method: 'GET', path: '/api/tasks' });
  assert.equal(listAll.status, 200);
  const allTasks = JSON.parse(listAll.bodyText);
  assert.equal(allTasks.length, 3);
  assert.deepEqual(allTasks.map((t) => t.id), [1, 2, 3]);
  assert.equal(allTasks[1].done, true);

  // 3. GET /api/tasks?done=false&q=bytecode (exercises Optional.map/filter/orElse + Stream.filter lambdas!)
  const filtered = await session.handleRequest({ method: 'GET', path: '/api/tasks', query: 'done=false&q=bytecode' });
  assert.equal(filtered.status, 200);
  const filteredTasks = JSON.parse(filtered.bodyText);
  assert.equal(filteredTasks.length, 1);
  assert.equal(filteredTasks[0].id, 1);

  // 4. POST /api/tasks with custom header X-Actor
  const created = await session.handleRequest({
    method: 'POST',
    path: '/api/tasks',
    headers: { 'Content-Type': 'application/json', 'X-Actor': 'raphael' },
    bodyText: JSON.stringify({ title: 'Verify real bytecode', priority: 'URGENT' }),
  });
  assert.equal(created.status, 201);
  assert.equal(created.headers['X-Created-By'], 'raphael');
  const createdTask = JSON.parse(created.bodyText);
  assert.equal(createdTask.id, 4);
  assert.equal(createdTask.priority, 'urgent');
  assert.equal(createdTask.createdBy, 'raphael');

  // 5. PUT /api/tasks/4
  const updated = await session.handleRequest({
    method: 'PUT',
    path: '/api/tasks/4',
    headers: { 'Content-Type': 'application/json' },
    bodyText: JSON.stringify({ done: true }),
  });
  assert.equal(updated.status, 200);
  assert.equal(JSON.parse(updated.bodyText).done, true);

  // 6. GET /api/tasks/stats
  const stats = await session.handleRequest({ method: 'GET', path: '/api/tasks/stats' });
  const statsJson = JSON.parse(stats.bodyText);
  assert.equal(statsJson.total, 4);
  assert.equal(statsJson.completed, 2);
  assert.equal(statsJson.pending, 2);
  assert.equal(statsJson.greeting, 'Ola Micronaut Lab');

  // 7. DELETE /api/tasks/4 -> 204, then GET /api/tasks/4 -> 404 via @Error(TaskNotFoundException)
  const del = await session.handleRequest({ method: 'DELETE', path: '/api/tasks/4' });
  assert.equal(del.status, 204);

  const notFound = await session.handleRequest({ method: 'GET', path: '/api/tasks/4' });
  assert.equal(notFound.status, 404);
  const nfJson = JSON.parse(notFound.bodyText);
  assert.equal(nfJson.error, 'NOT_FOUND');
  assert.equal(nfJson.taskId, 4);

  // 8. POST /api/tasks with blank title -> 400 via @Error(IllegalArgumentException)
  const badReq = await session.handleRequest({
    method: 'POST',
    path: '/api/tasks',
    bodyText: JSON.stringify({ title: '   ' }),
  });
  assert.equal(badReq.status, 400);
  assert.equal(JSON.parse(badReq.bodyText).error, 'BAD_REQUEST');

  // 9. GET /api/greet/World?shout=true (text/plain + @Value override)
  const greet = await session.handleRequest({ method: 'GET', path: '/api/greet/World', query: 'shout=true' });
  assert.equal(greet.status, 200);
  assert.equal(greet.bodyText, 'OLA MICRONAUT LAB, WORLD!');

  // 10. Outbound java.net.http.HttpClient with Endpoint Mock vs Blocked Call (Block wins over Mock!)
  session.updateConfig({
    network: {
      mocks: [{ method: 'GET', url: 'https://api.example.invalid/v1/status', status: 200, body: '{"remote":"ok"}', enabled: true }],
      blocked: [],
    },
  });
  const upstreamMocked = await session.handleRequest({ method: 'GET', path: '/api/upstream' });
  assert.equal(upstreamMocked.status, 200);
  const upJson = JSON.parse(upstreamMocked.bodyText);
  assert.equal(upJson.ok, true);
  assert.equal(upJson.upstreamStatus, 200);
  assert.equal(upJson.upstreamBody, '{"remote":"ok"}');

  // Add a block rule -> must beat the mock immediately!
  session.updateConfig({
    network: {
      mocks: [{ method: 'GET', url: 'https://api.example.invalid/v1/status', status: 200, body: '{"remote":"ok"}', enabled: true }],
      blocked: [{ kind: 'host', host: 'api.example.invalid', enabled: true }],
    },
  });
  const upstreamBlocked = await session.handleRequest({ method: 'GET', path: '/api/upstream' });
  assert.equal(upstreamBlocked.status, 502);
  const blkJson = JSON.parse(upstreamBlocked.bodyText);
  assert.equal(blkJson.ok, false);
  assert.match(blkJson.message, /blocked by user rule/i);
});

test('Runs real Micronaut 4 Calculator Shadow JAR (BigDecimal, Sieve of Eratosthenes, POST record stats)', async () => {
  const session = createEngineSession();
  const boot = await session.loadAndRun({
    bytes: readFileSync(calcFatJar),
    fileName: 'micronaut-calculator-demo-all.jar',
    config: { execution: { tolerantMode: 'off' } },
  });

  assert.equal(boot.appName, 'micronaut-calculator-demo');
  assert.equal(boot.port, 8082);

  const div = await session.handleRequest({ method: 'GET', path: '/calc/op/div', query: 'a=10&b=3' });
  assert.equal(div.status, 200);
  assert.equal(JSON.parse(div.bodyText).result, '3.333333');

  const divZero = await session.handleRequest({ method: 'GET', path: '/calc/op/div', query: 'a=10&b=0' });
  assert.equal(divZero.status, 400);
  assert.equal(JSON.parse(divZero.bodyText).error, 'DIVISION_BY_ZERO');

  const primes = await session.handleRequest({ method: 'GET', path: '/calc/primes/30' });
  assert.equal(primes.status, 200);
  assert.deepEqual(JSON.parse(primes.bodyText).primes, [2, 3, 5, 7, 11, 13, 17, 19, 23, 29]);

  const stats = await session.handleRequest({
    method: 'POST',
    path: '/calc/stats',
    bodyText: JSON.stringify({ values: [10, 20, 30, 40] }),
  });
  assert.equal(stats.status, 200);
  const s = JSON.parse(stats.bodyText);
  assert.equal(s.count, 4);
  assert.equal(s.sum, 100);
  assert.equal(s.mean, 25);
  assert.equal(s.min, 10);
  assert.equal(s.max, 40);
});
