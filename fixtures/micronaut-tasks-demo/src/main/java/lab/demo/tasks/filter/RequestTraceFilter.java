package lab.demo.tasks.filter;

import io.micronaut.context.annotation.Value;
import io.micronaut.http.HttpRequest;
import io.micronaut.http.MutableHttpResponse;
import io.micronaut.http.annotation.RequestFilter;
import io.micronaut.http.annotation.ResponseFilter;
import io.micronaut.http.annotation.ServerFilter;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

@ServerFilter("/**")
public class RequestTraceFilter {
    private static final Logger LOG = LoggerFactory.getLogger(RequestTraceFilter.class);

    @Value("${micronaut.application.name:micronaut-tasks-demo}")
    private String appName;

    @RequestFilter
    public void onRequest(HttpRequest<?> request) {
        LOG.debug("Incoming {} {}", request.getMethodName(), request.getPath());
    }

    @ResponseFilter
    public void onResponse(HttpRequest<?> request, MutableHttpResponse<?> response) {
        response.header("X-Micronaut-Service", appName);
        response.header("X-Request-Path", request.getPath());
    }
}
