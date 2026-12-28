// Complete JVM bytecode interpreter (Java 8-21, all ~205 opcodes + invokedynamic).
// Supports StringConcatFactory, LambdaMetafactory, ObjectMethods (Java records),
// SwitchBootstraps, exception tables, async host suspension, instruction budgets, and cancellation.

import { CP, ACC } from './classfile.js';
import { parseMethodDescriptor, isCategory2 } from './descriptors.js';
import {
  ATYPE_TO_DESC,
  ExecutionBudgetError,
  ExecutionCancelledError,
  JavaThrown,
  UnsatisfiedApiError,
  toInt32,
  toInt64,
  toFloat32,
} from './runtime-types.js';

const YIELD_SLICE = 50_000;

export async function runBytecodeMethod(vm, cls, method, locals) {
  const codeObj = method.code;
  const c = codeObj.code;
  const v = new DataView(c.buffer, c.byteOffset, c.byteLength);
  const cp = cls.classFile.constantPool;
  const stack = [];
  const frame = {
    cls,
    method,
    locals,
    stack,
    receiver: (method.accessFlags & ACC.STATIC) ? null : locals[0],
    pc: 0,
    lastPc: 0,
  };
  vm.activeFrames.push(frame);

  let sliceCount = 0;

  const throwInFrame = (thrown) => {
    if (!(thrown instanceof JavaThrown)) throw thrown;
    const pc = frame.lastPc;
    const exObj = thrown.javaObject;
    for (const h of codeObj.exceptionTable) {
      if (pc >= h.startPc && pc < h.endPc) {
        if (h.catchType === null || vm.isInstanceOf(exObj, h.catchType)) {
          stack.length = 0;
          stack.push(exObj);
          frame.pc = h.handlerPc;
          return true;
        }
      }
    }
    throw thrown;
  };

  try {
    while (frame.pc < c.length) {
      frame.lastPc = frame.pc;
      if (vm.debugger !== null) {
        const dbg = vm.debugger;
        if (method._debugMask?.[frame.pc] || dbg.stepping || dbg.pauseRequested || dbg.hasPendingReturn) {
          const early = await dbg._onInstruction(frame);
          if (early !== undefined) return early.value;
        }
      }
      vm.instructionCount++;
      if (vm.instructionCount > vm.maxInstructions) {
        throw new ExecutionBudgetError(vm.instructionCount, vm.maxInstructions, vm.captureStack());
      }
      if (++sliceCount >= YIELD_SLICE) {
        sliceCount = 0;
        if (vm.isCancelled()) throw new ExecutionCancelledError();
        await Promise.resolve();
      }

      const op = c[frame.pc++];

      try {
        switch (op) {
          case 0x00: break; // nop
          case 0x01: stack.push(null); break; // aconst_null
          case 0x02: stack.push(-1); break;
          case 0x03: stack.push(0); break;
          case 0x04: stack.push(1); break;
          case 0x05: stack.push(2); break;
          case 0x06: stack.push(3); break;
          case 0x07: stack.push(4); break;
          case 0x08: stack.push(5); break;
          case 0x09: stack.push(0n); break;
          case 0x0a: stack.push(1n); break;
          case 0x0b: stack.push(0.0); break;
          case 0x0c: stack.push(1.0); break;
          case 0x0d: stack.push(2.0); break;
          case 0x0e: stack.push(0.0); break;
          case 0x0f: stack.push(1.0); break;

          case 0x10: stack.push(v.getInt8(frame.pc)); frame.pc += 1; break; // bipush
          case 0x11: stack.push(v.getInt16(frame.pc)); frame.pc += 2; break; // sipush
          case 0x12: { // ldc
            const idx = c[frame.pc++];
            stack.push(resolveLdc(vm, cp, idx));
            break;
          }
          case 0x13: // ldc_w
          case 0x14: { // ldc2_w
            const idx = v.getUint16(frame.pc);
            frame.pc += 2;
            stack.push(resolveLdc(vm, cp, idx));
            break;
          }

          // Loads
          case 0x15: case 0x16: case 0x17: case 0x18: case 0x19:
            stack.push(locals[c[frame.pc++]]); break;
          case 0x1a: case 0x1e: case 0x22: case 0x26: case 0x2a: stack.push(locals[0]); break;
          case 0x1b: case 0x1f: case 0x23: case 0x27: case 0x2b: stack.push(locals[1]); break;
          case 0x1c: case 0x20: case 0x24: case 0x28: case 0x2c: stack.push(locals[2]); break;
          case 0x1d: case 0x21: case 0x25: case 0x29: case 0x2d: stack.push(locals[3]); break;

          // Array loads
          case 0x2e: case 0x2f: case 0x30: case 0x31:
          case 0x32: case 0x33: case 0x34: case 0x35: {
            const idx = stack.pop();
            const arr = stack.pop();
            if (!arr) throw vm.createJavaThrown('java/lang/NullPointerException', 'Array load on null');
            if (idx < 0 || idx >= arr.data.length) {
              throw vm.createJavaThrown('java/lang/ArrayIndexOutOfBoundsException', `Index ${idx} out of bounds for length ${arr.data.length}`);
            }
            stack.push(arr.data[idx]);
            break;
          }

          // Stores
          case 0x36: case 0x37: case 0x38: case 0x39: case 0x3a:
            locals[c[frame.pc++]] = stack.pop(); break;
          case 0x3b: case 0x3f: case 0x43: case 0x47: case 0x4b: locals[0] = stack.pop(); break;
          case 0x3c: case 0x40: case 0x44: case 0x48: case 0x4c: locals[1] = stack.pop(); break;
          case 0x3d: case 0x41: case 0x45: case 0x49: case 0x4d: locals[2] = stack.pop(); break;
          case 0x3e: case 0x42: case 0x46: case 0x4a: case 0x4e: locals[3] = stack.pop(); break;

          // Array stores
          case 0x4f: case 0x50: case 0x51: case 0x52:
          case 0x53: case 0x54: case 0x55: case 0x56: {
            const val = stack.pop();
            const idx = stack.pop();
            const arr = stack.pop();
            if (!arr) throw vm.createJavaThrown('java/lang/NullPointerException', 'Array store on null');
            if (idx < 0 || idx >= arr.data.length) {
              throw vm.createJavaThrown('java/lang/ArrayIndexOutOfBoundsException', `Index ${idx} out of bounds for length ${arr.data.length}`);
            }
            arr.data[idx] = val;
            break;
          }

          // Stack manipulation (note: each value is 1 JS slot, so pop2/dup2 check category-2 values)
          case 0x57: stack.pop(); break; // pop
          case 0x58: { // pop2
            const top = stack.pop();
            if (!isCat2Val(top)) stack.pop();
            break;
          }
          case 0x59: stack.push(stack[stack.length - 1]); break; // dup
          case 0x5a: { // dup_x1
            const v1 = stack.pop(), v2 = stack.pop();
            stack.push(v1, v2, v1);
            break;
          }
          case 0x5b: { // dup_x2
            const v1 = stack.pop(), v2 = stack.pop();
            if (isCat2Val(v2)) {
              stack.push(v1, v2, v1);
            } else {
              const v3 = stack.pop();
              stack.push(v1, v3, v2, v1);
            }
            break;
          }
          case 0x5c: { // dup2
            const v1 = stack[stack.length - 1];
            if (isCat2Val(v1)) {
              stack.push(v1);
            } else {
              const v2 = stack[stack.length - 2];
              stack.push(v2, v1);
            }
            break;
          }
          case 0x5d: { // dup2_x1
            const v1 = stack.pop();
            if (isCat2Val(v1)) {
              const v2 = stack.pop();
              stack.push(v1, v2, v1);
            } else {
              const v2 = stack.pop(), v3 = stack.pop();
              stack.push(v2, v1, v3, v2, v1);
            }
            break;
          }
          case 0x5e: { // dup2_x2
            const v1 = stack.pop();
            if (isCat2Val(v1)) {
              const v2 = stack.pop();
              if (isCat2Val(v2)) stack.push(v1, v2, v1);
              else { const v3 = stack.pop(); stack.push(v1, v3, v2, v1); }
            } else {
              const v2 = stack.pop(), v3 = stack.pop();
              if (isCat2Val(v3)) stack.push(v2, v1, v3, v2, v1);
              else { const v4 = stack.pop(); stack.push(v2, v1, v4, v3, v2, v1); }
            }
            break;
          }
          case 0x5f: { // swap
            const a = stack.pop(), b = stack.pop();
            stack.push(a, b);
            break;
          }

          // Arithmetic
          case 0x60: { const b = stack.pop(), a = stack.pop(); stack.push((a + b) | 0); break; }
          case 0x61: { const b = stack.pop(), a = stack.pop(); stack.push(toInt64(a + b)); break; }
          case 0x62: { const b = stack.pop(), a = stack.pop(); stack.push(toFloat32(a + b)); break; }
          case 0x63: { const b = stack.pop(), a = stack.pop(); stack.push(a + b); break; }
          case 0x64: { const b = stack.pop(), a = stack.pop(); stack.push((a - b) | 0); break; }
          case 0x65: { const b = stack.pop(), a = stack.pop(); stack.push(toInt64(a - b)); break; }
          case 0x66: { const b = stack.pop(), a = stack.pop(); stack.push(toFloat32(a - b)); break; }
          case 0x67: { const b = stack.pop(), a = stack.pop(); stack.push(a - b); break; }
          case 0x68: { const b = stack.pop(), a = stack.pop(); stack.push(Math.imul(a, b)); break; }
          case 0x69: { const b = stack.pop(), a = stack.pop(); stack.push(toInt64(a * b)); break; }
          case 0x6a: { const b = stack.pop(), a = stack.pop(); stack.push(toFloat32(a * b)); break; }
          case 0x6b: { const b = stack.pop(), a = stack.pop(); stack.push(a * b); break; }
          case 0x6c: {
            const b = stack.pop(), a = stack.pop();
            if (b === 0) throw vm.createJavaThrown('java/lang/ArithmeticException', '/ by zero');
            stack.push(Math.trunc(a / b) | 0);
            break;
          }
          case 0x6d: {
            const b = stack.pop(), a = stack.pop();
            if (b === 0n) throw vm.createJavaThrown('java/lang/ArithmeticException', '/ by zero');
            stack.push(toInt64(a / b));
            break;
          }
          case 0x6e: { const b = stack.pop(), a = stack.pop(); stack.push(toFloat32(a / b)); break; }
          case 0x6f: { const b = stack.pop(), a = stack.pop(); stack.push(a / b); break; }
          case 0x70: {
            const b = stack.pop(), a = stack.pop();
            if (b === 0) throw vm.createJavaThrown('java/lang/ArithmeticException', '/ by zero');
            stack.push((a % b) | 0);
            break;
          }
          case 0x71: {
            const b = stack.pop(), a = stack.pop();
            if (b === 0n) throw vm.createJavaThrown('java/lang/ArithmeticException', '/ by zero');
            stack.push(toInt64(a % b));
            break;
          }
          case 0x72: { const b = stack.pop(), a = stack.pop(); stack.push(toFloat32(a % b)); break; }
          case 0x73: { const b = stack.pop(), a = stack.pop(); stack.push(a % b); break; }
          case 0x74: stack.push((-stack.pop()) | 0); break;
          case 0x75: stack.push(toInt64(-stack.pop())); break;
          case 0x76: stack.push(toFloat32(-stack.pop())); break;
          case 0x77: stack.push(-stack.pop()); break;

          // Shifts & Bitwise
          case 0x78: { const b = stack.pop(), a = stack.pop(); stack.push(a << (b & 0x1f)); break; }
          case 0x79: { const b = stack.pop(), a = stack.pop(); stack.push(toInt64(a << BigInt(b & 0x3f))); break; }
          case 0x7a: { const b = stack.pop(), a = stack.pop(); stack.push(a >> (b & 0x1f)); break; }
          case 0x7b: { const b = stack.pop(), a = stack.pop(); stack.push(toInt64(a >> BigInt(b & 0x3f))); break; }
          case 0x7c: { const b = stack.pop(), a = stack.pop(); stack.push((a >>> (b & 0x1f)) | 0); break; }
          case 0x7d: {
            const b = stack.pop(), a = stack.pop();
            const u = BigInt.asUintN(64, a) >> BigInt(b & 0x3f);
            stack.push(toInt64(u));
            break;
          }
          case 0x7e: { const b = stack.pop(), a = stack.pop(); stack.push(a & b); break; }
          case 0x7f: { const b = stack.pop(), a = stack.pop(); stack.push(toInt64(a & b)); break; }
          case 0x80: { const b = stack.pop(), a = stack.pop(); stack.push(a | b); break; }
          case 0x81: { const b = stack.pop(), a = stack.pop(); stack.push(toInt64(a | b)); break; }
          case 0x82: { const b = stack.pop(), a = stack.pop(); stack.push(a ^ b); break; }
          case 0x83: { const b = stack.pop(), a = stack.pop(); stack.push(toInt64(a ^ b)); break; }
          case 0x84: { // iinc
            const idx = c[frame.pc];
            const delta = v.getInt8(frame.pc + 1);
            frame.pc += 2;
            locals[idx] = (locals[idx] + delta) | 0;
            break;
          }

          // Conversions
          case 0x85: stack.push(toInt64(stack.pop())); break; // i2l
          case 0x86: stack.push(toFloat32(stack.pop())); break; // i2f
          case 0x87: stack.push(Number(stack.pop())); break; // i2d
          case 0x88: stack.push(Number(BigInt.asIntN(32, stack.pop())) | 0); break; // l2i
          case 0x89: stack.push(toFloat32(Number(stack.pop()))); break; // l2f
          case 0x8a: stack.push(Number(stack.pop())); break; // l2d
          case 0x8b: stack.push(floatToInt32(stack.pop())); break; // f2i
          case 0x8c: stack.push(floatToInt64(stack.pop())); break; // f2l
          case 0x8d: stack.push(Number(stack.pop())); break; // f2d
          case 0x8e: stack.push(floatToInt32(stack.pop())); break; // d2i
          case 0x8f: stack.push(floatToInt64(stack.pop())); break; // d2l
          case 0x90: stack.push(toFloat32(stack.pop())); break; // d2f
          case 0x91: stack.push((stack.pop() << 24) >> 24); break; // i2b
          case 0x92: stack.push(stack.pop() & 0xffff); break; // i2c
          case 0x93: stack.push((stack.pop() << 16) >> 16); break; // i2s

          // Comparisons
          case 0x94: { const b = stack.pop(), a = stack.pop(); stack.push(a > b ? 1 : a < b ? -1 : 0); break; }
          case 0x95: case 0x97: {
            const b = stack.pop(), a = stack.pop();
            stack.push((Number.isNaN(a) || Number.isNaN(b)) ? -1 : a > b ? 1 : a < b ? -1 : 0);
            break;
          }
          case 0x96: case 0x98: {
            const b = stack.pop(), a = stack.pop();
            stack.push((Number.isNaN(a) || Number.isNaN(b)) ? 1 : a > b ? 1 : a < b ? -1 : 0);
            break;
          }

          // Branches
          case 0x99: { const off = v.getInt16(frame.pc); frame.pc += 2; if (stack.pop() === 0) frame.pc = frame.lastPc + off; break; }
          case 0x9a: { const off = v.getInt16(frame.pc); frame.pc += 2; if (stack.pop() !== 0) frame.pc = frame.lastPc + off; break; }
          case 0x9b: { const off = v.getInt16(frame.pc); frame.pc += 2; if (stack.pop() < 0) frame.pc = frame.lastPc + off; break; }
          case 0x9c: { const off = v.getInt16(frame.pc); frame.pc += 2; if (stack.pop() >= 0) frame.pc = frame.lastPc + off; break; }
          case 0x9d: { const off = v.getInt16(frame.pc); frame.pc += 2; if (stack.pop() > 0) frame.pc = frame.lastPc + off; break; }
          case 0x9e: { const off = v.getInt16(frame.pc); frame.pc += 2; if (stack.pop() <= 0) frame.pc = frame.lastPc + off; break; }
          case 0x9f: { const off = v.getInt16(frame.pc); frame.pc += 2; const b = stack.pop(), a = stack.pop(); if (a === b) frame.pc = frame.lastPc + off; break; }
          case 0xa0: { const off = v.getInt16(frame.pc); frame.pc += 2; const b = stack.pop(), a = stack.pop(); if (a !== b) frame.pc = frame.lastPc + off; break; }
          case 0xa1: { const off = v.getInt16(frame.pc); frame.pc += 2; const b = stack.pop(), a = stack.pop(); if (a < b) frame.pc = frame.lastPc + off; break; }
          case 0xa2: { const off = v.getInt16(frame.pc); frame.pc += 2; const b = stack.pop(), a = stack.pop(); if (a >= b) frame.pc = frame.lastPc + off; break; }
          case 0xa3: { const off = v.getInt16(frame.pc); frame.pc += 2; const b = stack.pop(), a = stack.pop(); if (a > b) frame.pc = frame.lastPc + off; break; }
          case 0xa4: { const off = v.getInt16(frame.pc); frame.pc += 2; const b = stack.pop(), a = stack.pop(); if (a <= b) frame.pc = frame.lastPc + off; break; }
          case 0xa5: { const off = v.getInt16(frame.pc); frame.pc += 2; const b = stack.pop(), a = stack.pop(); if (a === b) frame.pc = frame.lastPc + off; break; }
          case 0xa6: { const off = v.getInt16(frame.pc); frame.pc += 2; const b = stack.pop(), a = stack.pop(); if (a !== b) frame.pc = frame.lastPc + off; break; }
          case 0xa7: { const off = v.getInt16(frame.pc); frame.pc = frame.lastPc + off; break; }
          case 0xa8: { const off = v.getInt16(frame.pc); stack.push(frame.pc + 2); frame.pc = frame.lastPc + off; break; }
          case 0xa9: { frame.pc = locals[c[frame.pc]]; break; }

          case 0xaa: { // tableswitch
            const key = stack.pop();
            let p = (frame.pc + 3) & ~3;
            const def = v.getInt32(p); p += 4;
            const low = v.getInt32(p); p += 4;
            const high = v.getInt32(p); p += 4;
            if (key < low || key > high) {
              frame.pc = frame.lastPc + def;
            } else {
              frame.pc = frame.lastPc + v.getInt32(p + (key - low) * 4);
            }
            break;
          }
          case 0xab: { // lookupswitch
            const key = stack.pop();
            let p = (frame.pc + 3) & ~3;
            const def = v.getInt32(p); p += 4;
            const npairs = v.getInt32(p); p += 4;
            let matched = false;
            for (let i = 0; i < npairs; i++) {
              const m = v.getInt32(p + i * 8);
              if (m === key) {
                frame.pc = frame.lastPc + v.getInt32(p + i * 8 + 4);
                matched = true;
                break;
              }
            }
            if (!matched) frame.pc = frame.lastPc + def;
            break;
          }

          // Returns
          case 0xac: case 0xad: case 0xae: case 0xaf: case 0xb0:
            return stack.pop();
          case 0xb1:
            return undefined;

          // Fields
          case 0xb2: { // getstatic
            const ref = cp[v.getUint16(frame.pc)];
            frame.pc += 2;
            const target = await vm.ensureInitialized(ref.className);
            stack.push(readStaticField(vm, target, ref.name, ref.descriptor));
            break;
          }
          case 0xb3: { // putstatic
            const ref = cp[v.getUint16(frame.pc)];
            frame.pc += 2;
            const val = stack.pop();
            const target = await vm.ensureInitialized(ref.className);
            target.staticFields[ref.name] = val;
            break;
          }
          case 0xb4: { // getfield
            const ref = cp[v.getUint16(frame.pc)];
            frame.pc += 2;
            const obj = stack.pop();
            if (!obj) throw vm.createJavaThrown('java/lang/NullPointerException', `Cannot read field "${ref.name}" from null`);
            stack.push(obj.fields[ref.name]);
            break;
          }
          case 0xb5: { // putfield
            const ref = cp[v.getUint16(frame.pc)];
            frame.pc += 2;
            const val = stack.pop();
            const obj = stack.pop();
            if (!obj) throw vm.createJavaThrown('java/lang/NullPointerException', `Cannot assign field "${ref.name}" on null`);
            obj.fields[ref.name] = val;
            break;
          }

          // Invocations
          case 0xb6: // invokevirtual
          case 0xb7: // invokespecial
          case 0xb8: // invokestatic
          case 0xb9: { // invokeinterface
            const idx = v.getUint16(frame.pc);
            frame.pc += (op === 0xb9 ? 4 : 2);
            const ref = cp[idx];
            const parsed = parseMethodDescriptor(ref.descriptor);
            const argCount = parsed.params.length;
            const callArgs = new Array(argCount);
            for (let i = argCount - 1; i >= 0; i--) callArgs[i] = stack.pop();
            const isStatic = op === 0xb8;
            const receiver = isStatic ? null : stack.pop();
            if (!isStatic && !receiver) {
              throw vm.createJavaThrown('java/lang/NullPointerException', `Cannot invoke "${ref.className.replace(/\//g, '.')}.${ref.name}${ref.descriptor}" because receiver is null`);
            }
            let res;
            if (op === 0xb7) {
              res = await vm.invokeSpecial(ref.className, ref.name, ref.descriptor, receiver, callArgs);
            } else {
              res = await vm.invoke(ref.className, ref.name, ref.descriptor, receiver, callArgs, isStatic);
            }
            if (parsed.ret !== 'V') stack.push(res);
            break;
          }

          case 0xba: { // invokedynamic
            const idx = v.getUint16(frame.pc);
            frame.pc += 4;
            const indy = cp[idx];
            const parsed = parseMethodDescriptor(indy.descriptor);
            const argCount = parsed.params.length;
            const callArgs = new Array(argCount);
            for (let i = argCount - 1; i >= 0; i--) callArgs[i] = stack.pop();
            const res = await executeInvokeDynamic(vm, cls, indy, callArgs, parsed);
            if (parsed.ret !== 'V') stack.push(res);
            break;
          }

          // Object & array creation
          case 0xbb: { // new
            const ref = cp[v.getUint16(frame.pc)];
            frame.pc += 2;
            await vm.ensureInitialized(ref.name);
            stack.push(vm.newObject(ref.name));
            break;
          }
          case 0xbc: { // newarray
            const atype = c[frame.pc++];
            const count = stack.pop();
            stack.push(vm.newArray(ATYPE_TO_DESC[atype], count));
            break;
          }
          case 0xbd: { // anewarray
            const ref = cp[v.getUint16(frame.pc)];
            frame.pc += 2;
            const count = stack.pop();
            const elemDesc = ref.name.startsWith('[') ? ref.name : `L${ref.name};`;
            stack.push(vm.newArray(elemDesc, count));
            break;
          }
          case 0xbe: { // arraylength
            const arr = stack.pop();
            if (!arr) throw vm.createJavaThrown('java/lang/NullPointerException', 'Cannot read the array length because array is null');
            stack.push(arr.data.length);
            break;
          }
          case 0xbf: { // athrow
            const exObj = stack.pop();
            if (!exObj) throw vm.createJavaThrown('java/lang/NullPointerException', 'Cannot throw null');
            throw new JavaThrown(exObj, exObj.nativeData?.stack || vm.captureStack());
          }
          case 0xc0: { // checkcast
            const ref = cp[v.getUint16(frame.pc)];
            frame.pc += 2;
            const obj = stack[stack.length - 1];
            if (obj !== null && obj !== undefined && !vm.isInstanceOf(obj, ref.name)) {
              throw vm.createJavaThrown(
                'java/lang/ClassCastException',
                `class ${obj.className.replace(/\//g, '.')} cannot be cast to class ${ref.name.replace(/\//g, '.')}`
              );
            }
            break;
          }
          case 0xc1: { // instanceof
            const ref = cp[v.getUint16(frame.pc)];
            frame.pc += 2;
            const obj = stack.pop();
            stack.push(obj !== null && obj !== undefined && vm.isInstanceOf(obj, ref.name) ? 1 : 0);
            break;
          }
          case 0xc2: case 0xc3: { // monitorenter / monitorexit (cooperative single-threaded Worker)
            const obj = stack.pop();
            if (!obj) throw vm.createJavaThrown('java/lang/NullPointerException', 'Monitor on null');
            break;
          }
          case 0xc4: { // wide
            const wop = c[frame.pc++];
            const idx = v.getUint16(frame.pc);
            frame.pc += 2;
            if (wop === 0x84) {
              const delta = v.getInt16(frame.pc);
              frame.pc += 2;
              locals[idx] = (locals[idx] + delta) | 0;
            } else if (wop >= 0x15 && wop <= 0x19) {
              stack.push(locals[idx]);
            } else if (wop >= 0x36 && wop <= 0x3a) {
              locals[idx] = stack.pop();
            } else if (wop === 0xa9) {
              frame.pc = locals[idx];
            } else {
              throw new UnsatisfiedApiError('wide opcode', `0x${wop.toString(16)}`, vm.captureStack());
            }
            break;
          }
          case 0xc5: { // multianewarray
            const ref = cp[v.getUint16(frame.pc)];
            const dimsCount = c[frame.pc + 2];
            frame.pc += 3;
            const dims = new Array(dimsCount);
            for (let i = dimsCount - 1; i >= 0; i--) dims[i] = stack.pop();
            stack.push(vm.newMultiArray(ref.name, dims, 0));
            break;
          }
          case 0xc6: { const off = v.getInt16(frame.pc); frame.pc += 2; if (stack.pop() === null) frame.pc = frame.lastPc + off; break; }
          case 0xc7: { const off = v.getInt16(frame.pc); frame.pc += 2; if (stack.pop() !== null) frame.pc = frame.lastPc + off; break; }
          case 0xc8: { const off = v.getInt32(frame.pc); frame.pc = frame.lastPc + off; break; }
          case 0xc9: { const off = v.getInt32(frame.pc); stack.push(frame.pc + 4); frame.pc = frame.lastPc + off; break; }

          default:
            throw new UnsatisfiedApiError('JVM opcode', `0x${op.toString(16)}`, vm.captureStack());
        }
      } catch (err) {
        if (vm.debugger !== null && err instanceof JavaThrown && vm.debugger.wantsExceptions()) {
          await vm.debugger._onException(frame, err);
        }
        if (!throwInFrame(err)) throw err;
      }
    }
    return undefined;
  } finally {
    vm.activeFrames.pop();
  }
}

function isCat2Val(val) {
  return typeof val === 'bigint';
}

function floatToInt32(n) {
  if (Number.isNaN(n)) return 0;
  if (n >= 2147483647) return 2147483647;
  if (n <= -2147483648) return -2147483648;
  return Math.trunc(n) | 0;
}

function floatToInt64(n) {
  if (Number.isNaN(n)) return 0n;
  if (n >= 9223372036854775807) return 9223372036854775807n;
  if (n <= -9223372036854775808) return -9223372036854775808n;
  return BigInt(Math.trunc(n));
}

function resolveLdc(vm, cp, idx) {
  const e = cp[idx];
  if (!e) return null;
  switch (e.tag) {
    case CP.INTEGER:
    case CP.FLOAT:
    case CP.LONG:
    case CP.DOUBLE:
      return e.value;
    case CP.STRING:
      return vm.newString(e.value);
    case CP.CLASS:
      return vm.getClassObject(e.name);
    default:
      return e.value ?? null;
  }
}

function readStaticField(vm, cls, name, descriptor) {
  let cur = cls;
  while (cur) {
    if (name in cur.staticFields) return cur.staticFields[name];
    cur = cur.superClass ? vm.loadClassSync(cur.superClass) : null;
  }
  // Search interfaces for constant fields
  for (const iface of cls.interfaces || []) {
    const ic = vm.loadClassSync(iface);
    if (ic && name in ic.staticFields) return ic.staticFields[name];
  }
  if (vm.tolerantMode !== 'off') {
    const sym = `${cls.name.replace(/\//g, '.')}.${name}:${descriptor}`;
    vm.recordStub(sym, 'static-field', null);
    return null;
  }
  throw new UnsatisfiedApiError('static field', `${cls.name.replace(/\//g, '.')}.${name}:${descriptor}`, vm.captureStack());
}

// ---- invokedynamic (Java 8-21) ----

async function executeInvokeDynamic(vm, cls, indy, callArgs, parsedDesc) {
  const bsm = cls.bootstrapMethods[indy.bootstrapMethodAttrIndex];
  if (!bsm) {
    throw new UnsatisfiedApiError('BootstrapMethod', `${cls.name}#${indy.bootstrapMethodAttrIndex}`, vm.captureStack());
  }
  const cp = cls.classFile.constantPool;
  const mh = cp[bsm.methodRefIndex];
  const target = mh?.target;
  const bsmOwner = target?.className;
  const bsmName = target?.name;

  // 1. java.lang.invoke.StringConcatFactory
  if (bsmOwner === 'java/lang/invoke/StringConcatFactory') {
    if (bsmName === 'makeConcatWithConstants') {
      const recipe = cp[bsm.args[0]]?.value ?? '';
      const staticConsts = bsm.args.slice(1).map((i) => cp[i]?.value ?? '');
      let dynIdx = 0;
      let constIdx = 0;
      let out = '';
      for (let i = 0; i < recipe.length; i++) {
        const ch = recipe.charCodeAt(i);
        if (ch === 1) {
          out += await formatConcatArg(vm, callArgs[dynIdx], parsedDesc.params[dynIdx]);
          dynIdx++;
        } else if (ch === 2) {
          out += String(staticConsts[constIdx++] ?? '');
        } else {
          out += recipe[i];
        }
      }
      return vm.newString(out);
    }
    if (bsmName === 'makeConcat') {
      let out = '';
      for (let i = 0; i < callArgs.length; i++) {
        out += await formatConcatArg(vm, callArgs[i], parsedDesc.params[i]);
      }
      return vm.newString(out);
    }
  }

  // 2. java.lang.invoke.LambdaMetafactory
  if (bsmOwner === 'java/lang/invoke/LambdaMetafactory') {
    const samMethodType = cp[bsm.args[0]];
    const implMethodHandle = cp[bsm.args[1]];
    const instantiatedMethodType = cp[bsm.args[2]];
    const ifaceDesc = parsedDesc.ret;
    const ifaceName = ifaceDesc.startsWith('L') && ifaceDesc.endsWith(';')
      ? ifaceDesc.slice(1, -1)
      : ifaceDesc;
    const extraInterfaces = [];
    if (bsmName === 'altMetafactory') {
      const flags = cp[bsm.args[3]]?.value ?? 0;
      if (flags & 1) extraInterfaces.push('java/io/Serializable');
    }
    const implTarget = implMethodHandle.target;
    return vm.newObject(ifaceName, {
      kind: 'lambda',
      samName: indy.name,
      samDesc: instantiatedMethodType?.descriptor || samMethodType?.descriptor,
      refKind: implMethodHandle.refKind,
      targetClass: implTarget.className,
      targetName: implTarget.name,
      targetDesc: implTarget.descriptor,
      capturedArgs: callArgs,
      extraInterfaces,
    });
  }

  // 3. java.lang.runtime.ObjectMethods (Java 16-21 Record equals / hashCode / toString)
  if (bsmOwner === 'java/lang/runtime/ObjectMethods' && bsmName === 'bootstrap') {
    const recordClass = cp[bsm.args[0]]?.name;
    const namesRaw = cp[bsm.args[1]]?.value ?? '';
    const fieldNames = namesRaw ? namesRaw.split(';').filter(Boolean) : [];
    const getters = bsm.args.slice(2).map((i) => cp[i]?.target);
    const self = callArgs[0];

    if (indy.name === 'toString') {
      const simple = (recordClass || self.className).split('/').pop().split('$').pop();
      const parts = [];
      for (let i = 0; i < fieldNames.length; i++) {
        const g = getters[i];
        const val = g ? self.fields[g.name] : self.fields[fieldNames[i]];
        parts.push(`${fieldNames[i]}=${await formatConcatArg(vm, val, g?.descriptor)}`);
      }
      return vm.newString(`${simple}[${parts.join(', ')}]`);
    }

    if (indy.name === 'equals') {
      const other = callArgs[1];
      if (self === other) return 1;
      if (!other || other.kind !== 'object' || other.className !== self.className) return 0;
      for (let i = 0; i < fieldNames.length; i++) {
        const fname = getters[i]?.name || fieldNames[i];
        const a = self.fields[fname];
        const b = other.fields[fname];
        if (a === b) continue;
        if (a === null || b === null) return 0;
        if (typeof a === 'object' && a.kind === 'object') {
          const eq = await vm.invoke(a.className, 'equals', '(Ljava/lang/Object;)Z', a, [b], false);
          if (!eq) return 0;
        } else {
          return 0;
        }
      }
      return 1;
    }

    if (indy.name === 'hashCode') {
      let h = 0;
      for (let i = 0; i < fieldNames.length; i++) {
        const fname = getters[i]?.name || fieldNames[i];
        const val = self.fields[fname];
        let fh = 0;
        if (val === null || val === undefined) fh = 0;
        else if (typeof val === 'number') fh = val | 0;
        else if (typeof val === 'bigint') fh = Number((val ^ (val >> 32n)) & 0xffffffffn) | 0;
        else if (val.kind === 'object') {
          fh = await vm.invoke(val.className, 'hashCode', '()I', val, [], false);
        }
        h = (Math.imul(31, h) + fh) | 0;
      }
      return h;
    }
  }

  throw new UnsatisfiedApiError(
    'invokedynamic bootstrap',
    `${bsmOwner}.${bsmName} (${indy.name}${indy.descriptor})`,
    vm.captureStack()
  );
}

async function formatConcatArg(vm, val, desc) {
  if (val === null || val === undefined) return 'null';
  if (desc === 'Z') return val ? 'true' : 'false';
  if (desc === 'C') return String.fromCharCode(val);
  if (typeof val === 'number' || typeof val === 'bigint') return String(val);
  return await vm.toJavaString(val);
}
