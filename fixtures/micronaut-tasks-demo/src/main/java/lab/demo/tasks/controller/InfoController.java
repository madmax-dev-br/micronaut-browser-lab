package lab.demo.tasks.controller;

import io.micronaut.context.annotation.Value;
import io.micronaut.http.HttpRequest;
import io.micronaut.http.HttpResponse;
import io.micronaut.http.HttpStatus;
import io.micronaut.http.MediaType;
import io.micronaut.http.annotation.Controller;
import io.micronaut.http.annotation.Get;
import io.micronaut.http.annotation.Header;
import io.micronaut.http.annotation.PathVariable;
import io.micronaut.http.annotation.Produces;
import io.micronaut.http.annotation.QueryValue;
import lab.demo.tasks.service.TaskService;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

import java.net.URI;
import java.net.http.HttpClient;
import java.util.LinkedHashMap;
import java.util.Map;

@Controller
public class InfoController {
    private static final Logger LOG = LoggerFactory.getLogger(InfoController.class);

    private final TaskService taskService;

    @Value("${micronaut.application.name:micronaut-tasks-demo}")
    private String appName;

    @Value("${app.upstream-url:https://api.example.invalid/v1/status}")
    private String upstreamUrl;

    public InfoController(TaskService taskService) {
        this.taskService = taskService;
    }

    @Get("/health")
    public Map<String, Object> health() {
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("status", "UP");
        body.put("service", appName);
        body.put("environment", taskService.getEnvironment());
        body.put("tasks", taskService.count());
        body.put("uptimeMs", taskService.getUptimeMs());
        return body;
    }

    @Get("/api/info")
    public Map<String, Object> info(
        HttpRequest<?> request,
        @Header(value = "User-Agent", defaultValue = "unknown") String userAgent
    ) {
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("service", appName);
        body.put("greeting", taskService.getGreeting());
        body.put("environment", taskService.getEnvironment());
        body.put("javaVersion", System.getProperty("java.version", "unknown"));
        body.put("javaVendor", System.getProperty("java.vendor", "unknown"));
        body.put("method", request.getMethodName());
        body.put("path", request.getPath());
        body.put("userAgent", userAgent);
        return body;
    }

    @Get("/api/greet/{name}")
    @Produces(MediaType.TEXT_PLAIN)
    public String greet(
        @PathVariable String name,
        @QueryValue(defaultValue = "false") boolean shout
    ) {
        String msg = taskService.getGreeting() + ", " + name + "!";
        return shout ? msg.toUpperCase() : msg;
    }

    @Get("/api/upstream")
    public HttpResponse<Map<String, Object>> callUpstream(
        @QueryValue(defaultValue = "") String url
    ) {
        String target = (url != null && !url.isBlank()) ? url.trim() : upstreamUrl;
        LOG.info("Calling outbound upstream URL: {}", target);
        Map<String, Object> result = new LinkedHashMap<>();
        result.put("target", target);
        try {
            HttpClient client = HttpClient.newHttpClient();
            java.net.http.HttpRequest outbound = java.net.http.HttpRequest.newBuilder()
                .uri(URI.create(target))
                .header("Accept", "application/json")
                .GET()
                .build();
            java.net.http.HttpResponse<String> response = client.send(
                outbound,
                java.net.http.HttpResponse.BodyHandlers.ofString()
            );
            result.put("ok", true);
            result.put("upstreamStatus", response.statusCode());
            result.put("upstreamBody", response.body());
            return HttpResponse.ok(result);
        } catch (Exception ex) {
            LOG.warn("Outbound call to {} failed: {}", target, ex.getMessage());
            result.put("ok", false);
            result.put("error", ex.getClass().getSimpleName());
            result.put("message", ex.getMessage());
            return HttpResponse.status(HttpStatus.BAD_GATEWAY).body(result);
        }
    }
}
