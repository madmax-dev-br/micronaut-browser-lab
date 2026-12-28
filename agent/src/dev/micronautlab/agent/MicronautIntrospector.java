package dev.micronautlab.agent;

import io.micronaut.context.ApplicationContext;
import io.micronaut.context.BeanContext;
import io.micronaut.inject.BeanDefinition;

import java.lang.management.ManagementFactory;
import java.lang.reflect.Method;
import java.util.*;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.stream.Stream;

/**
 * Reflection-based Micronaut 4 runtime introspector.
 * Extracts appName, bound port, HTTP routes (with parameter metadata), beans, resolved properties, and JVM memory stats.
 */
public final class MicronautIntrospector {
    private static final AtomicBoolean READY_SENT = new AtomicBoolean(false);
    private static final String[] LIBRARY_PREFIXES = {
        "io.micronaut.", "io.netty.", "com.fasterxml.", "org.slf4j.", "ch.qos.",
        "reactor.", "org.reactivestreams.", "jakarta.", "javax.", "java.", "sun.",
        "jdk.", "org.yaml.", "org.apache.", "kotlin.", "dev.micronautlab.agent.",
    };

    private MicronautIntrospector() {}

    public static void onServerStarted(Object embeddedServer, ApplicationContext ctx) {
        if (!READY_SENT.compareAndSet(false, true)) return;
        emitReady(embeddedServer, ctx);
    }

    public static void onContextStarted(BeanContext ctx) {
        // If an EmbeddedServer bean exists, wait for ServerStartupEvent so we only emit ready
        // after Netty/HTTP server has actually bound its port.
        boolean hasServer = hasEmbeddedServerDefinition(ctx);
        long delayMs = hasServer ? 15000 : 1000;
        Thread t = new Thread(() -> {
            try {
                Thread.sleep(delayMs);
            } catch (InterruptedException ignored) {
                return;
            }
            if (READY_SENT.compareAndSet(false, true)) {
                Object server = findEmbeddedServer(ctx);
                emitReady(server, ctx instanceof ApplicationContext ac ? ac : null);
            }
        }, "mlab-startup-fallback");
        t.setDaemon(true);
        t.start();
    }

    private static boolean hasEmbeddedServerDefinition(BeanContext ctx) {
        try {
            Class<?> srvCls = Class.forName("io.micronaut.runtime.server.EmbeddedServer", false, ctx.getClassLoader());
            Method containsBean = ctx.getClass().getMethod("containsBean", Class.class);
            return Boolean.TRUE.equals(containsBean.invoke(ctx, srvCls));
        } catch (Throwable ignored) {
            return false;
        }
    }

    private static Object findEmbeddedServer(BeanContext ctx) {
        try {
            Class<?> srvCls = Class.forName("io.micronaut.runtime.server.EmbeddedServer", false, ctx.getClassLoader());
            Method findBean = ctx.getClass().getMethod("findBean", Class.class);
            Object opt = findBean.invoke(ctx, srvCls);
            if (opt instanceof Optional<?> o && o.isPresent()) return o.get();
        } catch (Throwable ignored) {}
        return null;
    }

    private static void emitReady(Object embeddedServer, ApplicationContext ctx) {
        try {
            Map<String, Object> payload = new LinkedHashMap<>();
            String appName = extractAppName(ctx);
            int port = extractPort(embeddedServer);
            List<Map<String, Object>> routes = extractRoutes(ctx);
            List<Map<String, Object>> beans = extractBeans(ctx);
            Map<String, Object> properties = extractProperties(ctx);

            payload.put("appName", appName);
            payload.put("port", port);
            payload.put("routes", routes);
            payload.put("beans", beans);
            payload.put("properties", properties);
            payload.put("memory", collectMemoryStats());
            payload.put("mockStats", MockRegistry.get().buildStats());
            payload.put("javaVersion", System.getProperty("java.version", ""));

            AgentControlClient client = AgentControlClient.get();
            if (client != null) {
                client.sendReady(payload);
            }
        } catch (Throwable t) {
            AgentControlClient client = AgentControlClient.get();
            if (client != null) {
                client.sendTrace("Introspection warning: " + t.getClass().getSimpleName() + ": " + t.getMessage());
            }
        }
    }

    private static String extractAppName(ApplicationContext ctx) {
        if (ctx != null) {
            try {
                Method getProp = ctx.getClass().getMethod("getProperty", String.class, Class.class);
                Object opt = getProp.invoke(ctx, "micronaut.application.name", String.class);
                if (opt instanceof Optional<?> o && o.isPresent()) {
                    String s = String.valueOf(o.get()).trim();
                    if (!s.isEmpty()) return s;
                }
            } catch (Throwable ignored) {}
        }
        return System.getProperty("micronaut.application.name", "micronaut-app");
    }

    private static int extractPort(Object embeddedServer) {
        if (embeddedServer != null) {
            try {
                Method getPort = embeddedServer.getClass().getMethod("getPort");
                Object v = getPort.invoke(embeddedServer);
                if (v instanceof Number n) return n.intValue();
            } catch (Throwable ignored) {}
        }
        String prop = System.getProperty("micronaut.server.port");
        if (prop != null) {
            try { return Integer.parseInt(prop.trim()); } catch (NumberFormatException ignored) {}
        }
        return 8080;
    }

    private static List<Map<String, Object>> extractRoutes(ApplicationContext ctx) {
        List<Map<String, Object>> out = new ArrayList<>();
        if (ctx == null) return out;
        try {
            Class<?> routerCls = Class.forName("io.micronaut.web.router.Router", false, ctx.getClassLoader());
            Method findBean = ctx.getClass().getMethod("findBean", Class.class);
            Object opt = findBean.invoke(ctx, routerCls);
            if (!(opt instanceof Optional<?> o) || o.isEmpty()) return out;
            Object router = o.get();

            Method uriRoutesMethod = router.getClass().getMethod("uriRoutes");
            Object streamObj = uriRoutesMethod.invoke(router);
            if (!(streamObj instanceof Stream<?> stream)) return out;

            Set<String> seen = new HashSet<>();
            stream.forEach(route -> {
                try {
                    String httpMethod = invokeString(route, "getHttpMethodName", "GET");
                    Object template = invokeNoArg(route, "getUriMatchTemplate");
                    String uri = template != null ? invokeString(template, "toPathString", template.toString()) : "/";
                    String key = httpMethod + " " + uri;
                    if (!seen.add(key)) return;

                    Object declType = invokeNoArg(route, "getDeclaringType");
                    String controller = declType instanceof Class<?> c ? c.getName() : String.valueOf(declType);
                    Object targetMethod = invokeNoArg(route, "getTargetMethod");
                    String methodName = "";
                    if (targetMethod != null) {
                        methodName = invokeString(targetMethod, "getName", "");
                        if (methodName.isEmpty()) methodName = invokeString(targetMethod, "getMethodName", "");
                    }
                    if (methodName.isEmpty()) methodName = invokeString(route, "getMethodName", "");

                    String produces = firstMediaType(invokeNoArg(route, "getProduces"), "application/json");
                    String consumes = firstMediaType(invokeNoArg(route, "getConsumes"), null);
                    List<Map<String, Object>> params = extractRouteParams(targetMethod);

                    Map<String, Object> r = new LinkedHashMap<>();
                    r.put("httpMethod", httpMethod);
                    r.put("uri", uri);
                    r.put("controller", controller);
                    r.put("methodName", methodName);
                    r.put("produces", produces);
                    r.put("consumes", consumes);
                    r.put("params", params);
                    out.add(r);
                } catch (Throwable ignored) {}
            });
            out.sort(Comparator.comparing((Map<String, Object> r) -> String.valueOf(r.get("uri")))
                .thenComparing(r -> String.valueOf(r.get("httpMethod"))));
        } catch (Throwable ignored) {}
        return out;
    }

    private static List<Map<String, Object>> extractRouteParams(Object targetMethod) {
        List<Map<String, Object>> params = new ArrayList<>();
        if (targetMethod == null) return params;
        try {
            Object argsObj = invokeNoArg(targetMethod, "getArguments");
            if (!(argsObj instanceof Object[] args)) return params;
            for (Object arg : args) {
                String name = invokeString(arg, "getName", "arg");
                Object typeObj = invokeNoArg(arg, "getType");
                String typeDesc = typeObj instanceof Class<?> c ? jvmDescriptor(c) : "Ljava/lang/Object;";
                Object meta = invokeNoArg(arg, "getAnnotationMetadata");
                String source = "query";
                String defaultValue = null;
                if (meta != null) {
                    if (hasAnnotation(meta, "io.micronaut.http.annotation.Body")) source = "body";
                    else if (hasAnnotation(meta, "io.micronaut.http.annotation.PathVariable")) source = "path";
                    else if (hasAnnotation(meta, "io.micronaut.http.annotation.Header")) source = "header";
                    else if (hasAnnotation(meta, "io.micronaut.http.annotation.QueryValue")) source = "query";
                    else if (typeDesc.contains("HttpRequest")) source = "request";
                    defaultValue = annotationStringVal(meta, "io.micronaut.http.annotation.QueryValue", "defaultValue");
                    if (defaultValue == null) {
                        defaultValue = annotationStringVal(meta, "io.micronaut.http.annotation.Header", "defaultValue");
                    }
                }
                Map<String, Object> p = new LinkedHashMap<>();
                p.put("name", name);
                p.put("source", source);
                p.put("type", typeDesc);
                p.put("defaultValue", defaultValue);
                params.add(p);
            }
        } catch (Throwable ignored) {}
        return params;
    }

    private static List<Map<String, Object>> extractBeans(ApplicationContext ctx) {
        List<Map<String, Object>> out = new ArrayList<>();
        if (ctx == null) return out;
        try {
            Collection<BeanDefinition<?>> defs = ctx.getAllBeanDefinitions();
            Set<String> seen = new HashSet<>();
            Set<String> mockedNames = new HashSet<>();
            for (MockRegistry.ClassMockSpec s : MockRegistry.get().getClassMocks()) {
                if (s.enabled) mockedNames.add(s.className);
            }
            for (BeanDefinition<?> def : defs) {
                Class<?> beanType = def.getBeanType();
                if (beanType == null) continue;
                String name = beanType.getName();
                if (!mockedNames.contains(name) && isLibraryClass(name)) continue;
                if (!seen.add(name)) continue;

                List<String> annotations = new ArrayList<>();
                try {
                    Object meta = invokeNoArg(def, "getAnnotationMetadata");
                    if (meta != null) {
                        Object annNames = invokeNoArg(meta, "getAnnotationNames");
                        if (annNames instanceof Collection<?> c) {
                            for (Object an : c) {
                                String s = String.valueOf(an);
                                int dot = s.lastIndexOf('.');
                                String simple = dot >= 0 ? s.substring(dot + 1) : s;
                                if (!simple.startsWith("Default") && !annotations.contains("@" + simple)) {
                                    annotations.add("@" + simple);
                                }
                            }
                        }
                    }
                } catch (Throwable ignored) {}

                Map<String, Object> b = new LinkedHashMap<>();
                b.put("className", name);
                b.put("annotations", annotations);
                b.put("instantiated", true);
                out.add(b);
            }
            out.sort(Comparator.comparing(m -> String.valueOf(m.get("className"))));
        } catch (Throwable ignored) {}
        return out;
    }

    private static Map<String, Object> extractProperties(ApplicationContext ctx) {
        Map<String, Object> out = new LinkedHashMap<>();
        if (ctx == null) return out;
        try {
            Object env = invokeNoArg(ctx, "getEnvironment");
            if (env == null) return out;
            Object sources = invokeNoArg(env, "getPropertySources");
            if (!(sources instanceof Collection<?> list)) return out;
            for (Object ps : list) {
                String psName = invokeString(ps, "getName", "");
                // Skip raw OS environment dump to avoid leaking unrelated host env vars
                if ("env".equalsIgnoreCase(psName) || "system".equalsIgnoreCase(psName)) continue;
                Object iterObj = invokeNoArg(ps, "iterator");
                if (iterObj instanceof Iterator<?> it) {
                    while (it.hasNext()) {
                        String key = String.valueOf(it.next());
                        try {
                            Method getM = ps.getClass().getMethod("get", String.class);
                            Object val = getM.invoke(ps, key);
                            if (val != null) out.put(key, String.valueOf(val));
                        } catch (Throwable ignored) {}
                    }
                }
            }
        } catch (Throwable ignored) {}
        return out;
    }

    public static Map<String, Object> collectMemoryStats() {
        Runtime rt = Runtime.getRuntime();
        long used = rt.totalMemory() - rt.freeMemory();
        long max = rt.maxMemory();
        int loadedClasses = ManagementFactory.getClassLoadingMXBean().getLoadedClassCount();
        Map<String, Object> m = new LinkedHashMap<>();
        m.put("usedHeapBytes", used);
        m.put("maxHeapBytes", max);
        m.put("loadedClasses", loadedClasses);
        return m;
    }

    private static boolean isLibraryClass(String name) {
        for (String prefix : LIBRARY_PREFIXES) {
            if (name.startsWith(prefix)) return true;
        }
        return false;
    }

    private static Object invokeNoArg(Object target, String name) {
        try {
            Method m = target.getClass().getMethod(name);
            return m.invoke(target);
        } catch (Throwable ignored) {
            return null;
        }
    }

    private static String invokeString(Object target, String name, String fallback) {
        Object v = invokeNoArg(target, name);
        return v == null ? fallback : String.valueOf(v);
    }

    private static String firstMediaType(Object listObj, String fallback) {
        if (listObj instanceof Collection<?> c && !c.isEmpty()) {
            Object first = c.iterator().next();
            return first != null ? String.valueOf(first) : fallback;
        }
        return fallback;
    }

    private static boolean hasAnnotation(Object meta, String annName) {
        try {
            Method m = meta.getClass().getMethod("hasAnnotation", String.class);
            return Boolean.TRUE.equals(m.invoke(meta, annName));
        } catch (Throwable ignored) {
            return false;
        }
    }

    private static String annotationStringVal(Object meta, String annName, String member) {
        try {
            Method m = meta.getClass().getMethod("stringValue", String.class, String.class);
            Object opt = m.invoke(meta, annName, member);
            if (opt instanceof Optional<?> o && o.isPresent()) {
                return String.valueOf(o.get());
            }
        } catch (Throwable ignored) {}
        return null;
    }

    private static String jvmDescriptor(Class<?> c) {
        if (c == void.class) return "V";
        if (c == boolean.class) return "Z";
        if (c == byte.class) return "B";
        if (c == short.class) return "S";
        if (c == char.class) return "C";
        if (c == int.class) return "I";
        if (c == long.class) return "J";
        if (c == float.class) return "F";
        if (c == double.class) return "D";
        if (c.isArray()) return "[" + jvmDescriptor(c.getComponentType());
        return "L" + c.getName().replace('.', '/') + ";";
    }
}
