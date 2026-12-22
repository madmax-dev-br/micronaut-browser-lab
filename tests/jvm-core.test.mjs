import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { JarArchive } from '../src/zip/jar-reader.js';
import { Jvm } from '../src/jvm/vm.js';
import { registerStdlib } from '../src/jvm/stdlib/index.js';
import { UnsatisfiedApiError, JavaThrown } from '../src/jvm/runtime-types.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const thinJarPath = resolve(root, 'fixtures/jars/micronaut-tasks-demo-thin.jar');

test('JVM executes real Java 21 Record bytecode (ObjectMethods equals/hashCode/toString)', async () => {
  const jar = new JarArchive(readFileSync(thinJarPath), 'micronaut-tasks-demo-thin.jar');
  const vm = new Jvm({ jar });
  registerStdlib(vm);

  const t1 = await vm.newInstance(
    'lab/demo/tasks/model/Task',
    '(JLjava/lang/String;ZLjava/lang/String;Ljava/lang/String;Ljava/lang/String;)V',
    [1n, vm.newString('Alpha'), 1, vm.newString('high'), vm.newString('dev'), vm.newString('2026-01-01T00:00:00Z')]
  );
  const t2 = await vm.newInstance(
    'lab/demo/tasks/model/Task',
    '(JLjava/lang/String;ZLjava/lang/String;Ljava/lang/String;Ljava/lang/String;)V',
    [1n, vm.newString('Alpha'), 1, vm.newString('high'), vm.newString('dev'), vm.newString('2026-01-01T00:00:00Z')]
  );

  const str = vm.readString(await vm.invoke('lab/demo/tasks/model/Task', 'toString', '()Ljava/lang/String;', t1, [], false));
  assert.match(str, /^Task\[id=1, title=Alpha, done=true/);

  const eq = await vm.invoke('lab/demo/tasks/model/Task', 'equals', '(Ljava/lang/Object;)Z', t1, [t2], false);
  assert.equal(eq, 1);

  const h1 = await vm.invoke('lab/demo/tasks/model/Task', 'hashCode', '()I', t1, [], false);
  const h2 = await vm.invoke('lab/demo/tasks/model/Task', 'hashCode', '()I', t2, [], false);
  assert.equal(h1, h2);
});

test('JVM executes real StringConcatFactory & custom Exception subclass', async () => {
  const jar = new JarArchive(readFileSync(thinJarPath), 'micronaut-tasks-demo-thin.jar');
  const vm = new Jvm({ jar });
  registerStdlib(vm);

  const ex = await vm.newInstance('lab/demo/tasks/service/TaskNotFoundException', '(J)V', [42n]);
  const msg = vm.readString(await vm.invoke('lab/demo/tasks/service/TaskNotFoundException', 'getMessage', '()Ljava/lang/String;', ex, [], false));
  const id = await vm.invoke('lab/demo/tasks/service/TaskNotFoundException', 'getTaskId', '()J', ex, [], false);
  assert.equal(msg, 'Task not found: 42');
  assert.equal(id, 42n);
});

test('Strict mode throws UnsatisfiedApiError by name; tolerant mode records stubs honestly', async () => {
  const vmStrict = new Jvm({ tolerantMode: 'off' });
  registerStdlib(vmStrict);
  await assert.rejects(
    () => vmStrict.invoke('java/lang/String', 'nonExistentMethod', '()I', vmStrict.newString('hi'), [], false),
    (err) => err instanceof UnsatisfiedApiError && err.symbol.includes('java.lang.String.nonExistentMethod()I')
  );

  const vmTol = new Jvm({ tolerantMode: 'primitives' });
  registerStdlib(vmTol);
  const ret = await vmTol.invoke('java/lang/String', 'nonExistentMethod', '()I', vmTol.newString('hi'), [], false);
  assert.equal(ret, 0);
  assert.equal(vmTol.stubbedApis.size, 1);
  assert.equal([...vmTol.stubbedApis.values()][0].count, 1);
});

test('Method return overrides replace return value or throw configured exception', async () => {
  const jar = new JarArchive(readFileSync(thinJarPath), 'micronaut-tasks-demo-thin.jar');
  const vm = new Jvm({ jar });
  registerStdlib(vm);
  vm.setMethodOverrides([
    { target: 'lab.demo.tasks.service.TaskNotFoundException#getTaskId', value: 999, enabled: true },
  ]);
  const ex = await vm.newInstance('lab/demo/tasks/service/TaskNotFoundException', '(J)V', [7n]);
  const overridden = await vm.invoke('lab/demo/tasks/service/TaskNotFoundException', 'getTaskId', '()J', ex, [], false);
  assert.equal(overridden, 999n);

  vm.setMethodOverrides([
    { target: 'lab.demo.tasks.service.TaskNotFoundException#getTaskId', throwClass: 'java.lang.IllegalStateException', throwMessage: 'forced boom', enabled: true },
  ]);
  await assert.rejects(
    () => vm.invoke('lab/demo/tasks/service/TaskNotFoundException', 'getTaskId', '()J', ex, [], false),
    (err) => err instanceof JavaThrown && err.javaObject.className === 'java/lang/IllegalStateException'
  );
});
