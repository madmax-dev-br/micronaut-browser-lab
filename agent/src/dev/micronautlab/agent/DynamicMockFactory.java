package dev.micronautlab.agent;

import io.micronaut.context.ApplicationContext;

import javax.tools.*;
import java.io.*;
import java.lang.invoke.MethodHandles;
import java.lang.reflect.*;
import java.net.URI;
import java.net.URL;
import java.net.URLClassLoader;
import java.util.*;
import java.util.concurrent.Callable;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Dynamically creates DI replacement beans for all 3 modes:
 * - stub: interface Proxy or in-process javac subclass allocated via Unsafe (bypassing broken constructor deps)
 * - spy: interface Proxy or in-process javac subclass wrapping real bean instance
 * - source: compiles user-provided Java source in-process via ToolProvider.getSystemJavaCompiler() and instantiates it
 */
public final class DynamicMockFactory {
    private static final AtomicInteger SEQ = new AtomicInteger(0);
    private static final Map<Class<?>, Class<?>> GENERATED_SUBCLASS_CACHE = new ConcurrentHashMap<>();
    private static final Object UNSAFE = acquireUnsafe();
    private static final Method UNSAFE_ALLOCATE = acquireUnsafeAllocate(UNSAFE);
    private static final Pattern PKG_PATTERN = Pattern.compile("(?m)^\\s*package\\s+([a-zA-Z0-9_.]+)\\s*;");
    private static final Pattern TYPE_PATTERN = Pattern.compile("\\b(?:public\\s+)?(?:final\\s+)?(?:class|record)\\s+([A-Za-z_$][A-Za-z0-9_$]*)");

    private DynamicMockFactory() {}

    private static Object acquireUnsafe() {
        try {
            Class<?> unsafeCls = Class.forName("sun.misc.Unsafe");
            Field f = unsafeCls.getDeclaredField("theUnsafe");
            f.setAccessible(true);
            return f.get(null);
        } catch (Throwable ignored) {
            return null;
        }
    }

    private static Method acquireUnsafeAllocate(Object unsafe) {
        if (unsafe == null) return null;
        try {
            return unsafe.getClass().getMethod("allocateInstance", Class.class);
        } catch (Throwable ignored) {
            return null;
        }
    }

    private static Object allocateInstance(Class<?> cls) throws Exception {
        if (UNSAFE != null && UNSAFE_ALLOCATE != null) {
            return UNSAFE_ALLOCATE.invoke(UNSAFE, cls);
        }
        return null;
    }

    public static Object createStub(Class<?> targetClass) throws Exception {
        if (targetClass.isInterface()) {
            return createInterfaceProxy(targetClass, "stub", null);
        }
        return createSubclassProxy(targetClass, "stub", null);
    }

    public static Object createSpy(Class<?> targetClass, Object realInstance) throws Exception {
        if (targetClass.isInterface()) {
            return createInterfaceProxy(targetClass, "spy", realInstance);
        }
        if (Modifier.isFinal(targetClass.getModifiers())) {
            // If concrete class is final, see if we can proxy its interfaces
            Class<?>[] ifaces = targetClass.getInterfaces();
            if (ifaces.length > 0) {
                return createInterfaceProxy(ifaces[0], "spy", realInstance);
            }
            throw new IllegalStateException("Cannot subclass final concrete class " + targetClass.getName() + " for spy mode");
        }
        return createSubclassProxy(targetClass, "spy", realInstance);
    }

    public static Object createFromSource(Class<?> targetClass, MockRegistry.ClassMockSpec spec, ApplicationContext context) throws Exception {
        String source = spec.javaSource;
        if (source == null || source.isBlank()) {
            throw new IllegalArgumentException("Class mock in 'source' mode for " + spec.className + " requires non-empty javaSource");
        }
        String pkg = "";
        Matcher pm = PKG_PATTERN.matcher(source);
        if (pm.find()) pkg = pm.group(1);

        Matcher tm = TYPE_PATTERN.matcher(source);
        if (!tm.find()) {
            throw new IllegalArgumentException("Could not find class or record declaration in javaSource for " + spec.className);
        }
        String simpleName = tm.group(1);
        String fqcn = pkg.isEmpty() ? simpleName : (pkg + "." + simpleName);

        ClassLoader parent = targetClass != null ? targetClass.getClassLoader() : Thread.currentThread().getContextClassLoader();
        Map<String, byte[]> compiled = compileJavaSource(fqcn, source, parent);
        InMemoryClassLoader loader = new InMemoryClassLoader(parent, compiled);
        Class<?> compiledClass = loader.loadClass(fqcn);

        if (targetClass != null && !targetClass.isAssignableFrom(compiledClass)) {
            throw new IllegalArgumentException(
                "Compiled class " + fqcn + " is not assignable to target type " + targetClass.getName()
                    + " (ensure it extends/implements " + targetClass.getSimpleName() + ")"
            );
        }

        Object instance = instantiateCompiledClass(compiledClass, context);
        MockRegistry.get().recordSourceInjection(spec, compiledClass);
        MockRegistry.get().markCreatedInstance(instance);
        return instance;
    }

    private static Object instantiateCompiledClass(Class<?> cls, ApplicationContext context) throws Exception {
        Constructor<?>[] ctors = cls.getDeclaredConstructors();
        Arrays.sort(ctors, Comparator.comparingInt(Constructor::getParameterCount));

        // 1. Prefer no-arg constructor
        for (Constructor<?> c : ctors) {
            if (c.getParameterCount() == 0) {
                c.setAccessible(true);
                return c.newInstance();
            }
        }
        // 2. Try DI constructor injection from ApplicationContext
        if (context != null) {
            for (Constructor<?> c : ctors) {
                try {
                    Class<?>[] pTypes = c.getParameterTypes();
                    Object[] args = new Object[pTypes.length];
                    for (int i = 0; i < pTypes.length; i++) {
                        if (pTypes[i] == ApplicationContext.class) args[i] = context;
                        else args[i] = context.getBean(pTypes[i]);
                    }
                    c.setAccessible(true);
                    return c.newInstance(args);
                } catch (Throwable ignored) {}
            }
        }
        // 3. Fallback to Unsafe allocation
        Object alloc = allocateInstance(cls);
        if (alloc != null) {
            return alloc;
        }
        throw new IllegalStateException("No instantiable constructor found on compiled class " + cls.getName());
    }

    private static Object createInterfaceProxy(Class<?> iface, String mode, Object delegate) {
        ClassLoader cl = iface.getClassLoader();
        if (cl == null) cl = Thread.currentThread().getContextClassLoader();
        Object proxy = Proxy.newProxyInstance(cl, new Class<?>[]{iface}, (p, method, args) -> {
            String desc = methodDescriptor(method);
            Callable<Object> delegateCall = delegate == null ? null : () -> {
                try {
                    method.setAccessible(true);
                    return method.invoke(delegate, args);
                } catch (InvocationTargetException ite) {
                    Throwable cause = ite.getTargetException();
                    if (cause instanceof Exception ex) throw ex;
                    MockRegistry.sneakyThrow(cause);
                    return null;
                }
            };
            return MockRegistry.get().invokeIntercepted(
                p, iface, mode, method.getName(), desc,
                method.getGenericReturnType(), method.getReturnType(), args, delegateCall
            );
        });
        MockRegistry.get().markCreatedInstance(proxy);
        return proxy;
    }

    private static Object createSubclassProxy(Class<?> targetClass, String mode, Object delegate) throws Exception {
        Class<?> subClass = GENERATED_SUBCLASS_CACHE.computeIfAbsent(targetClass, cls -> {
            try {
                return compileSubclass(cls);
            } catch (Exception e) {
                throw new RuntimeException("Failed to generate mock subclass for " + cls.getName() + ": " + e.getMessage(), e);
            }
        });

        Object inst = allocateInstance(subClass);
        if (inst == null) {
            Constructor<?> ctor = subClass.getDeclaredConstructor();
            ctor.setAccessible(true);
            inst = ctor.newInstance();
        }
        Method initMethod = subClass.getMethod("__mlab_init", Class.class, String.class, Object.class);
        initMethod.invoke(inst, targetClass, mode, delegate);
        MockRegistry.get().markCreatedInstance(inst);
        return inst;
    }

    private static Class<?> compileSubclass(Class<?> targetClass) throws Exception {
        String targetPkg = targetClass.getPackageName();
        boolean inRestrictedPkg = targetPkg.startsWith("java.") || targetPkg.startsWith("javax.")
            || targetPkg.startsWith("sun.") || targetPkg.startsWith("jdk.");
        String genPkg = inRestrictedPkg ? "dev.micronautlab.agent.gen" : targetPkg;
        String simpleName = targetClass.getSimpleName() + "$$MlabProxy$" + SEQ.incrementAndGet();
        String fqcn = genPkg.isEmpty() ? simpleName : (genPkg + "." + simpleName);

        StringBuilder src = new StringBuilder(4096);
        if (!genPkg.isEmpty()) {
            src.append("package ").append(genPkg).append(";\n\n");
        }
        src.append("public class ").append(simpleName)
            .append(" extends ").append(typeNameForSource(targetClass)).append(" {\n");
        src.append("  private Class<?> __mlab_target;\n");
        src.append("  private String __mlab_mode;\n");
        src.append("  private ").append(typeNameForSource(targetClass)).append(" __mlab_delegate;\n\n");

        // Synthetic constructor matching any accessible superclass constructor (never called when Unsafe is used)
        Constructor<?> superCtor = pickSuperConstructor(targetClass, !inRestrictedPkg);
        if (superCtor != null) {
            src.append("  public ").append(simpleName).append("()");
            Class<?>[] exTypes = superCtor.getExceptionTypes();
            if (exTypes.length > 0) {
                src.append(" throws ");
                for (int i = 0; i < exTypes.length; i++) {
                    if (i > 0) src.append(", ");
                    src.append(typeNameForSource(exTypes[i]));
                }
            }
            src.append(" {\n    super(");
            Class<?>[] pTypes = superCtor.getParameterTypes();
            for (int i = 0; i < pTypes.length; i++) {
                if (i > 0) src.append(", ");
                src.append(defaultLiteralForSource(pTypes[i]));
            }
            src.append(");\n  }\n\n");
        }

        src.append("  public void __mlab_init(Class<?> target, String mode, Object delegate) {\n");
        src.append("    this.__mlab_target = target;\n");
        src.append("    this.__mlab_mode = mode;\n");
        src.append("    this.__mlab_delegate = (").append(typeNameForSource(targetClass)).append(") delegate;\n");
        src.append("  }\n\n");

        // Helper to resolve superclass generic return type accurately at runtime
        src.append("  private static java.lang.reflect.Type __mlab_retType(Class<?> target, String name, Class<?>... params) {\n");
        src.append("    for (Class<?> c = target; c != null; c = c.getSuperclass()) {\n");
        src.append("      try { return c.getDeclaredMethod(name, params).getGenericReturnType(); } catch (NoSuchMethodException ignored) {}\n");
        src.append("    }\n");
        src.append("    try { return target.getMethod(name, params).getGenericReturnType(); } catch (NoSuchMethodException e) { return Object.class; }\n");
        src.append("  }\n\n");

        // Collect all overridable public/protected non-final non-static methods
        Map<String, Method> overridable = collectOverridableMethods(targetClass);
        int mIdx = 0;
        for (Method m : overridable.values()) {
            mIdx++;
            emitMethodOverride(src, m, mIdx);
        }

        src.append("}\n");

        Map<String, byte[]> compiled = compileJavaSource(fqcn, src.toString(), targetClass.getClassLoader());
        byte[] mainBytes = compiled.get(fqcn);
        if (mainBytes == null) {
            throw new IllegalStateException("Compiler did not produce class bytes for " + fqcn);
        }

        // Prefer defining in targetClass's own ClassLoader & package via MethodHandles.privateLookupIn
        // so package-private access and classloader visibility match the Micronaut app 100%.
        if (!inRestrictedPkg && compiled.size() == 1) {
            try {
                MethodHandles.Lookup lookup = MethodHandles.privateLookupIn(targetClass, MethodHandles.lookup());
                return lookup.defineClass(mainBytes);
            } catch (Throwable ignored) {
                // Fall back to child InMemoryClassLoader
            }
        }

        InMemoryClassLoader loader = new InMemoryClassLoader(targetClass.getClassLoader(), compiled);
        return loader.loadClass(fqcn);
    }

    private static void emitMethodOverride(StringBuilder src, Method m, int idx) {
        int mods = m.getModifiers();
        String vis = Modifier.isPublic(mods) ? "public" : "protected";
        Class<?> ret = m.getReturnType();
        Class<?>[] params = m.getParameterTypes();
        Class<?>[] exTypes = m.getExceptionTypes();
        String desc = methodDescriptor(m);

        // Cache generic return type in a static field for fast dispatch
        String rtField = "__mlab_rt_" + idx;
        src.append("  private static volatile java.lang.reflect.Type ").append(rtField).append(";\n");

        src.append("  @Override\n");
        src.append("  ").append(vis).append(' ').append(typeNameForSource(ret)).append(' ')
            .append(m.getName()).append('(');
        for (int i = 0; i < params.length; i++) {
            if (i > 0) src.append(", ");
            src.append(typeNameForSource(params[i])).append(" p").append(i);
        }
        src.append(')');
        if (exTypes.length > 0) {
            src.append(" throws ");
            for (int i = 0; i < exTypes.length; i++) {
                if (i > 0) src.append(", ");
                src.append(typeNameForSource(exTypes[i]));
            }
        }
        src.append(" {\n");
        src.append("    try {\n");
        src.append("      java.lang.reflect.Type __rt = ").append(rtField).append(";\n");
        src.append("      if (__rt == null) {\n");
        src.append("        __rt = __mlab_retType(this.__mlab_target, \"").append(m.getName()).append('"');
        for (Class<?> p : params) {
            src.append(", ").append(typeNameForSource(p)).append(".class");
        }
        src.append(");\n");
        src.append("        ").append(rtField).append(" = __rt;\n");
        src.append("      }\n");

        src.append("      Object[] __args = new Object[]{");
        for (int i = 0; i < params.length; i++) {
            if (i > 0) src.append(", ");
            src.append("p").append(i);
        }
        src.append("};\n");

        src.append("      java.util.concurrent.Callable<Object> __del = this.__mlab_delegate == null ? null : () -> {\n");
        if (ret == void.class) {
            src.append("        this.__mlab_delegate.").append(m.getName()).append('(');
            for (int i = 0; i < params.length; i++) {
                if (i > 0) src.append(", ");
                src.append("p").append(i);
            }
            src.append(");\n        return null;\n");
        } else {
            src.append("        return this.__mlab_delegate.").append(m.getName()).append('(');
            for (int i = 0; i < params.length; i++) {
                if (i > 0) src.append(", ");
                src.append("p").append(i);
            }
            src.append(");\n");
        }
        src.append("      };\n");

        src.append("      Object __res = dev.micronautlab.agent.MockRegistry.get().invokeIntercepted(\n");
        src.append("        this, this.__mlab_target, this.__mlab_mode, \"").append(m.getName()).append("\", \"")
            .append(desc).append("\", __rt, ").append(typeNameForSource(ret)).append(".class, __args, __del);\n");

        if (ret == void.class) {
            src.append("      return;\n");
        } else if (ret.isPrimitive()) {
            String boxed = boxedName(ret);
            src.append("      return __res == null ? ").append(defaultLiteralForSource(ret))
                .append(" : ((").append(boxed).append(") __res).").append(ret.getName()).append("Value();\n");
        } else {
            src.append("      return (").append(typeNameForSource(ret)).append(") __res;\n");
        }

        src.append("    } catch (Throwable __t) {\n");
        src.append("      dev.micronautlab.agent.MockRegistry.sneakyThrow(__t);\n");
        if (ret != void.class) {
            src.append("      return ").append(defaultLiteralForSource(ret)).append(";\n");
        }
        src.append("    }\n");
        src.append("  }\n\n");
    }

    private static Map<String, Method> collectOverridableMethods(Class<?> targetClass) {
        Map<String, Method> map = new LinkedHashMap<>();
        Set<String> finalKeys = new HashSet<>();
        for (Class<?> cur = targetClass; cur != null && cur != Object.class; cur = cur.getSuperclass()) {
            for (Method m : cur.getDeclaredMethods()) {
                if (m.isSynthetic() || m.isBridge()) continue;
                int mods = m.getModifiers();
                if (Modifier.isStatic(mods) || Modifier.isPrivate(mods)) continue;
                if (!Modifier.isPublic(mods) && !Modifier.isProtected(mods)) continue;
                String key = m.getName() + paramListKey(m.getParameterTypes());
                if (Modifier.isFinal(mods)) {
                    finalKeys.add(key);
                    continue;
                }
                if (!finalKeys.contains(key) && !map.containsKey(key)) {
                    map.put(key, m);
                }
            }
        }
        return map;
    }

    private static Constructor<?> pickSuperConstructor(Class<?> cls, boolean samePackage) {
        Constructor<?>[] ctors = cls.getDeclaredConstructors();
        Arrays.sort(ctors, Comparator.comparingInt(Constructor::getParameterCount));
        for (Constructor<?> c : ctors) {
            int mods = c.getModifiers();
            if (Modifier.isPublic(mods) || Modifier.isProtected(mods)) return c;
            if (samePackage && !Modifier.isPrivate(mods)) return c;
        }
        return null;
    }

    public static Map<String, byte[]> compileJavaSource(String fqcn, String sourceCode, ClassLoader referenceLoader) throws Exception {
        JavaCompiler compiler = ToolProvider.getSystemJavaCompiler();
        if (compiler == null) {
            throw new IllegalStateException("JDK JavaCompiler (ToolProvider.getSystemJavaCompiler) is unavailable. Run with a full OpenJDK 21 JDK (not a JRE).");
        }

        DiagnosticCollector<JavaFileObject> diagnostics = new DiagnosticCollector<>();
        StandardJavaFileManager stdFm = compiler.getStandardFileManager(diagnostics, Locale.ROOT, null);
        InMemoryFileManager memFm = new InMemoryFileManager(stdFm);

        JavaFileObject sourceObj = new StringJavaFileObject(fqcn, sourceCode);
        String classpath = buildCompilerClasspath(referenceLoader);
        List<String> options = new ArrayList<>();
        options.add("-parameters");
        if (!classpath.isEmpty()) {
            options.add("-classpath");
            options.add(classpath);
        }

        JavaCompiler.CompilationTask task = compiler.getTask(
            null, memFm, diagnostics, options, null, List.of(sourceObj)
        );
        boolean ok = Boolean.TRUE.equals(task.call());
        if (!ok) {
            StringBuilder sb = new StringBuilder("Java compilation failed for ").append(fqcn).append(":\n");
            for (Diagnostic<? extends JavaFileObject> d : diagnostics.getDiagnostics()) {
                if (d.getKind() == Diagnostic.Kind.ERROR) {
                    sb.append("  line ").append(d.getLineNumber()).append(':').append(d.getColumnNumber())
                        .append(": ").append(d.getMessage(Locale.ROOT)).append('\n');
                }
            }
            throw new IllegalArgumentException(sb.toString().trim());
        }
        return memFm.getClassBytes();
    }

    private static String buildCompilerClasspath(ClassLoader cl) {
        Set<String> entries = new LinkedHashSet<>();
        String sysCp = System.getProperty("java.class.path", "");
        if (!sysCp.isEmpty()) {
            Collections.addAll(entries, sysCp.split(Pattern.quote(File.pathSeparator)));
        }
        for (ClassLoader cur = cl; cur != null; cur = cur.getParent()) {
            if (cur instanceof URLClassLoader ucl) {
                for (URL u : ucl.getURLs()) {
                    try {
                        if ("file".equals(u.getProtocol())) {
                            entries.add(new File(u.toURI()).getAbsolutePath());
                        }
                    } catch (Exception ignored) {}
                }
            }
        }
        // Also ensure agent jar is on classpath so generated proxies can reference MockRegistry
        try {
            URL agentLoc = DynamicMockFactory.class.getProtectionDomain().getCodeSource().getLocation();
            if (agentLoc != null && "file".equals(agentLoc.getProtocol())) {
                entries.add(new File(agentLoc.toURI()).getAbsolutePath());
            }
        } catch (Exception ignored) {}
        return String.join(File.pathSeparator, entries);
    }

    private static String paramListKey(Class<?>[] params) {
        StringBuilder sb = new StringBuilder("(");
        for (Class<?> p : params) sb.append(descriptorOf(p));
        sb.append(')');
        return sb.toString();
    }

    public static String methodDescriptor(Method m) {
        StringBuilder sb = new StringBuilder("(");
        for (Class<?> p : m.getParameterTypes()) sb.append(descriptorOf(p));
        sb.append(')').append(descriptorOf(m.getReturnType()));
        return sb.toString();
    }

    private static String descriptorOf(Class<?> c) {
        if (c == void.class) return "V";
        if (c == boolean.class) return "Z";
        if (c == byte.class) return "B";
        if (c == short.class) return "S";
        if (c == char.class) return "C";
        if (c == int.class) return "I";
        if (c == long.class) return "J";
        if (c == float.class) return "F";
        if (c == double.class) return "D";
        if (c.isArray()) return "[" + descriptorOf(c.getComponentType());
        return "L" + c.getName().replace('.', '/') + ";";
    }

    private static String typeNameForSource(Class<?> c) {
        if (c.isArray()) return typeNameForSource(c.getComponentType()) + "[]";
        String canon = c.getCanonicalName();
        return canon != null ? canon : c.getName().replace('$', '.');
    }

    private static String defaultLiteralForSource(Class<?> c) {
        if (c == boolean.class) return "false";
        if (c == byte.class) return "(byte) 0";
        if (c == short.class) return "(short) 0";
        if (c == char.class) return "'\\0'";
        if (c == int.class) return "0";
        if (c == long.class) return "0L";
        if (c == float.class) return "0.0f";
        if (c == double.class) return "0.0d";
        return "(" + typeNameForSource(c) + ") null";
    }

    private static String boxedName(Class<?> prim) {
        if (prim == boolean.class) return "Boolean";
        if (prim == byte.class) return "Byte";
        if (prim == short.class) return "Short";
        if (prim == char.class) return "Character";
        if (prim == int.class) return "Integer";
        if (prim == long.class) return "Long";
        if (prim == float.class) return "Float";
        if (prim == double.class) return "Double";
        return "Object";
    }

    private static final class StringJavaFileObject extends SimpleJavaFileObject {
        private final String code;

        StringJavaFileObject(String fqcn, String code) {
            super(URI.create("string:///" + fqcn.replace('.', '/') + Kind.SOURCE.extension), Kind.SOURCE);
            this.code = code;
        }

        @Override
        public CharSequence getCharContent(boolean ignoreEncodingErrors) {
            return code;
        }
    }

    private static final class ByteArrayJavaFileObject extends SimpleJavaFileObject {
        private final ByteArrayOutputStream baos = new ByteArrayOutputStream();

        ByteArrayJavaFileObject(String className, Kind kind) {
            super(URI.create("mem:///" + className.replace('.', '/') + kind.extension), kind);
        }

        @Override
        public OutputStream openOutputStream() {
            return baos;
        }

        byte[] toByteArray() {
            return baos.toByteArray();
        }
    }

    private static final class InMemoryFileManager extends ForwardingJavaFileManager<StandardJavaFileManager> {
        private final Map<String, ByteArrayJavaFileObject> outputs = new LinkedHashMap<>();

        InMemoryFileManager(StandardJavaFileManager fm) {
            super(fm);
        }

        @Override
        public JavaFileObject getJavaFileForOutput(Location location, String className, JavaFileObject.Kind kind, FileObject sibling) {
            ByteArrayJavaFileObject obj = new ByteArrayJavaFileObject(className, kind);
            outputs.put(className, obj);
            return obj;
        }

        Map<String, byte[]> getClassBytes() {
            Map<String, byte[]> out = new LinkedHashMap<>();
            for (Map.Entry<String, ByteArrayJavaFileObject> e : outputs.entrySet()) {
                out.put(e.getKey(), e.getValue().toByteArray());
            }
            return out;
        }
    }

    private static final class InMemoryClassLoader extends ClassLoader {
        private final Map<String, byte[]> classes;

        InMemoryClassLoader(ClassLoader parent, Map<String, byte[]> classes) {
            super(parent);
            this.classes = classes;
        }

        @Override
        protected Class<?> findClass(String name) throws ClassNotFoundException {
            byte[] bytes = classes.get(name);
            if (bytes == null) throw new ClassNotFoundException(name);
            return defineClass(name, bytes, 0, bytes.length);
        }
    }
}
