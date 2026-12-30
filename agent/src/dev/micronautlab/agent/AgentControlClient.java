package dev.micronautlab.agent;

import java.io.*;
import java.net.InetSocketAddress;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.util.*;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;

/**
 * Loopback-only (127.0.0.1) NDJSON control channel between the Java agent and the local relay.
 */
public final class AgentControlClient {
    private static volatile AgentControlClient INSTANCE;

    private final int port;
    private final String token;
    private Socket socket;
    private BufferedWriter writer;
    private final Object writeLock = new Object();
    private final CountDownLatch initLatch = new CountDownLatch(1);
    private volatile boolean connected = false;

    private AgentControlClient(int port, String token) {
        this.port = port;
        this.token = token;
    }

    public static AgentControlClient get() {
        return INSTANCE;
    }

    public static AgentControlClient connect(int port, String token) {
        AgentControlClient client = new AgentControlClient(port, token);
        INSTANCE = client;
        client.start();
        return client;
    }

    private void start() {
        try {
            socket = new Socket();
            socket.connect(new InetSocketAddress("127.0.0.1", port), 5000);
            socket.setTcpNoDelay(true);
            writer = new BufferedWriter(new OutputStreamWriter(socket.getOutputStream(), StandardCharsets.UTF_8));
            connected = true;

            Map<String, Object> hello = new LinkedHashMap<>();
            hello.put("t", "hello");
            hello.put("token", token == null ? "" : token);
            hello.put("pid", ProcessHandle.current().pid());
            hello.put("javaVersion", System.getProperty("java.version", ""));
            hello.put("javaVendor", System.getProperty("java.vendor", ""));
            hello.put("memory", MicronautIntrospector.collectMemoryStats());
            send(hello);

            Thread readerThread = new Thread(this::readLoop, "mlab-agent-control");
            readerThread.setDaemon(true);
            readerThread.start();

            initLatch.await(5, TimeUnit.SECONDS);
        } catch (Exception e) {
            System.err.println("[micronaut-lab-agent] Control channel unavailable on 127.0.0.1:" + port + ": " + e.getMessage());
            initLatch.countDown();
        }
    }

    @SuppressWarnings("unchecked")
    private void readLoop() {
        try (BufferedReader reader = new BufferedReader(new InputStreamReader(socket.getInputStream(), StandardCharsets.UTF_8))) {
            String line;
            while ((line = reader.readLine()) != null) {
                if (line.isBlank()) continue;
                Object parsed;
                try {
                    parsed = JsonCodec.parse(line);
                } catch (Exception e) {
                    continue;
                }
                if (!(parsed instanceof Map<?, ?> rawMap)) continue;
                Map<String, Object> msg = (Map<String, Object>) rawMap;
                String t = String.valueOf(msg.get("t"));
                if ("init".equals(t)) {
                    MockRegistry.get().updateFromRaw(msg.get("classMocks"), msg.get("methodOverrides"));
                    if (msg.get("network") instanceof Map<?, ?> netMap) {
                        OutboundNetworkHook.configure((Map<String, Object>) netMap);
                    }
                    initLatch.countDown();
                    sendTrace("Agent initialized (" + MockRegistry.get().activeSummary() + ")");
                } else if ("update_mocks".equals(t)) {
                    MockRegistry.get().updateFromRaw(msg.get("classMocks"), msg.get("methodOverrides"));
                    sendTrace("Live mock rules updated (" + MockRegistry.get().activeSummary() + ")");
                } else if ("update_network".equals(t)) {
                    if (msg.get("network") instanceof Map<?, ?> netMap) {
                        OutboundNetworkHook.configure((Map<String, Object>) netMap);
                        sendTrace("Live outbound network policy updated");
                    }
                }
            }
        } catch (IOException ignored) {
            // Relay closed connection during shutdown
        } finally {
            connected = false;
            initLatch.countDown();
        }
    }

    public void send(Map<String, Object> payload) {
        if (!connected || writer == null) return;
        String line = JsonCodec.stringify(payload);
        synchronized (writeLock) {
            try {
                writer.write(line);
                writer.newLine();
                writer.flush();
            } catch (IOException e) {
                connected = false;
            }
        }
    }

    public void sendTrace(String message) {
        Map<String, Object> m = new LinkedHashMap<>();
        m.put("t", "trace");
        m.put("at", System.currentTimeMillis());
        m.put("message", message);
        send(m);
    }

    public void sendMockHit(String kind, String id, String target, String method, long hits) {
        Map<String, Object> m = new LinkedHashMap<>();
        m.put("t", "mock_hit");
        m.put("kind", kind);
        m.put("id", id);
        m.put("target", target);
        m.put("method", method);
        m.put("hits", hits);
        send(m);
    }

    public void sendNetwork(Map<String, Object> entry) {
        Map<String, Object> m = new LinkedHashMap<>();
        m.put("t", "network");
        m.put("entry", entry);
        send(m);
    }

    public void sendError(String name, String message, String javaStack) {
        Map<String, Object> err = new LinkedHashMap<>();
        err.put("name", name);
        err.put("message", message);
        err.put("javaStack", javaStack);
        Map<String, Object> m = new LinkedHashMap<>();
        m.put("t", "error");
        m.put("error", err);
        send(m);
    }

    public void sendMicronautDetected() {
        Map<String, Object> m = new LinkedHashMap<>();
        m.put("t", "micronaut_detected");
        send(m);
    }

    public void sendReady(Map<String, Object> readyPayload) {
        readyPayload.put("t", "ready");
        send(readyPayload);
    }

    public void sendMemory(Map<String, Object> memoryStats) {
        Map<String, Object> m = new LinkedHashMap<>();
        m.put("t", "memory");
        m.put("memory", memoryStats);
        send(m);
    }
}
