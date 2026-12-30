import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { JarArchive, parseServiceConfig } from '../src/zip/jar-reader.js';
import { parseClassFile, disassembleClass } from '../src/jvm/classfile.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const fatJarPath = resolve(root, 'fixtures/jars/micronaut-tasks-demo-all.jar');
const thinJarPath = resolve(root, 'fixtures/jars/micronaut-tasks-demo-thin.jar');

test('JarArchive indexes real 14MB Micronaut 4 shadow JAR lazily and reads MANIFEST, YAML, and classes', () => {
  const bytes = readFileSync(fatJarPath);
  const t0 = performance.now();
  const jar = new JarArchive(bytes, 'micronaut-tasks-demo-all.jar');
  const elapsed = performance.now() - t0;

  assert.ok(elapsed < 2000, `Expected fast lazy indexing, took ${elapsed}ms`);
  const summary = jar.summary();
  assert.equal(summary.mainClass, 'lab.demo.tasks.Application');
  assert.equal(summary.isFatJar, true);
  assert.equal(summary.hasApplicationYml, true);
  assert.ok(summary.totalClasses > 1000, `Expected >1000 classes in shadow JAR, got ${summary.totalClasses}`);
  assert.ok(summary.appClassesCount >= 7, `Expected >=7 app classes, got ${summary.appClassesCount}`);

  const yml = jar.readText('application.yml');
  assert.match(yml, /micronaut-tasks-demo/);

  const ctrlBytes = jar.readClassBytes('lab/demo/tasks/controller/TaskController');
  assert.ok(ctrlBytes && ctrlBytes.length > 200);
  const cf = parseClassFile(ctrlBytes);
  assert.equal(cf.thisClass, 'lab/demo/tasks/controller/TaskController');
  assert.equal(cf.javaRelease, 21);
  assert.ok(cf.annotations.some((a) => a.type === 'io/micronaut/http/annotation/Controller'));

  const dis = disassembleClass(cf);
  assert.match(dis, /@Controller/);
  assert.match(dis, /class lab\.demo\.tasks\.controller\.TaskController/);
});

test('JarArchive parses Java 21 Record attribute and MethodParameters from thin Micronaut JAR', () => {
  const jar = new JarArchive(readFileSync(thinJarPath), 'micronaut-tasks-demo-thin.jar');
  const taskCf = parseClassFile(jar.readClassBytes('lab/demo/tasks/model/Task'));
  assert.ok(taskCf.recordComponents && taskCf.recordComponents.length === 6);
  assert.deepEqual(
    taskCf.recordComponents.map((c) => c.name),
    ['id', 'title', 'done', 'priority', 'createdBy', 'createdAt']
  );

  const ctrlCf = parseClassFile(jar.readClassBytes('lab/demo/tasks/controller/TaskController'));
  const getById = ctrlCf.methods.find((m) => m.name === 'getById');
  assert.ok(getById);
  assert.equal(getById.parameters[0]?.name, 'id');
});

test('JarArchive.readBytesPrefix reads 8-byte .class header identically to full inflate and parseServiceConfig strips comments/duplicates', () => {
  const jar = new JarArchive(readFileSync(fatJarPath), 'micronaut-tasks-demo-all.jar');
  const prefix = jar.readBytesPrefix('lab/demo/tasks/controller/TaskController.class', 8);
  const full = jar.readClassBytes('lab/demo/tasks/controller/TaskController');
  assert.equal(prefix.length, 8);
  assert.deepEqual([...prefix], [...full.subarray(0, 8)]);
  assert.equal(jar.readBytesPrefix('non/existent/Entry.class', 8), null);

  assert.ok(jar.serviceEntries.size >= 10);
  const slf4jProviders = jar.readServiceProviders('org.slf4j.spi.SLF4JServiceProvider');
  assert.ok(slf4jProviders.length >= 1);

  assert.deepEqual(
    parseServiceConfig('# header\n\n  com.example.A  # inline\r\ncom.example.A\ncom.example.B\n   # trailing\n'),
    ['com.example.A', 'com.example.B']
  );
});
