import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker as NodeWorker } from 'node:worker_threads';
import { JarArchive } from '../src/zip/jar-reader.js';
import { Jvm } from '../src/jvm/vm.js';
import { registerStdlib } from '../src/jvm/stdlib/index.js';
import { JavaDebugger } from '../src/jvm/debugger.js';
import { createCodeService, runCodeService } from '../src/jvm/code-service.js';
import { createDebugChannelBuffer, sendDebugCommand, SharedDebugChannel } from '../src/jvm/debug-channel.js';
import { createEngineSession } from '../src/worker.js';
import { MicronautWorkerClient } from '../src/worker-client.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const tasksFatJar = resolve(root, 'fixtures/jars/micronaut-tasks-demo-all.jar');
const calcFatJar = resolve(root, 'fixtures/jars/micronaut-calculator-demo-all.jar');

function createEventWaiter() {
  const events = [];
  const waiters = [];
  return {
    events,
    push(ev) {
      events.push(ev);
      for (let i = waiters.length - 1; i >= 0; i--) {
        if (waiters[i].pred(ev)) {
          const w = waiters.splice(i, 1)[0];
          w.resolve(ev);
        }
      }
    },
    waitFor(pred, timeoutMs = 5000) {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Timed out waiting for debugger event')), timeoutMs);
        waiters.push({
          pred,
          resolve(ev) {
            clearTimeout(timer);
            resolve(ev);
          },
        });
      });
    },
  };
}

test('Zero hot-path cost when detached & clean detach restores every method mask', async () => {
  const session = createEngineSession();
  await session.loadAndRun({
    bytes: readFileSync(calcFatJar),
    fileName: 'micronaut-calculator-demo-all.jar',
  });

  // 1. Baseline never attached
  assert.equal(session.vm.debugger, null);
  const res1 = await session.handleRequest({ method: 'GET', path: '/calc/primes/50' });
  assert.equal(res1.status, 200);
  const baselineInstructions = res1.memory.instructions;

  // 2. Attached with a breakpoint in an unrelated method (health())
  session.debugAttach();
  await session.debug('set-breakpoint', {
    breakpoint: { type: 'entry', method: 'Llab/demo/calc/CalcController;->health()Ljava/util/Map;' },
  });
  const res2 = await session.handleRequest({ method: 'GET', path: '/calc/primes/50' });
  assert.equal(res2.status, 200);
  assert.equal(res2.memory.instructions, baselineInstructions, 'Unrelated breakpoint must not alter instruction count');

  // Verify CalcController.primes has NO _debugMask while health has one
  const calcCls = session.vm.classes.get('lab/demo/calc/CalcController');
  assert.ok(calcCls.methods.get('health()Ljava/util/Map;')._debugMask instanceof Uint8Array);
  assert.equal(calcCls.methods.get('primes(I)Ljava/util/Map;')._debugMask ?? null, null);

  // 3. Detach cleans up everything
  await session.debug('detach');
  assert.equal(session.vm.debugger, null);
  assert.equal(calcCls.methods.get('health()Ljava/util/Map;')._debugMask, null);

  const res3 = await session.handleRequest({ method: 'GET', path: '/calc/primes/50' });
  assert.equal(res3.memory.instructions, baselineInstructions);
});

test('Breakpoints (line, location, entry, exit), conditions, hitConditions, logpoints, locals, evaluate, set-local, inspect, invoke', async () => {
  const traces = [];
  const logs = [];
  const waiter = createEventWaiter();

  const session = createEngineSession({
    onEvent(ev) {
      if (ev.type === 'trace') traces.push(ev.message);
      if (ev.type === 'log') logs.push(ev.entry);
      if (ev.type === 'debug-event') waiter.push(ev.event);
    },
  });
  await session.loadAndRun({
    bytes: readFileSync(calcFatJar),
    fileName: 'micronaut-calculator-demo-all.jar',
  });

  const attached = session.debugAttach();
  assert.equal(attached.attached, true);
  assert.equal(attached.engine, 'browser-js');

  // 1. Logpoint inside primes loop (line 76: primes.add(i)) — never pauses, interpolates {i} and {capped}
  const logBp = await session.debug('set-breakpoint', {
    breakpoint: {
      type: 'line',
      className: 'lab.demo.calc.CalcController',
      line: 76,
      logMessage: 'prime={i} capped={capped}',
    },
  });
  assert.equal(logBp.resolved, true);

  // 2. Conditional + hitCondition line breakpoint at line 76: stop only on 2nd hit where i >= 5 (i.e. i == 7)
  const condBp = await session.debug('set-breakpoint', {
    breakpoint: {
      type: 'line',
      className: 'lab.demo.calc.CalcController',
      line: 76,
      condition: 'i >= 5',
      hitCondition: '== 2',
    },
  });
  assert.equal(condBp.resolved, true);

  const pausedP = waiter.waitFor((e) => e.type === 'paused');
  const reqP = session.handleRequest({ method: 'GET', path: '/calc/primes/15' });
  const pauseEv = await pausedP;

  assert.equal(pauseEv.reason, 'breakpoint');
  assert.equal(pauseEv.held, true);
  assert.equal(pauseEv.location.methodName, 'primes');
  assert.equal(pauseEv.location.line, 76);

  // Concurrent HTTP requests while paused MUST fail with code 'debugger-paused'
  await assert.rejects(
    () => session.handleRequest({ method: 'GET', path: '/calc/health' }),
    (err) => err.code === 'debugger-paused'
  );

  // Verify frames & locals & threads
  const threads = await session.debug('threads');
  assert.equal(threads.length, 1);
  assert.equal(threads[0].held, true);

  const framesRes = await session.debug('frames');
  assert.ok(framesRes.frames.length >= 1);
  assert.equal(framesRes.frames[0].methodName, 'primes');
  assert.ok(framesRes.frames[0].receiver?.$handle);

  const localsRes = await session.debug('locals', { frame: 0 });
  const byName = new Map(localsRes.locals.map((l) => [l.name, l]));
  assert.equal(byName.get('limit').value, 15);
  assert.equal(byName.get('capped').value, 15);
  assert.equal(byName.get('i').value, 7, '2nd hit of i >= 5 must be prime 7');

  // Verify read-only Java expression evaluation: arithmetic, array.length, array[idx], comparison, ternary, string concat
  assert.equal((await session.debug('evaluate', { expression: 'i * 10 + capped' })).value, 85);
  assert.equal((await session.debug('evaluate', { expression: 'composite.length' })).value, 16);
  assert.equal((await session.debug('evaluate', { expression: 'composite[4]' })).value, true);
  assert.equal((await session.debug('evaluate', { expression: 'i == 7 ? "seven" : "other"' })).value, 'seven');
  assert.equal((await session.debug('evaluate', { expression: '"p=" + i' })).value, 'p=7');

  // Method calls inside evaluate MUST be refused with code 'unsupported'
  await assert.rejects(
    () => session.debug('evaluate', { expression: 'primes.size()' }),
    (err) => err.code === 'unsupported'
  );

  // Inspect object/array handle
  const compositeHandle = byName.get('composite').value.$handle;
  const inspectedArr = await session.debug('inspect', { handle: compositeHandle });
  assert.equal(inspectedArr.$kind, 'array');
  assert.equal(inspectedArr.size, 16);
  assert.equal(inspectedArr.elements[4], true);
  assert.equal(inspectedArr.elements[5], false);

  // Explicit invoke on paused thread (e.g. calling health() on receiver while paused!)
  const recvHandle = framesRes.frames[0].receiver.$handle;
  const invoked = await session.debug('invoke', {
    receiver: recvHandle,
    className: 'lab.demo.calc.CalcController',
    method: 'health',
    args: [],
  });
  assert.equal(invoked.returns, 'java.util.Map');
  const healthInspected = await session.debug('inspect', { handle: invoked.handle });
  assert.equal(healthInspected.$kind, 'map');
  assert.equal(healthInspected.size, 2);

  // set-local: shrink `capped` from 15 to 7 so loop terminates after 7!
  const setRes = await session.debug('set-local', { frame: 0, name: 'capped', value: 7 });
  assert.equal(setRes.value, 7);

  // Disable condBp, verify exit breakpoint hits before primes returns
  await session.debug('enable-breakpoint', { id: condBp.id, enabled: false });
  const exitBp = await session.debug('set-breakpoint', {
    breakpoint: { type: 'exit', method: 'Llab/demo/calc/CalcController;->primes(I)Ljava/util/Map;' },
  });
  assert.ok(exitBp.locations.length >= 1);

  const exitPauseP = waiter.waitFor((e) => e.type === 'paused');
  await session.debug('resume');
  const exitPause = await exitPauseP;
  assert.equal(exitPause.reasons[0].id, exitBp.id);

  await session.debug('resume');
  const httpRes = await reqP;
  assert.equal(httpRes.status, 200);
  const body = JSON.parse(httpRes.bodyText);
  // Because we mutated capped=7 at i=7, primes contains [2, 3, 5, 7]!
  assert.deepEqual(body.primes, [2, 3, 5, 7]);
  assert.equal(body.limit, 7);

  // Verify logpoint events were emitted & traced as DEBUG
  const logEvents = waiter.events.filter((e) => e.type === 'log' && e.breakpoint === logBp.id);
  assert.ok(logEvents.some((e) => e.message === 'prime=2 capped=15'));
  assert.ok(logEvents.some((e) => e.message === 'prime=5 capped=15'));
  assert.ok(traces.some((t) => t.startsWith('DEBUG attach')));
  assert.ok(traces.some((t) => t.startsWith('DEBUG logpoint')));
  assert.ok(traces.some((t) => t.startsWith('DEBUG set local')));

  await session.debug('detach');
});

test('Stepping (over, into, out; line, instruction, statement), run-to, exception breakpoints, field watchpoints, and force-early-return', async () => {
  const waiter = createEventWaiter();
  const session = createEngineSession({
    onEvent(ev) {
      if (ev.type === 'debug-event') waiter.push(ev.event);
    },
  });
  await session.loadAndRun({
    bytes: readFileSync(tasksFatJar),
    fileName: 'micronaut-tasks-demo-all.jar',
  });
  session.debugAttach();

  // 1. Entry breakpoint on TaskController.getById -> step INTO TaskService.get -> step OUT back to TaskController
  const entryBp = await session.debug('set-breakpoint', {
    breakpoint: { type: 'entry', method: 'Llab/demo/tasks/controller/TaskController;->getById(J)Llab/demo/tasks/model/Task;' },
  });
  assert.equal(entryBp.resolved, true);

  const p1 = waiter.waitFor((e) => e.type === 'paused');
  const req1 = session.handleRequest({ method: 'GET', path: '/api/tasks/1' });
  const ev1 = await p1;
  assert.equal(ev1.location.methodName, 'getById');
  assert.equal(ev1.location.pc, 0);

  // Step by instruction (pc 0 -> next pc)
  const p2 = waiter.waitFor((e) => e.type === 'paused');
  await session.debug('step', { kind: 'over', unit: 'instruction' });
  const ev2 = await p2;
  assert.equal(ev2.reason, 'step');
  assert.ok(ev2.location.pc > 0);

  // Step into TaskService.get(long)
  let curEv = ev2;
  for (let tries = 0; tries < 6 && curEv.location.methodName !== 'get'; tries++) {
    const nextP = waiter.waitFor((e) => e.type === 'paused');
    await session.debug('step', { kind: 'into', unit: 'instruction' });
    curEv = await nextP;
  }
  assert.equal(curEv.location.methodName, 'get');
  assert.equal(curEv.location.className, 'lab.demo.tasks.service.TaskService');

  // Step by Java statement using decompiler's pcs/stops map
  const dec = session.codeService('decompile', { descriptor: 'Llab/demo/tasks/service/TaskService;' });
  const methodKey = curEv.location.method;
  const curLine = dec.lineOfPc[methodKey][curEv.location.pc];
  const curPcsEntry = dec.pcsOfLine[curLine];
  const curPcs = curPcsEntry ? curPcsEntry.slice(1) : [curEv.location.pc];
  const allStops = dec.pcsOfLine.filter((x) => x && x[0] === methodKey).map((x) => x[1]);

  const pStmt = waiter.waitFor((e) => e.type === 'paused');
  const stmtStep = await session.debug('step', { kind: 'over', method: methodKey, pcs: curPcs, stops: allStops });
  assert.equal(stmtStep.unit, 'statement');
  const evStmt = await pStmt;
  assert.equal(evStmt.reason, 'step');

  // Step OUT back to TaskController.getById
  const pOut = waiter.waitFor((e) => e.type === 'paused');
  await session.debug('step', { kind: 'out' });
  const evOut = await pOut;
  assert.equal(evOut.location.methodName, 'getById');

  await session.debug('resume');
  const r1 = await req1;
  assert.equal(r1.status, 200);
  await session.debug('remove-breakpoint', { id: entryBp.id });

  // 2. Field watchpoint (read on TaskService.greeting)
  const fieldBp = await session.debug('set-breakpoint', {
    breakpoint: { type: 'field', className: 'lab.demo.tasks.service.TaskService', field: 'greeting', access: 'read' },
  });
  assert.equal(fieldBp.resolved, true);

  const pField = waiter.waitFor((e) => e.type === 'paused');
  const req2 = session.handleRequest({ method: 'GET', path: '/api/tasks/stats' });
  const evField = await pField;
  assert.equal(evField.reasons[0].id, fieldBp.id);
  assert.equal(evField.location.methodName, 'stats');

  // Test run-to later line in stats() (line 111: return out;)
  const pRunTo = waiter.waitFor((e) => e.type === 'paused');
  await session.debug('run-to', { className: 'lab.demo.tasks.service.TaskService', line: 111 });
  const evRunTo = await pRunTo;
  assert.equal(evRunTo.reason, 'run-to');
  assert.equal(evRunTo.location.line, 111);

  await session.debug('resume');
  assert.equal((await req2).status, 200);
  await session.debug('remove-breakpoint', { id: fieldBp.id });

  // 3. Exception breakpoint (matches subclass RuntimeException -> TaskNotFoundException)
  const exBp = await session.debug('set-breakpoint', {
    breakpoint: { type: 'exception', exceptionClass: 'java.lang.RuntimeException', caught: true, uncaught: true },
  });
  const pEx = waiter.waitFor((e) => e.type === 'paused');
  const req3 = session.handleRequest({ method: 'GET', path: '/api/tasks/999' });
  const evEx = await pEx;
  assert.equal(evEx.reason, 'exception');
  assert.equal(evEx.exception.type, 'lab.demo.tasks.service.TaskNotFoundException');
  assert.match(evEx.exception.message, /999/);
  await session.debug('resume');
  assert.equal((await req3).status, 404);
  await session.debug('remove-breakpoint', { id: exBp.id });

  // 4. Force early return on TaskService.count() -> returns 777 instead of 3!
  const countBp = await session.debug('set-breakpoint', {
    breakpoint: { type: 'entry', method: 'Llab/demo/tasks/service/TaskService;->count()I' },
  });
  const pEarly = waiter.waitFor((e) => e.type === 'paused');
  const req4 = session.handleRequest({ method: 'GET', path: '/health' });
  await pEarly;
  const earlyRes = await session.debug('return', { value: 777 });
  assert.equal(earlyRes.value, 777);
  await session.debug('resume');
  const r4 = await req4;
  assert.equal(r4.status, 200);
  assert.equal(JSON.parse(r4.bodyText).tasks, 777, 'Force early return must replace real return value');

  await session.debug('detach');
});

test('SharedArrayBuffer + Atomics synchronous debug channel holds Worker in-place and serves debug & code-service commands', async () => {
  const sab = createDebugChannelBuffer();
  assert.ok(sab instanceof SharedArrayBuffer, 'SharedArrayBuffer must be available in Node 22');

  const workerCode = `
    import { parentPort, workerData } from 'node:worker_threads';
    import { readFileSync } from 'node:fs';
    import { JarArchive } from '${new URL('../src/zip/jar-reader.js', import.meta.url).href}';
    import { Jvm } from '${new URL('../src/jvm/vm.js', import.meta.url).href}';
    import { registerStdlib } from '${new URL('../src/jvm/stdlib/index.js', import.meta.url).href}';
    import { JavaDebugger } from '${new URL('../src/jvm/debugger.js', import.meta.url).href}';
    import { createCodeService, runCodeService } from '${new URL('../src/jvm/code-service.js', import.meta.url).href}';
    import { SharedDebugChannel } from '${new URL('../src/jvm/debug-channel.js', import.meta.url).href}';
    import { MicronautRuntime } from '${new URL('../src/micronaut/runtime.js', import.meta.url).href}';

    const jar = new JarArchive(readFileSync(workerData.jarPath), 'micronaut-calculator-demo-all.jar');
    const vm = new Jvm({ jar });
    registerStdlib(vm);
    const rt = new MicronautRuntime(vm);
    rt.registerHostClasses();
    await rt.boot();

    const codeSvc = createCodeService({ jar, vm });
    const channel = new SharedDebugChannel(workerData.sab, (m) => parentPort.postMessage(m), { waitMs: 50 });
    const dbg = new JavaDebugger(vm, {
      channel,
      onEvent: (event) => parentPort.postMessage({ type: 'debug-event', event }),
      codeService: (op, args) => runCodeService(codeSvc, op, args),
    });
    dbg.attach();
    dbg.setBreakpoint({ type: 'line', className: 'lab.demo.calc.CalcController', line: 75, condition: 'i == 5' });

    const res = await rt.handleHttpRequest({ method: 'GET', path: '/calc/primes/20' });
    parentPort.postMessage({ type: 'done', status: res.status, body: JSON.parse(res.bodyText) });
  `;

  const w = new NodeWorker(workerCode, {
    eval: true,
    workerData: { sab, jarPath: calcFatJar },
  });

  const replies = new Map();
  let seq = 1;
  let heldResolve;
  const heldPromise = new Promise((r) => { heldResolve = r; });
  let doneResolve;
  const donePromise = new Promise((r, rej) => {
    doneResolve = r;
    w.on('error', rej);
  });

  const events = [];
  w.on('message', (msg) => {
    if (msg.type === 'debug-event') events.push(msg.event);
    if (msg.type === 'debug-held') heldResolve(msg.state);
    if (msg.type === 'debug-reply') {
      const p = replies.get(msg.id);
      if (p) {
        replies.delete(msg.id);
        if (msg.error) p.reject(Object.assign(new Error(msg.error.message), msg.error));
        else p.resolve(msg.result);
      }
    }
    if (msg.type === 'done') doneResolve(msg);
  });

  function sendCmd(name, args = {}) {
    const id = `c${seq++}`;
    return new Promise((resolve, reject) => {
      replies.set(id, { resolve, reject });
      assert.equal(sendDebugCommand(sab, { id, name, args }), true);
    });
  }

  try {
    const heldState = await heldPromise;
    assert.equal(heldState.inPlace, true);
    assert.equal(heldState.paused, true);

    const pausedEv = events.find((e) => e.type === 'paused');
    assert.equal(pausedEv.mode, 'in-place');
    assert.equal(pausedEv.held, true);

    // Inspect locals & evaluate synchronously while Worker is blocked in Atomics.wait!
    const evalRes = await sendCmd('evaluate', { expression: 'i + capped' });
    assert.equal(evalRes.value, 25);

    // Run code-service 'decompile' through the debug channel while held in-place!
    const decRes = await sendCmd('code', { op: 'decompile', args: { descriptor: 'lab.demo.calc.CalcController' } });
    assert.equal(decRes.done, true);
    assert.match(decRes.text, /class CalcController/);

    // Mutate local & resume
    await sendCmd('set-local', { name: 'capped', value: 5 });
    await sendCmd('resume');

    const done = await donePromise;
    assert.equal(done.status, 200);
    assert.deepEqual(done.body.primes, [2, 3, 5]);
  } finally {
    await w.terminate();
  }
});

test('MicronautWorkerClient end-to-end with real src/worker.js in Worker thread (debugHeld, SAB debug, codeService, loadJarForInspection, classMocks)', async () => {
  const workerFileUrl = new URL('../src/worker.js', import.meta.url).href;
  const createThreadWorker = () => {
    const nw = new NodeWorker(
      `
      import { parentPort } from 'node:worker_threads';
      globalThis.self = {
        postMessage(msg, transfer) { parentPort.postMessage(msg, transfer); },
        onmessage: null,
      };
      parentPort.on('message', (data) => {
        globalThis.self.onmessage?.({ data });
      });
      await import(${JSON.stringify(workerFileUrl)});
      parentPort.postMessage({ __workerReady: true });
      `,
      { eval: true }
    );
    const queued = [];
    let ready = false;
    const adapter = {
      onmessage: null,
      onerror: null,
      postMessage(msg, transfer) {
        if (!ready) queued.push([msg, transfer]);
        else nw.postMessage(msg, transfer);
      },
      terminate() {
        nw.terminate();
      },
    };
    nw.on('message', (data) => {
      if (data?.__workerReady) {
        ready = true;
        while (queued.length) {
          const [m, t] = queued.shift();
          nw.postMessage(m, t);
        }
        return;
      }
      adapter.onmessage?.({ data });
    });
    nw.on('error', (err) => adapter.onerror?.(err));
    return adapter;
  };

  const waiter = createEventWaiter();
  const rawEvents = [];
  const client = new MicronautWorkerClient(workerFileUrl, {
    workerFactory: createThreadWorker,
    onEvent: (ev) => rawEvents.push(ev),
    onDebugEvent: (ev) => waiter.push(ev),
  });

  try {
    // 1. Inspection-only load (Local Java Code Browser workflow)
    const insp = await client.loadJarForInspection({
      bytes: readFileSync(calcFatJar),
      fileName: 'micronaut-calculator-demo-all.jar',
    });
    assert.equal(insp.inspectionOnly, true);
    const files = await client.codeService('files');
    assert.ok(files.files.some((f) => f.path === 'application.yml'));

    // 2. Full Browser JS VM run + attach + SAB in-place breakpoint hold
    const boot = await client.loadAndRun({
      bytes: readFileSync(calcFatJar),
      fileName: 'micronaut-calculator-demo-all.jar',
    });
    assert.equal(boot.engine, 'browser-js');

    const attached = await client.debugAttach({ suspend: 'all' });
    assert.equal(attached.attached, true);
    assert.equal(attached.channel, true);
    assert.equal(client.debugHeld, false);

    await client.debug('set-breakpoint', {
      breakpoint: { type: 'line', className: 'lab.demo.calc.CalcController', line: 76, condition: 'i == 5' },
    });

    const pausedP = waiter.waitFor((e) => e.type === 'paused');
    const reqP = client.request({ method: 'GET', path: '/calc/primes/12' });
    const pauseEv = await pausedP;
    assert.equal(pauseEv.mode, 'in-place');
    assert.equal(client.debugHeld, true);

    // Commands while debugHeld === true automatically route over SharedArrayBuffer!
    const evalRes = await client.debug('evaluate', { expression: 'i * 2' });
    assert.equal(evalRes.value, 10);

    // codeService while debugHeld === true automatically routes via debug('code', ...) over SAB!
    const dec = await client.codeService('decompile', { descriptor: 'lab.demo.calc.CalcController' });
    assert.equal(dec.done, true);
    assert.match(dec.text, /class CalcController/);

    await client.debug('resume');
    const httpRes = await reqP;
    assert.equal(httpRes.status, 200);
    assert.equal(client.debugHeld, false);
    assert.deepEqual(JSON.parse(httpRes.bodyText).primes, [2, 3, 5, 7, 11]);
    assert.equal(
      rawEvents.filter((e) => e?.type === 'debug-event').length,
      0,
      'onEvent must not receive duplicate debug-event when onDebugEvent is set'
    );

    // 3. updateClassMocks & updateMethodOverrides & getFile & listEntries & stop
    const mockRes = await client.updateClassMocks([]);
    assert.equal(mockRes.ok, true);
    const ovRes = await client.updateMethodOverrides([]);
    assert.equal(ovRes.ok, true);
    const yml = await client.getFile('application.yml');
    assert.equal(yml.kind, 'text');
    const entries = await client.listEntries();
    assert.ok(entries.classes.includes('lab/demo/calc/CalcController'));
    await client.stop();
  } finally {
    client.destroy();
  }
});
