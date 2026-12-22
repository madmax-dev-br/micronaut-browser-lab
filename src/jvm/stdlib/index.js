// Registers all JDK 21 standard library host classes into a Jvm instance.

import { registerLangClasses } from './lang.js';
import { registerUtilClasses } from './util.js';
import { registerTimeMathIoClasses } from './time-math-io.js';
import { registerNetLoggingJsonClasses } from './net-logging-json.js';

export function registerStdlib(vm) {
  registerLangClasses(vm);
  registerUtilClasses(vm);
  registerTimeMathIoClasses(vm);
  registerNetLoggingJsonClasses(vm);
}
