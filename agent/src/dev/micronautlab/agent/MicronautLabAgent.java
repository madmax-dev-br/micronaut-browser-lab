package dev.micronautlab.agent;

import java.lang.instrument.Instrumentation;
import java.util.HashMap;
import java.util.Map;

/**
 * Micronaut Browser Lab Java 17+ Agent entrypoint (compatible with OpenJDK 17, 21, 25).
 * Connected via -javaagent:relay/assets/micronaut-lab-agent.jar=port=<agentPort>;token=<token>.
 */
public final class MicronautLabAgent {
    private static volatile Instrumentation instrumentation;

    private MicronautLabAgent() {}

    public static void premain(String agentArgs, Instrumentation inst) {
        instrumentation = inst;
        bootstrap(agentArgs);
    }

    public static void agentmain(String agentArgs, Instrumentation inst) {
        instrumentation = inst;
        bootstrap(agentArgs);
    }

    public static Instrumentation getInstrumentation() {
        return instrumentation;
    }

    private static void bootstrap(String agentArgs) {
        Map<String, String> params = parseArgs(agentArgs);
        int port = -1;
        String portStr = params.get("port");
        if (portStr != null && !portStr.isEmpty()) {
            try { port = Integer.parseInt(portStr); } catch (NumberFormatException ignored) {}
        }
        String token = params.getOrDefault("token", "");

        if (port > 0) {
            AgentControlClient client = AgentControlClient.connect(port, token);
            startMemoryHeartbeat(client);
        }
    }

    private static void startMemoryHeartbeat(AgentControlClient client) {
        Thread t = new Thread(() -> {
            while (true) {
                try {
                    Thread.sleep(5000);
                    client.sendMemory(MicronautIntrospector.collectMemoryStats());
                } catch (InterruptedException e) {
                    break;
                } catch (Throwable ignored) {}
            }
        }, "mlab-memory-heartbeat");
        t.setDaemon(true);
        t.start();
    }

    private static Map<String, String> parseArgs(String agentArgs) {
        Map<String, String> out = new HashMap<>();
        if (agentArgs == null || agentArgs.isBlank()) return out;
        for (String pair : agentArgs.split("[;,]")) {
            int eq = pair.indexOf('=');
            if (eq > 0) {
                out.put(pair.substring(0, eq).trim(), pair.substring(eq + 1).trim());
            }
        }
        return out;
    }
}
