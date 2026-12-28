package dev.micronautlab.agent;

import java.lang.reflect.Constructor;
import java.lang.reflect.Type;
import java.util.*;
import java.util.concurrent.Callable;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.atomic.AtomicLong;

/**
 * Thread-safe registry for Micronaut DI classMocks (stub / spy / source) and methodOverrides.
 * Handles rule matching, JSON return coercion, configured exception throws, live updates, and hit counts.
 */
public final class MockRegistry {
    private static final MockRegistry INSTANCE = new MockRegistry();

    public static MockRegistry get() {
        return INSTANCE;
    }

    public static final class MethodRule {
        public final String name;
        public final String descriptor;
        public final String returnJson;
        public final boolean hasReturnValue;
        public final Object rawReturnValue;
        public final String throwClass;
        public final String throwMessage;

        public MethodRule(String name, String descriptor, String returnJson, boolean hasReturnValue, Object rawReturnValue, String throwClass, String throwMessage) {
            this.name = name == null ? "" : name.trim();
            this.descriptor = descriptor == null ? "" : descriptor.trim();
            this.returnJson = returnJson;
            this.hasReturnValue = hasReturnValue;
            this.rawReturnValue = rawReturnValue;
            this.throwClass = throwClass == null || throwClass.isBlank() ? null : throwClass.trim();
            this.throwMessage = throwMessage == null ? "" : throwMessage;
        }

        public boolean matches(String methodName, String methodDescriptor) {
            if (!"*".equals(this.name) && !this.name.equals(methodName)) return false;
            if (!this.descriptor.isEmpty() && methodDescriptor != null && !this.descriptor.equals(methodDescriptor)) {
                return false;
            }
            return true;
        }
    }

    public static final class ClassMockSpec {
        public final String id;
        public final boolean enabled;
        public final String className;
        public final String mode; // "stub" | "spy" | "source"
        public final List<MethodRule> methods;
        public final String javaSource;
        public final AtomicLong hits;

        public ClassMockSpec(String id, boolean enabled, String className, String mode, List<MethodRule> methods, String javaSource, AtomicLong hits) {
            this.id = id;
            this.enabled = enabled;
            this.className = className;
            this.mode = mode;
            this.methods = methods;
            this.javaSource = javaSource;
            this.hits = hits;
        }
    }

    public static final class MethodOverrideSpec {
        public final String id;
        public final boolean enabled;
        public final String target;
        public final String className;
        public final String methodName;
        public final String descriptor;
        public final Object rawValue;
        public final String returnJson;
        public final String throwClass;
        public final String throwMessage;
        public final AtomicLong hits;

        public MethodOverrideSpec(String id, boolean enabled, String target, String className, String methodName, String descriptor, Object rawValue, String returnJson, String throwClass, String throwMessage, AtomicLong hits) {
            this.id = id;
            this.enabled = enabled;
            this.target = target;
            this.className = className;
            this.methodName = methodName;
            this.descriptor = descriptor;
            this.rawValue = rawValue;
            this.returnJson = returnJson;
            this.throwClass = throwClass == null || throwClass.isBlank() ? null : throwClass.trim();
            this.throwMessage = throwMessage == null ? "" : throwMessage;
            this.hits = hits;
        }
    }

    private final List<ClassMockSpec> classMocks = new CopyOnWriteArrayList<>();
    private final List<MethodOverrideSpec> methodOverrides = new CopyOnWriteArrayList<>();
    private final Map<String, AtomicLong> hitCounters = new ConcurrentHashMap<>();
    private final Set<Object> createdMockInstances = Collections.newSetFromMap(new IdentityHashMap<>());

    public synchronized void markCreatedInstance(Object inst) {
        if (inst != null) createdMockInstances.add(inst);
    }

    public synchronized boolean isCreatedInstance(Object inst) {
        return inst != null && createdMockInstances.contains(inst);
    }

    @SuppressWarnings("unchecked")
    public void updateFromRaw(Object rawClassMocks, Object rawMethodOverrides) {
        if (rawClassMocks instanceof List<?> list) {
            List<ClassMockSpec> next = new ArrayList<>();
            int idx = 0;
            for (Object item : list) {
                idx++;
                if (!(item instanceof Map<?, ?> m)) continue;
                Map<String, Object> map = (Map<String, Object>) m;
                String className = str(map.get("className")).trim();
                if (className.isEmpty()) continue;
                String id = str(map.get("id"));
                if (id.isEmpty()) id = "cm-" + idx + "-" + className;
                boolean enabled = map.get("enabled") == null || Boolean.TRUE.equals(map.get("enabled"));
                String mode = str(map.get("mode")).trim().toLowerCase(Locale.ROOT);
                if (!mode.equals("stub") && !mode.equals("spy") && !mode.equals("source")) mode = "stub";
                String javaSource = map.get("javaSource") != null ? String.valueOf(map.get("javaSource")) : null;

                List<MethodRule> rules = new ArrayList<>();
                if (map.get("methods") instanceof List<?> mList) {
                    for (Object rm : mList) {
                        if (!(rm instanceof Map<?, ?> rMapObj)) continue;
                        Map<String, Object> rMap = (Map<String, Object>) rMapObj;
                        String mName = str(rMap.get("name"));
                        if (mName.isEmpty()) continue;
                        String desc = str(rMap.get("descriptor"));
                        String throwCls = str(rMap.get("throwClass"));
                        String throwMsg = str(rMap.get("throwMessage"));
                        boolean hasVal = rMap.containsKey("returnJson") || rMap.containsKey("value");
                        String rJson = rMap.get("returnJson") != null ? String.valueOf(rMap.get("returnJson")) : null;
                        Object rawVal = rMap.get("value");
                        rules.add(new MethodRule(mName, desc, rJson, hasVal, rawVal, throwCls, throwMsg));
                    }
                }
                AtomicLong counter = hitCounters.computeIfAbsent("cm:" + id, k -> new AtomicLong(0));
                next.add(new ClassMockSpec(id, enabled, className, mode, rules, javaSource, counter));
            }
            classMocks.clear();
            classMocks.addAll(next);
        }

        if (rawMethodOverrides instanceof List<?> list) {
            List<MethodOverrideSpec> next = new ArrayList<>();
            int idx = 0;
            for (Object item : list) {
                idx++;
                if (!(item instanceof Map<?, ?> m)) continue;
                Map<String, Object> map = (Map<String, Object>) m;
                String target = str(map.get("target")).trim();
                if (target.isEmpty() || !target.contains("#")) continue;
                String id = str(map.get("id"));
                if (id.isEmpty()) id = "mo-" + idx + "-" + target;
                boolean enabled = map.get("enabled") == null || Boolean.TRUE.equals(map.get("enabled"));
                int hash = target.indexOf('#');
                String cls = target.substring(0, hash).trim().replace('/', '.');
                String rest = target.substring(hash + 1).trim();
                String mName = rest;
                String desc = "";
                int paren = rest.indexOf('(');
                if (paren >= 0) {
                    mName = rest.substring(0, paren).trim();
                    desc = rest.substring(paren).trim();
                }
                String throwCls = str(map.get("throwClass"));
                String throwMsg = str(map.get("throwMessage"));
                String returnJson = map.get("returnJson") != null ? String.valueOf(map.get("returnJson")) : null;
                Object rawVal = map.get("value");
                AtomicLong counter = hitCounters.computeIfAbsent("mo:" + id, k -> new AtomicLong(0));
                next.add(new MethodOverrideSpec(id, enabled, target, cls, mName, desc, rawVal, returnJson, throwCls, throwMsg, counter));
            }
            methodOverrides.clear();
            methodOverrides.addAll(next);
        }
    }

    public List<ClassMockSpec> getClassMocks() {
        return Collections.unmodifiableList(classMocks);
    }

    public List<MethodOverrideSpec> getMethodOverrides() {
        return Collections.unmodifiableList(methodOverrides);
    }

    public List<ClassMockSpec> getEnabledByMode(String... modes) {
        Set<String> set = Set.of(modes);
        List<ClassMockSpec> out = new ArrayList<>();
        for (ClassMockSpec s : classMocks) {
            if (s.enabled && set.contains(s.mode)) out.add(s);
        }
        return out;
    }

    public ClassMockSpec findMatchingClassMock(Class<?> beanClass, String... allowedModes) {
        if (beanClass == null) return null;
        Set<String> modes = allowedModes.length == 0 ? null : Set.of(allowedModes);
        Set<String> hierarchy = collectHierarchyNames(beanClass);
        for (ClassMockSpec spec : classMocks) {
            if (!spec.enabled) continue;
            if (modes != null && !modes.contains(spec.mode)) continue;
            if (hierarchy.contains(spec.className)) return spec;
        }
        return null;
    }

    public boolean hasMethodOverridesFor(Class<?> beanClass) {
        if (beanClass == null || methodOverrides.isEmpty()) return false;
        Set<String> hierarchy = collectHierarchyNames(beanClass);
        for (MethodOverrideSpec ov : methodOverrides) {
            if (ov.enabled && hierarchy.contains(ov.className)) return true;
        }
        return false;
    }

    public static Set<String> collectHierarchyNames(Class<?> cls) {
        Set<String> names = new LinkedHashSet<>();
        Deque<Class<?>> q = new ArrayDeque<>();
        q.add(cls);
        while (!q.isEmpty()) {
            Class<?> cur = q.poll();
            if (cur == null || cur == Object.class) continue;
            if (names.add(cur.getName())) {
                if (cur.getSuperclass() != null) q.add(cur.getSuperclass());
                Collections.addAll(q, cur.getInterfaces());
            }
        }
        return names;
    }

    /**
     * Core invocation interceptor called by generated stub/spy subclasses and JDK interface proxies.
     */
    public Object invokeIntercepted(
        Object receiver,
        Class<?> targetType,
        String mode,
        String methodName,
        String descriptor,
        Type genericReturnType,
        Class<?> returnType,
        Object[] args,
        Callable<Object> delegateCall
    ) throws Throwable {
        // Handle Object methods safely unless explicitly mocked
        boolean isObjectMethod = ("toString".equals(methodName) && (args == null || args.length == 0))
            || ("hashCode".equals(methodName) && (args == null || args.length == 0))
            || ("equals".equals(methodName) && args != null && args.length == 1);

        Set<String> hierarchy = collectHierarchyNames(targetType);

        // 1. Check active methodOverrides first (most specific)
        for (MethodOverrideSpec ov : methodOverrides) {
            if (!ov.enabled) continue;
            if (!hierarchy.contains(ov.className)) continue;
            if (!"*".equals(ov.methodName) && !ov.methodName.equals(methodName)) continue;
            if (!ov.descriptor.isEmpty() && descriptor != null && !ov.descriptor.equals(descriptor)) continue;

            long hits = ov.hits.incrementAndGet();
            emitHit("method-override", ov.id, ov.target, methodName, hits,
                "METHOD-OVERRIDE " + ov.target + " (hit #" + hits + ")");
            if (ov.throwClass != null) {
                throw instantiateThrowable(ov.throwClass, ov.throwMessage, targetType.getClassLoader());
            }
            Object parsed = ov.returnJson != null ? JsonCodec.parse(ov.returnJson) : ov.rawValue;
            return JsonCodec.coerce(parsed, genericReturnType != null ? genericReturnType : returnType);
        }

        // 2. Check active classMocks matching targetType
        ClassMockSpec matchedSpec = null;
        for (ClassMockSpec spec : classMocks) {
            if (!spec.enabled) continue;
            if (hierarchy.contains(spec.className)) {
                matchedSpec = spec;
                break;
            }
        }

        if (matchedSpec != null) {
            for (MethodRule rule : matchedSpec.methods) {
                if (rule.matches(methodName, descriptor)) {
                    long hits = matchedSpec.hits.incrementAndGet();
                    emitHit("class-mock", matchedSpec.id, matchedSpec.className, methodName, hits,
                        "DI-MOCK [" + matchedSpec.mode + "] " + matchedSpec.className + "#" + methodName + " (hit #" + hits + ")");
                    if (rule.throwClass != null) {
                        throw instantiateThrowable(rule.throwClass, rule.throwMessage, targetType.getClassLoader());
                    }
                    Object parsed = rule.returnJson != null && !rule.returnJson.isBlank()
                        ? JsonCodec.parse(rule.returnJson)
                        : rule.rawReturnValue;
                    return JsonCodec.coerce(parsed, genericReturnType != null ? genericReturnType : returnType);
                }
            }
        }

        // 3. Unmatched method: delegate for spy/override, or return neutral default for stub
        if (delegateCall != null && !"stub".equals(mode)) {
            return delegateCall.call();
        }

        if (isObjectMethod) {
            if ("toString".equals(methodName)) return "MicronautLabStub<" + targetType.getName() + ">";
            if ("hashCode".equals(methodName)) return System.identityHashCode(receiver);
            if ("equals".equals(methodName)) return receiver == args[0];
        }

        if (matchedSpec != null) {
            long hits = matchedSpec.hits.incrementAndGet();
            emitHit("class-mock", matchedSpec.id, matchedSpec.className, methodName, hits,
                "DI-MOCK [stub-default] " + matchedSpec.className + "#" + methodName + " -> default (hit #" + hits + ")");
        }
        return JsonCodec.defaultValue(returnType);
    }

    public void recordSourceInjection(ClassMockSpec spec, Class<?> compiledClass) {
        long hits = spec.hits.incrementAndGet();
        emitHit("class-mock", spec.id, spec.className, "<init>", hits,
            "DI-MOCK [source] Injected compiled " + compiledClass.getName() + " for " + spec.className);
    }

    private void emitHit(String kind, String id, String target, String method, long hits, String traceMsg) {
        AgentControlClient client = AgentControlClient.get();
        if (client != null) {
            client.sendMockHit(kind, id, target, method, hits);
            client.sendTrace(traceMsg);
        }
    }

    public Map<String, Object> buildStats() {
        List<Map<String, Object>> cmStats = new ArrayList<>();
        for (ClassMockSpec s : classMocks) {
            Map<String, Object> m = new LinkedHashMap<>();
            m.put("id", s.id);
            m.put("className", s.className);
            m.put("mode", s.mode);
            m.put("enabled", s.enabled);
            m.put("methodCount", s.methods.size());
            m.put("hits", s.hits.get());
            cmStats.add(m);
        }
        List<Map<String, Object>> ovStats = new ArrayList<>();
        for (MethodOverrideSpec o : methodOverrides) {
            Map<String, Object> m = new LinkedHashMap<>();
            m.put("id", o.id);
            m.put("target", o.target);
            m.put("enabled", o.enabled);
            m.put("hits", o.hits.get());
            ovStats.add(m);
        }
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("classMocks", cmStats);
        out.put("methodOverrides", ovStats);
        return out;
    }

    public String activeSummary() {
        long cm = classMocks.stream().filter(s -> s.enabled).count();
        long ov = methodOverrides.stream().filter(o -> o.enabled).count();
        return cm + " classMocks, " + ov + " methodOverrides";
    }

    public static Throwable instantiateThrowable(String className, String message, ClassLoader cl) {
        try {
            ClassLoader loader = cl != null ? cl : Thread.currentThread().getContextClassLoader();
            Class<?> cls = Class.forName(className, true, loader);
            if (!Throwable.class.isAssignableFrom(cls)) {
                return new RuntimeException(className + ": " + message);
            }
            if (message != null && !message.isEmpty()) {
                try {
                    Constructor<?> c = cls.getDeclaredConstructor(String.class);
                    c.setAccessible(true);
                    return (Throwable) c.newInstance(message);
                } catch (NoSuchMethodException ignored) {}
                // Support single-long constructors (e.g. custom ID-based exceptions)
                try {
                    long num = Long.parseLong(message.trim());
                    Constructor<?> c = cls.getDeclaredConstructor(long.class);
                    c.setAccessible(true);
                    return (Throwable) c.newInstance(num);
                } catch (Exception ignored) {}
            }
            try {
                Constructor<?> c = cls.getDeclaredConstructor();
                c.setAccessible(true);
                return (Throwable) c.newInstance();
            } catch (NoSuchMethodException ignored) {}
            Constructor<?> c = cls.getDeclaredConstructor(String.class);
            c.setAccessible(true);
            return (Throwable) c.newInstance(message == null ? "" : message);
        } catch (Throwable e) {
            return new RuntimeException(className + (message != null && !message.isEmpty() ? ": " + message : ""));
        }
    }

    @SuppressWarnings("unchecked")
    public static <E extends Throwable> void sneakyThrow(Throwable t) throws E {
        throw (E) t;
    }

    private static String str(Object o) {
        return o == null ? "" : String.valueOf(o);
    }
}
