package dev.micronautlab.agent;

import io.micronaut.context.ApplicationContext;
import io.micronaut.context.ApplicationContextBuilder;
import io.micronaut.context.ApplicationContextConfigurer;
import io.micronaut.context.RuntimeBeanDefinition;
import io.micronaut.context.event.ApplicationEventListener;
import io.micronaut.context.event.BeanCreatedEvent;
import io.micronaut.context.event.BeanCreatedEventListener;
import io.micronaut.context.event.StartupEvent;
import io.micronaut.core.type.Argument;
import io.micronaut.inject.BeanDefinition;
import io.micronaut.inject.BeanDefinitionReference;
import io.micronaut.runtime.server.event.ServerStartupEvent;

import java.io.PrintWriter;
import java.io.StringWriter;
import java.lang.reflect.Method;
import java.util.*;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Automatically discovered by Micronaut 4 via META-INF/services/io.micronaut.context.ApplicationContextConfigurer.
 * Hooks into Micronaut DI before beans are instantiated to apply:
 *   - 'stub' & 'source' DI class mocks via RuntimeBeanDefinition.builder(...).replaces(...)
 *   - 'spy' DI class mocks & methodOverrides via BeanCreatedEventListener
 *   - Runtime introspection via ApplicationEventListener<ServerStartupEvent> and StartupEvent
 */
public final class MicronautLabConfigurer implements ApplicationContextConfigurer {
    private final AtomicBoolean listenersRegistered = new AtomicBoolean(false);
    private final AtomicBoolean replacementsRegistered = new AtomicBoolean(false);
    private volatile ApplicationContext activeContext;

    @Override
    public int getOrder() {
        return Integer.MIN_VALUE + 100;
    }

    @Override
    @SuppressWarnings({"unchecked", "rawtypes"})
    public void configure(ApplicationContextBuilder builder) {
        if (!listenersRegistered.compareAndSet(false, true)) return;
        AgentControlClient client = AgentControlClient.get();
        if (client != null) {
            client.sendMicronautDetected();
        }

        // 1. BeanCreatedEventListener<Object> for 'spy' mode and methodOverrides
        RuntimeBeanDefinition<BeanCreatedEventListener> createdListenerDef =
            RuntimeBeanDefinition.builder(BeanCreatedEventListener.class, () -> new LabBeanCreatedListener())
                .typeArguments(BeanCreatedEventListener.class, Argument.of(Object.class))
                .singleton(true)
                .build();

        // 2. Single ApplicationEventListener<Object> for ServerStartupEvent & StartupEvent introspection
        RuntimeBeanDefinition<ApplicationEventListener> lifecycleListenerDef =
            RuntimeBeanDefinition.builder(ApplicationEventListener.class, () -> (ApplicationEventListener<Object>) event -> {
                if (event == null) return;
                String eventCls = event.getClass().getName();
                if (event instanceof ServerStartupEvent sse || "io.micronaut.runtime.server.event.ServerStartupEvent".equals(eventCls)) {
                    Object server = invokeNoArg(event, "getSource");
                    ApplicationContext ctx = resolveContextFromServer(server);
                    MicronautIntrospector.onServerStarted(server, ctx != null ? ctx : activeContext);
                } else if (event instanceof StartupEvent se || "io.micronaut.context.event.StartupEvent".equals(eventCls)) {
                    Object src = invokeNoArg(event, "getSource");
                    if (src instanceof ApplicationContext ac) {
                        activeContext = ac;
                    }
                    if (src instanceof io.micronaut.context.BeanContext bc) {
                        MicronautIntrospector.onContextStarted(bc);
                    }
                }
            })
                .typeArguments(ApplicationEventListener.class, Argument.of(Object.class))
                .singleton(true)
                .build();

        builder.beanDefinitions(createdListenerDef, lifecycleListenerDef);

        // Register 'stub' and 'source' DI replacements right on the builder so they are present
        // regardless of whether configure(ApplicationContext) is invoked before start().
        ClassLoader cl = resolveBuilderClassLoader(builder);
        registerStubAndSourceReplacements(builder, null, cl);
    }

    private static ClassLoader resolveBuilderClassLoader(ApplicationContextBuilder builder) {
        try {
            Method m = builder.getClass().getMethod("getClassLoader");
            Object res = m.invoke(builder);
            if (res instanceof ClassLoader c) return c;
        } catch (Throwable ignored) {}
        ClassLoader tccl = Thread.currentThread().getContextClassLoader();
        return tccl != null ? tccl : ClassLoader.getSystemClassLoader();
    }

    @Override
    public void configure(ApplicationContext context) {
        this.activeContext = context;
        AgentControlClient client = AgentControlClient.get();
        if (client != null) {
            client.sendMicronautDetected();
        }
        if (replacementsRegistered.compareAndSet(false, true)) {
            registerStubAndSourceReplacements(null, context, context.getClassLoader());
        } else {
            // Also check if any interface stub/source needs to replace concrete implementation beans discovered in context
            replaceInterfaceImplementations(context);
        }
    }

    @SuppressWarnings({"unchecked", "rawtypes"})
    private void registerStubAndSourceReplacements(ApplicationContextBuilder builder, ApplicationContext context, ClassLoader cl) {
        List<MockRegistry.ClassMockSpec> specs = MockRegistry.get().getEnabledByMode("stub", "source");
        if (specs.isEmpty()) return;

        replacementsRegistered.set(true);
        for (MockRegistry.ClassMockSpec spec : specs) {
            try {
                Class<?> targetClass = Class.forName(spec.className, false, cl);
                RuntimeBeanDefinition def = RuntimeBeanDefinition.builder((Class) targetClass, () -> instantiateReplacement(targetClass, spec))
                    .replaces((Class) targetClass)
                    .singleton(true)
                    .build();

                if (builder != null) {
                    builder.beanDefinitions(def);
                } else if (context != null) {
                    context.registerBeanDefinition(def);
                }

                AgentControlClient client = AgentControlClient.get();
                if (client != null) {
                    client.sendTrace("Registered DI replacement [" + spec.mode + "] for " + spec.className);
                }
            } catch (Throwable t) {
                reportAgentError("MockRegistrationError", "Failed to register " + spec.mode + " mock for " + spec.className + ": " + t.getMessage(), t);
                throw new RuntimeException("Failed to register " + spec.mode + " mock for " + spec.className + ": " + t.getMessage(), t);
            }
        }
    }

    @SuppressWarnings({"unchecked", "rawtypes"})
    private void replaceInterfaceImplementations(ApplicationContext context) {
        List<MockRegistry.ClassMockSpec> specs = MockRegistry.get().getEnabledByMode("stub", "source");
        if (specs.isEmpty()) return;

        ClassLoader cl = context.getClassLoader();
        Collection<BeanDefinitionReference<?>> refs;
        try {
            refs = context.getBeanDefinitionReferences();
        } catch (Throwable ignored) {
            return;
        }

        for (MockRegistry.ClassMockSpec spec : specs) {
            try {
                Class<?> targetClass = Class.forName(spec.className, false, cl);
                if (!targetClass.isInterface()) continue;
                for (BeanDefinitionReference<?> ref : refs) {
                    Class<?> implType = ref.getBeanType();
                    if (implType != null && implType != targetClass && targetClass.isAssignableFrom(implType)) {
                        RuntimeBeanDefinition def = RuntimeBeanDefinition.builder((Class) targetClass, () -> instantiateReplacement(targetClass, spec))
                            .replaces((Class) implType)
                            .singleton(true)
                            .build();
                        context.registerBeanDefinition(def);
                    }
                }
            } catch (Throwable ignored) {}
        }
    }

    private Object instantiateReplacement(Class<?> targetClass, MockRegistry.ClassMockSpec spec) {
        try {
            if ("source".equals(spec.mode)) {
                return DynamicMockFactory.createFromSource(targetClass, spec, activeContext);
            }
            return DynamicMockFactory.createStub(targetClass);
        } catch (Throwable t) {
            reportAgentError("MockInstantiationError", "Failed to instantiate " + spec.mode + " mock for " + spec.className + ": " + t.getMessage(), t);
            throw new RuntimeException("Failed to instantiate " + spec.mode + " mock for " + spec.className + ": " + t.getMessage(), t);
        }
    }

    private static Object invokeNoArg(Object target, String name) {
        if (target == null) return null;
        try {
            Method m = target.getClass().getMethod(name);
            return m.invoke(target);
        } catch (Throwable ignored) {
            return null;
        }
    }

    private static ApplicationContext resolveContextFromServer(Object embeddedServer) {
        if (embeddedServer == null) return null;
        try {
            Method m = embeddedServer.getClass().getMethod("getApplicationContext");
            Object ctx = m.invoke(embeddedServer);
            if (ctx instanceof ApplicationContext ac) return ac;
        } catch (Throwable ignored) {}
        return null;
    }

    private static void reportAgentError(String name, String message, Throwable t) {
        AgentControlClient client = AgentControlClient.get();
        if (client != null) {
            StringWriter sw = new StringWriter();
            t.printStackTrace(new PrintWriter(sw));
            client.sendError(name, message, sw.toString());
        }
    }

    /**
     * Intercepts Micronaut bean creation for 'spy' class mocks and methodOverrides,
     * as well as fallback replacement if an interface implementation wasn't replaced at registration time.
     */
    private final class LabBeanCreatedListener implements BeanCreatedEventListener<Object> {
        @Override
        public Object onCreated(BeanCreatedEvent<Object> event) {
            Object bean = event.getBean();
            if (bean == null || MockRegistry.get().isCreatedInstance(bean)) {
                return bean;
            }
            if (event.getSource() instanceof ApplicationContext ac && activeContext == null) {
                activeContext = ac;
            }

            BeanDefinition<Object> def = event.getBeanDefinition();
            Class<?> beanType = def != null && def.getBeanType() != null ? def.getBeanType() : bean.getClass();

            // 1. Check if a 'spy' class mock matches this bean
            MockRegistry.ClassMockSpec spySpec = MockRegistry.get().findMatchingClassMock(beanType, "spy");
            if (spySpec != null) {
                try {
                    Class<?> wrapTarget = resolveWrapTarget(beanType, spySpec.className);
                    Object spy = DynamicMockFactory.createSpy(wrapTarget, bean);
                    AgentControlClient client = AgentControlClient.get();
                    if (client != null) {
                        client.sendTrace("Wrapped bean " + beanType.getName() + " with DI spy for " + spySpec.className);
                    }
                    return spy;
                } catch (Throwable t) {
                    reportAgentError("SpyWrapError", "Failed to wrap spy for " + spySpec.className + ": " + t.getMessage(), t);
                    return bean;
                }
            }

            // 2. Fallback: if an interface bean impl slipped past replaces() for 'stub' or 'source', replace here
            MockRegistry.ClassMockSpec repSpec = MockRegistry.get().findMatchingClassMock(beanType, "stub", "source");
            if (repSpec != null) {
                try {
                    Class<?> wrapTarget = resolveWrapTarget(beanType, repSpec.className);
                    return instantiateReplacement(wrapTarget, repSpec);
                } catch (Throwable t) {
                    reportAgentError("MockFallbackError", "Failed to apply " + repSpec.mode + " mock for " + repSpec.className + ": " + t.getMessage(), t);
                    return bean;
                }
            }

            // 3. Check if methodOverrides target this bean class (or its superclasses/interfaces)
            if (MockRegistry.get().hasMethodOverridesFor(beanType)) {
                try {
                    Object spy = DynamicMockFactory.createSpy(beanType, bean);
                    AgentControlClient client = AgentControlClient.get();
                    if (client != null) {
                        client.sendTrace("Wrapped bean " + beanType.getName() + " for method overrides");
                    }
                    return spy;
                } catch (Throwable t) {
                    AgentControlClient client = AgentControlClient.get();
                    if (client != null) {
                        client.sendTrace("Could not wrap " + beanType.getName() + " for method overrides: " + t.getMessage());
                    }
                }
            }

            return bean;
        }

        private Class<?> resolveWrapTarget(Class<?> beanType, String targetClassName) {
            if (beanType.getName().equals(targetClassName)) return beanType;
            try {
                Class<?> target = Class.forName(targetClassName, false, beanType.getClassLoader());
                if (target.isInterface() && target.isAssignableFrom(beanType)) {
                    // Prefer wrapping the concrete beanType if non-final so concrete callers also work,
                    // otherwise wrap the interface!
                    return !java.lang.reflect.Modifier.isFinal(beanType.getModifiers()) ? beanType : target;
                }
            } catch (Throwable ignored) {}
            return beanType;
        }
    }
}
