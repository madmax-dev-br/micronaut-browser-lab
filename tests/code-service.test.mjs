import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { JarArchive, isLibraryPackage } from '../src/zip/jar-reader.js';
import {
  parseClassFile,
  decodeInstructions,
  disassembleClassStructured,
  lineAtPc,
  pcsForLine,
} from '../src/jvm/classfile.js';
import { decompileClass } from '../src/jvm/decompiler.js';
import { createCodeService, runCodeService } from '../src/jvm/code-service.js';
import { createEngineSession } from '../src/worker.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const tasksFatJar = resolve(root, 'fixtures/jars/micronaut-tasks-demo-all.jar');
const calcFatJar = resolve(root, 'fixtures/jars/micronaut-calculator-demo-all.jar');

test('classfile.js parses debug tables and structured disassembly with exact pcOfLine/methodOfLine/pcToLine', () => {
  const jar = new JarArchive(readFileSync(calcFatJar), 'micronaut-calculator-demo-all.jar');
  const cf = parseClassFile(jar.readClassBytes('lab/demo/calc/CalcController'));

  assert.equal(cf.sourceFile, 'CalcController.java');
  const primesMethod = cf.methods.find((m) => m.name === 'primes');
  assert.ok(primesMethod?.code);
  assert.ok(primesMethod.code.lineNumberTable.length > 5, 'Expected LineNumberTable entries in primes()');
  assert.ok(Array.isArray(primesMethod.code.localVariableTable));
  assert.ok(Array.isArray(primesMethod.code.localVariableTypeTable));
  assert.equal(primesMethod.parameters[0]?.name, 'limit');

  const insns = decodeInstructions(primesMethod.code, cf.constantPool);
  assert.ok(insns.length > 20);
  const firstLine = lineAtPc(primesMethod.code.lineNumberTable, insns[0].pc);
  assert.ok(Number.isInteger(firstLine) && firstLine > 0);
  assert.ok(pcsForLine(primesMethod.code.lineNumberTable, firstLine).includes(insns[0].pc));

  const dis = disassembleClassStructured(cf);
  assert.equal(dis.pcOfLine.length, dis.lineCount);
  assert.equal(dis.methodOfLine.length, dis.lineCount);
  assert.equal(dis.methods.length, cf.methods.length);

  const disPrimesIdx = dis.methods.findIndex((m) => m.name === 'primes');
  const disPrimes = dis.methods[disPrimesIdx];
  assert.ok(disPrimes.pcToLine.length === insns.length, 'Every decoded instruction must map to a line');
  for (const [pc, line] of disPrimes.pcToLine) {
    assert.equal(dis.pcOfLine[line], pc);
    assert.equal(dis.methodOfLine[line], disPrimesIdx);
    assert.ok(line >= disPrimes.startLine && line <= disPrimes.endLine);
  }
});

test('decompiler.js produces readable Java and complete bidirectional pc <-> line maps for all Tasks & Calculator app classes', () => {
  for (const jarPath of [tasksFatJar, calcFatJar]) {
    const jar = new JarArchive(readFileSync(jarPath), jarPath.split('/').pop());
    const appClasses = jar.classNames.filter((c) => !isLibraryPackage(c) && !c.includes('$Definition') && !c.includes('$Introspection'));
    assert.ok(appClasses.length >= 2);

    for (const clsName of appClasses) {
      const cf = parseClassFile(jar.readClassBytes(clsName));
      const dec = decompileClass(cf);

      assert.ok(dec.text.length > 40, `Empty decompile for ${clsName}`);
      assert.equal(dec.lineCount, dec.pcsOfLine.length);
      assert.equal(dec.lineCount, dec.methodOfLine.length);
      assert.equal(dec.methods.length, cf.methods.length);
      assert.ok(dec.typeRefs && typeof dec.typeRefs === 'object');

      for (let i = 0; i < dec.methods.length; i++) {
        const dm = dec.methods[i];
        const orig = cf.methods[i];
        assert.equal(dm.name, orig.name);
        assert.equal(dm.descriptor, orig.descriptor);
        assert.ok(dm.startLine >= 0 && dm.endLine >= dm.startLine && dm.endLine < dec.lineCount);
        for (let l = dm.startLine; l <= dm.endLine; l++) {
          assert.equal(dec.methodOfLine[l], i);
        }
        if (orig.code) {
          const insns = decodeInstructions(orig.code, cf.constantPool);
          const map = dec.lineOfPc[dm.key];
          assert.ok(map, `Missing lineOfPc for ${dm.key}`);
          for (const ins of insns) {
            const mappedLine = map[ins.pc];
            assert.ok(
              Number.isInteger(mappedLine) && mappedLine >= dm.startLine && mappedLine <= dm.endLine,
              `PC ${ins.pc} in ${dm.key} mapped to invalid line ${mappedLine} (range ${dm.startLine}..${dm.endLine})`
            );
          }
          assert.ok(dm.pcToLine.length >= insns.length);
        }
      }
    }
  }

  // Spot-check specific decompiled Java syntax on CalcController and TaskService & Task record
  const calcJar = new JarArchive(readFileSync(calcFatJar), 'micronaut-calculator-demo-all.jar');
  const calcDec = decompileClass(parseClassFile(calcJar.readClassBytes('lab/demo/calc/CalcController')));
  assert.match(calcDec.text, /package lab\.demo\.calc;/);
  assert.match(calcDec.text, /@Controller\("\/calc"\)/);
  assert.match(calcDec.text, /public class CalcController/);
  assert.match(calcDec.text, /primes\(.*int limit\)/);
  assert.match(calcDec.text, /while \(|for \(/);
  assert.match(calcDec.text, /switch \(/);
  assert.ok(calcDec.typeRefs.BigDecimal === 'Ljava/math/BigDecimal;');

  const tasksJar = new JarArchive(readFileSync(tasksFatJar), 'micronaut-tasks-demo-all.jar');
  const taskRecordDec = decompileClass(parseClassFile(tasksJar.readClassBytes('lab/demo/tasks/model/Task')));
  assert.match(taskRecordDec.text, /record Task\(/);
  const serviceDec = decompileClass(parseClassFile(tasksJar.readClassBytes('lab/demo/tasks/service/TaskService')));
  assert.match(serviceDec.text, /@Singleton/);
  assert.match(serviceDec.text, /TaskNotFoundException/);
});

test('code-service.js supports search, class-tree, class-info, disassemble, decompile (with LRU cache), read-file, and files', () => {
  const jar = new JarArchive(readFileSync(tasksFatJar), 'micronaut-tasks-demo-all.jar');
  const svc = createCodeService(jar);

  // 1. class-tree (root -> subpackages -> classes)
  const rootTree = runCodeService(svc, 'class-tree', { package: '' });
  assert.ok(rootTree.packages.some((p) => p.name === 'lab'));
  assert.ok(!rootTree.packages.some((p) => p.name === 'io'), 'Libraries hidden by default');

  const withLibs = runCodeService(svc, 'class-tree', { package: '', includeLibraries: true });
  assert.ok(withLibs.packages.some((p) => p.name === 'io'), 'Libraries shown when includeLibraries=true');

  const ctrlPkg = runCodeService(svc, 'class-tree', { package: 'lab.demo.tasks.controller' });
  assert.ok(ctrlPkg.classes.some((c) => c.name === 'TaskController' && c.descriptor === 'Llab/demo/tasks/controller/TaskController;'));

  // 2. search across all 5 kinds
  const clsRes = runCodeService(svc, 'search', { query: 'TaskController', kinds: ['class'] });
  assert.ok(clsRes.results.some((r) => r.kind === 'class' && r.name === 'lab.demo.tasks.controller.TaskController'));

  const methodRes = runCodeService(svc, 'search', { query: 'getById', kinds: ['method'] });
  assert.ok(methodRes.results.some((r) => r.kind === 'method' && r.name === 'getById'));

  const fieldRes = runCodeService(svc, 'search', { query: 'taskService', kinds: ['field'] });
  assert.ok(fieldRes.results.some((r) => r.kind === 'field' && r.name === 'taskService'));

  const strRes = runCodeService(svc, 'search', { query: 'NOT_FOUND', kinds: ['string'] });
  assert.ok(strRes.results.some((r) => r.kind === 'string' && r.value === 'NOT_FOUND' && r.pc >= 0));

  const fileRes = runCodeService(svc, 'search', { query: 'application.yml', kinds: ['file'] });
  assert.ok(fileRes.results.some((r) => r.kind === 'file' && r.path === 'application.yml'));

  // 3. class-info (accepts dotted, internal, or descriptor)
  const info = runCodeService(svc, 'class-info', { descriptor: 'lab.demo.tasks.controller.TaskController' });
  assert.equal(info.descriptor, 'Llab/demo/tasks/controller/TaskController;');
  assert.equal(info.source, 'TaskController.java');
  assert.ok(info.fields.some((f) => f.name === 'taskService'));
  assert.ok(info.methods.some((m) => m.name === 'getById'));

  // 4. disassemble (whole class + single method)
  const dis = runCodeService(svc, 'disassemble', { descriptor: 'Llab/demo/tasks/controller/TaskController;', method: 'getById' });
  assert.ok(dis.pcOfLine instanceof Int32Array);
  assert.ok(dis.methodOfLine instanceof Int32Array);
  assert.ok(dis.method?.text.includes('getById'));

  // 5. decompile + LRU cache hit + decompile-drop
  const dec1 = runCodeService(svc, 'decompile', { descriptor: 'Llab/demo/tasks/controller/TaskController;' });
  const dec2 = runCodeService(svc, 'decompile', { descriptor: 'lab/demo/tasks/controller/TaskController' });
  assert.equal(dec1.done, true);
  assert.strictEqual(dec1, dec2, 'Second decompile must hit LRU cache');
  const dropped = runCodeService(svc, 'decompile-drop');
  assert.equal(dropped.dropped, 1);

  // 6. files & read-file
  const fileList = runCodeService(svc, 'files');
  assert.ok(fileList.files.some((f) => f.path === 'application.yml'));
  const yml = runCodeService(svc, 'read-file', { path: 'application.yml' });
  assert.equal(yml.kind, 'text');
  assert.match(yml.text, /micronaut-tasks-demo/);
});

test('Worker engine session loadJarForInspection opens JAR for Code Service without starting JS JVM', async () => {
  const session = createEngineSession();
  const res = await session.loadJarForInspection({
    bytes: readFileSync(calcFatJar),
    fileName: 'micronaut-calculator-demo-all.jar',
  });

  assert.equal(res.inspectionOnly, true);
  assert.equal(res.jarSummary.mainClass, 'lab.demo.calc.Application');
  assert.equal(session.vm, null, 'JS JVM must NOT be started for inspection-only load');
  assert.equal(session.getState().running, false);

  const dec = session.codeService('decompile', { descriptor: 'lab.demo.calc.CalcController' });
  assert.equal(dec.done, true);
  assert.match(dec.text, /class CalcController/);
});
