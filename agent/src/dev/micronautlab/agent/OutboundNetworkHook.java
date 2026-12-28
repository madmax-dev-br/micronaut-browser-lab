package dev.micronautlab.agent;

import java.io.*;
import java.net.*;
import java.nio.charset.StandardCharsets;
import java.util.*;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Optional outbound HTTP network policy hook (offline, allowedHosts, blocked, mocks, redirects).
 * Uses a loopback-only in-agent HTTP proxy + ProxySelector when non-default outbound policies are configured.
 */
public final class OutboundNetworkHook {
    private static volatile boolean installed = false;
    private static volatile boolean policyActive = false;
    private static volatile String connectivity = "online";
    private static volatile boolean allowAllHosts = true;
    private static final List<String> allowedHosts = new CopyOnWriteArrayList<>();
    private static final List<Map<String, Object>> blockedRules = new CopyOnWriteArrayList<>();
    private static final List<Map<String, Object>> mockRules = new CopyOnWriteArrayList<>();
    private static final List<Map<String, Object>> redirectRules = new CopyOnWriteArrayList<>();
    private static volatile int proxyPort = -1;
    private static ProxySelector originalSelector;

    private OutboundNetworkHook() {}

    @SuppressWarnings("unchecked")
    public static synchronized void configure(Map<String, Object> net) {
        if (net == null) return;
        connectivity = net.get("connectivity") != null ? String.valueOf(net.get("connectivity")) : "online";
        allowAllHosts = net.get("allowAllHosts") == null || Boolean.TRUE.equals(net.get("allowAllHosts"));

        allowedHosts.clear();
        Object rawHosts = net.get("allowedHosts");
        if (rawHosts instanceof String s) {
            for (String part : s.split(",")) {
                String trimmed = part.trim().toLowerCase(Locale.ROOT);
                if (!trimmed.isEmpty()) allowedHosts.add(trimmed);
            }
        } else if (rawHosts instanceof List<?> list) {
            for (Object item : list) {
                String trimmed = String.valueOf(item).trim().toLowerCase(Locale.ROOT);
                if (!trimmed.isEmpty()) allowedHosts.add(trimmed);
            }
        }

        blockedRules.clear();
        if (net.get("blocked") instanceof List<?> list) {
            for (Object item : list) {
                if (item instanceof Map<?, ?> m) blockedRules.add((Map<String, Object>) m);
            }
        }

        mockRules.clear();
        if (net.get("mocks") instanceof List<?> list) {
            for (Object item : list) {
                if (item instanceof Map<?, ?> m) mockRules.add((Map<String, Object>) m);
            }
        }

        redirectRules.clear();
        if (net.get("redirects") instanceof List<?> list) {
            for (Object item : list) {
                if (item instanceof Map<?, ?> m) redirectRules.add((Map<String, Object>) m);
            }
        }

        boolean hasRules = !"online".equalsIgnoreCase(connectivity)
            || !allowAllHosts
            || !blockedRules.isEmpty()
            || !mockRules.isEmpty()
            || !redirectRules.isEmpty();

        policyActive = hasRules;
        if (hasRules && !installed) {
            installProxy();
        }
    }

    private static void installProxy() {
        try {
            ServerSocket ss = new ServerSocket(0, 32, InetAddress.getByName("127.0.0.1"));
            proxyPort = ss.getLocalPort();
            ExecutorService pool = Executors.newCachedThreadPool(r -> {
                Thread t = new Thread(r, "mlab-outbound-proxy");
                t.setDaemon(true);
                return t;
            });
            Thread acceptThread = new Thread(() -> {
                while (!ss.isClosed()) {
                    try {
                        Socket client = ss.accept();
                        pool.submit(() -> handleProxyConnection(client));
                    } catch (IOException ignored) {
                        break;
                    }
                }
            }, "mlab-outbound-proxy-accept");
            acceptThread.setDaemon(true);
            acceptThread.start();

            originalSelector = ProxySelector.getDefault();
            ProxySelector.setDefault(new ProxySelector() {
                @Override
                public List<Proxy> select(URI uri) {
                    if (!policyActive || uri == null) {
                        return originalSelector != null ? originalSelector.select(uri) : List.of(Proxy.NO_PROXY);
                    }
                    String scheme = uri.getScheme() == null ? "" : uri.getScheme().toLowerCase(Locale.ROOT);
                    String host = uri.getHost() == null ? "" : uri.getHost().toLowerCase(Locale.ROOT);
                    // Never intercept loopback traffic (control channel, local Micronaut server, JDWP)
                    if ("127.0.0.1".equals(host) || "localhost".equals(host) || "::1".equals(host) || "[::1]".equals(host)) {
                        return List.of(Proxy.NO_PROXY);
                    }
                    if ("http".equals(scheme) || "https".equals(scheme)) {
                        return List.of(new Proxy(Proxy.Type.HTTP, new InetSocketAddress("127.0.0.1", proxyPort)));
                    }
                    return List.of(Proxy.NO_PROXY);
                }

                @Override
                public void connectFailed(URI uri, SocketAddress sa, IOException ioe) {
                    if (originalSelector != null) originalSelector.connectFailed(uri, sa, ioe);
                }
            });
            installed = true;
        } catch (Exception e) {
            System.err.println("[micronaut-lab-agent] Could not start outbound policy proxy: " + e.getMessage());
        }
    }

    private static void handleProxyConnection(Socket client) {
        long t0 = System.currentTimeMillis();
        try (client) {
            client.setSoTimeout(30000);
            InputStream in = new BufferedInputStream(client.getInputStream());
            OutputStream out = client.getOutputStream();

            String reqLine = readLine(in);
            if (reqLine == null || reqLine.isBlank()) return;
            String[] parts = reqLine.split(" ");
            if (parts.length < 3) return;
            String method = parts[0].toUpperCase(Locale.ROOT);
            String target = parts[1];

            Map<String, String> headers = new LinkedHashMap<>();
            int contentLength = 0;
            String line;
            while ((line = readLine(in)) != null && !line.isEmpty()) {
                int colon = line.indexOf(':');
                if (colon > 0) {
                    String k = line.substring(0, colon).trim();
                    String v = line.substring(colon + 1).trim();
                    headers.put(k, v);
                    if (k.equalsIgnoreCase("content-length")) {
                        try { contentLength = Integer.parseInt(v); } catch (NumberFormatException ignored) {}
                    }
                }
            }
            byte[] reqBody = contentLength > 0 ? in.readNBytes(Math.min(contentLength, 4 * 1024 * 1024)) : new byte[0];

            // Handle HTTPS CONNECT tunneling policy checks
            if ("CONNECT".equals(method)) {
                String host = target.contains(":") ? target.substring(0, target.indexOf(':')) : target;
                int port = target.contains(":") ? Integer.parseInt(target.substring(target.indexOf(':') + 1)) : 443;
                String urlStr = "https://" + host + (port == 443 ? "" : ":" + port);
                if ("offline".equalsIgnoreCase(connectivity) || !isHostAllowed(host) || isBlocked("CONNECT", urlStr, host)) {
                    writeSimpleResponse(out, 403, "Forbidden", "text/plain", "Blocked by Micronaut Lab network policy");
                    emitOutboundEvent("CONNECT", urlStr, host, 403, "blocked", "blocked by policy", System.currentTimeMillis() - t0);
                    return;
                }
                try (Socket upstream = new Socket(host, port)) {
                    out.write("HTTP/1.1 200 Connection Established\r\n\r\n".getBytes(StandardCharsets.US_ASCII));
                    out.flush();
                    emitOutboundEvent("CONNECT", urlStr, host, 200, "ok", "tunnel", System.currentTimeMillis() - t0);
                    Thread t1 = new Thread(() -> pipeQuietly(in, upstream));
                    t1.setDaemon(true);
                    t1.start();
                    pipeQuietly(upstream.getInputStream(), out);
                }
                return;
            }

            URI uri = URI.create(target);
            String host = uri.getHost() == null ? "" : uri.getHost();

            // 1. Offline check
            if ("offline".equalsIgnoreCase(connectivity)) {
                writeSimpleResponse(out, 503, "Service Unavailable", "text/plain", "Offline mode enabled");
                emitOutboundEvent(method, target, host, 503, "blocked", "offline", System.currentTimeMillis() - t0);
                return;
            }

            // 2. Endpoint mock check
            Map<String, Object> mock = findMatchingMock(method, target);
            if (mock != null) {
                int status = mock.get("status") instanceof Number n ? n.intValue() : 200;
                String body = mock.get("body") != null ? String.valueOf(mock.get("body")) : "";
                String ct = mock.get("contentType") != null ? String.valueOf(mock.get("contentType")) : "application/json";
                writeSimpleResponse(out, status, "OK", ct, body);
                emitOutboundEvent(method, target, host, status, "mocked", "endpoint mock", System.currentTimeMillis() - t0);
                return;
            }

            // 3. Allowed host & blocked rule check
            if (!isHostAllowed(host) || isBlocked(method, target, host)) {
                writeSimpleResponse(out, 403, "Forbidden", "text/plain", "Blocked by Micronaut Lab network policy");
                emitOutboundEvent(method, target, host, 403, "blocked", "blocked by policy", System.currentTimeMillis() - t0);
                return;
            }

            // 4. Redirect rewrite
            String finalUrl = applyRedirect(target);
            boolean redirected = !finalUrl.equals(target);

            // 5. Forward directly without proxy
            HttpURLConnection conn = (HttpURLConnection) URI.create(finalUrl).toURL().openConnection(Proxy.NO_PROXY);
            conn.setRequestMethod(method);
            conn.setConnectTimeout(15000);
            conn.setReadTimeout(25000);
            for (Map.Entry<String, String> h : headers.entrySet()) {
                String lk = h.getKey().toLowerCase(Locale.ROOT);
                if (lk.equals("host") || lk.equals("proxy-connection") || lk.equals("connection") || lk.equals("content-length")) continue;
                conn.setRequestProperty(h.getKey(), h.getValue());
            }
            if (reqBody.length > 0) {
                conn.setDoOutput(true);
                try (OutputStream os = conn.getOutputStream()) {
                    os.write(reqBody);
                }
            }
            int status = conn.getResponseCode();
            InputStream respIn = status >= 400 ? conn.getErrorStream() : conn.getInputStream();
            byte[] respBytes = respIn != null ? respIn.readAllBytes() : new byte[0];
            String ct = conn.getContentType() != null ? conn.getContentType() : "application/octet-stream";

            StringBuilder respHead = new StringBuilder();
            respHead.append("HTTP/1.1 ").append(status).append(' ')
                .append(conn.getResponseMessage() != null ? conn.getResponseMessage() : "OK").append("\r\n");
            respHead.append("Content-Type: ").append(ct).append("\r\n");
            respHead.append("Content-Length: ").append(respBytes.length).append("\r\n");
            respHead.append("Connection: close\r\n\r\n");
            out.write(respHead.toString().getBytes(StandardCharsets.US_ASCII));
            out.write(respBytes);
            out.flush();

            String cat = redirected ? "redirect" : (status >= 400 ? "fail" : "ok");
            emitOutboundEvent(method, target, host, status, cat, redirected ? "redirected -> " + finalUrl : "outbound", System.currentTimeMillis() - t0);
        } catch (Exception ignored) {
            // Connection reset or upstream error
        }
    }

    private static boolean isHostAllowed(String host) {
        if (allowAllHosts) return true;
        String h = host.toLowerCase(Locale.ROOT);
        for (String allowed : allowedHosts) {
            if (h.equals(allowed) || h.endsWith("." + allowed)) return true;
        }
        return false;
    }

    private static boolean isBlocked(String method, String url, String host) {
        for (Map<String, Object> rule : blockedRules) {
            if (Boolean.FALSE.equals(rule.get("enabled"))) continue;
            String kind = String.valueOf(rule.getOrDefault("kind", "endpoint"));
            if ("host".equalsIgnoreCase(kind)) {
                String h = String.valueOf(rule.getOrDefault("host", "")).trim().toLowerCase(Locale.ROOT);
                if (!h.isEmpty() && (host.equalsIgnoreCase(h) || host.toLowerCase(Locale.ROOT).endsWith("." + h))) {
                    return true;
                }
            } else {
                String m = String.valueOf(rule.getOrDefault("method", "*")).trim();
                String u = String.valueOf(rule.getOrDefault("url", "")).trim();
                if (("*".equals(m) || m.equalsIgnoreCase(method)) && !u.isEmpty() && url.contains(u)) {
                    return true;
                }
            }
        }
        return false;
    }

    private static Map<String, Object> findMatchingMock(String method, String url) {
        for (Map<String, Object> rule : mockRules) {
            if (Boolean.FALSE.equals(rule.get("enabled"))) continue;
            String m = String.valueOf(rule.getOrDefault("method", "*")).trim();
            String u = String.valueOf(rule.getOrDefault("url", "")).trim();
            if (("*".equals(m) || m.equalsIgnoreCase(method)) && !u.isEmpty() && url.contains(u)) {
                return rule;
            }
        }
        return null;
    }

    private static String applyRedirect(String url) {
        for (Map<String, Object> rule : redirectRules) {
            if (Boolean.FALSE.equals(rule.get("enabled"))) continue;
            String src = String.valueOf(rule.getOrDefault("source", "")).trim();
            String dst = String.valueOf(rule.getOrDefault("destination", "")).trim();
            if (!src.isEmpty() && !dst.isEmpty() && url.contains(src)) {
                return url.replace(src, dst);
            }
        }
        return url;
    }

    private static void emitOutboundEvent(String method, String url, String host, int status, String category, String outcome, long durationMs) {
        AgentControlClient client = AgentControlClient.get();
        if (client == null) return;
        Map<String, Object> entry = new LinkedHashMap<>();
        entry.put("id", "out-" + System.currentTimeMillis() + "-" + Integer.toHexString(System.identityHashCode(url)));
        entry.put("direction", "outbound");
        entry.put("source", "local-java");
        entry.put("at", System.currentTimeMillis());
        entry.put("method", method);
        entry.put("url", url);
        entry.put("host", host);
        entry.put("path", url);
        entry.put("status", status);
        entry.put("category", category);
        entry.put("outcome", outcome);
        entry.put("durationMs", durationMs);
        client.sendNetwork(entry);
    }

    private static void writeSimpleResponse(OutputStream out, int status, String reason, String ct, String body) throws IOException {
        byte[] bytes = body.getBytes(StandardCharsets.UTF_8);
        String head = "HTTP/1.1 " + status + " " + reason + "\r\n"
            + "Content-Type: " + ct + "; charset=utf-8\r\n"
            + "Content-Length: " + bytes.length + "\r\n"
            + "Connection: close\r\n\r\n";
        out.write(head.getBytes(StandardCharsets.US_ASCII));
        out.write(bytes);
        out.flush();
    }

    private static String readLine(InputStream in) throws IOException {
        ByteArrayOutputStream buf = new ByteArrayOutputStream();
        int b;
        while ((b = in.read()) != -1) {
            if (b == '\n') break;
            if (b != '\r') buf.write(b);
        }
        if (b == -1 && buf.size() == 0) return null;
        return buf.toString(StandardCharsets.ISO_8859_1);
    }

    private static void pipeQuietly(InputStream in, Socket dst) {
        try {
            pipeQuietly(in, dst.getOutputStream());
        } catch (IOException ignored) {}
    }

    private static void pipeQuietly(InputStream in, OutputStream out) {
        byte[] buf = new byte[8192];
        try {
            int n;
            while ((n = in.read(buf)) != -1) {
                out.write(buf, 0, n);
                out.flush();
            }
        } catch (IOException ignored) {}
    }
}
