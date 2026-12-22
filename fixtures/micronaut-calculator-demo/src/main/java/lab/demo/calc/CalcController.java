package lab.demo.calc;

import io.micronaut.http.HttpResponse;
import io.micronaut.http.HttpStatus;
import io.micronaut.http.annotation.Body;
import io.micronaut.http.annotation.Controller;
import io.micronaut.http.annotation.Get;
import io.micronaut.http.annotation.PathVariable;
import io.micronaut.http.annotation.Post;
import io.micronaut.http.annotation.QueryValue;

import java.math.BigDecimal;
import java.math.RoundingMode;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

@Controller("/calc")
public class CalcController {

    public record StatsInput(List<Double> values) {}

    @Get("/health")
    public Map<String, Object> health() {
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("status", "UP");
        out.put("service", "micronaut-calculator-demo");
        return out;
    }

    @Get("/op/{op}")
    public HttpResponse<Map<String, Object>> compute(
        @PathVariable String op,
        @QueryValue String a,
        @QueryValue String b
    ) {
        BigDecimal x = new BigDecimal(a);
        BigDecimal y = new BigDecimal(b);
        BigDecimal result;
        switch (op.toLowerCase()) {
            case "add" -> result = x.add(y);
            case "sub" -> result = x.subtract(y);
            case "mul" -> result = x.multiply(y);
            case "div" -> {
                if (y.compareTo(BigDecimal.ZERO) == 0) {
                    Map<String, Object> err = new LinkedHashMap<>();
                    err.put("error", "DIVISION_BY_ZERO");
                    err.put("message", "Cannot divide by zero");
                    return HttpResponse.status(HttpStatus.BAD_REQUEST).body(err);
                }
                result = x.divide(y, 6, RoundingMode.HALF_UP);
            }
            default -> {
                Map<String, Object> err = new LinkedHashMap<>();
                err.put("error", "UNKNOWN_OP");
                err.put("op", op);
                return HttpResponse.status(HttpStatus.BAD_REQUEST).body(err);
            }
        }
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("op", op.toLowerCase());
        body.put("a", x.toPlainString());
        body.put("b", y.toPlainString());
        body.put("result", result.stripTrailingZeros().toPlainString());
        return HttpResponse.ok(body);
    }

    @Get("/primes/{limit}")
    public Map<String, Object> primes(@PathVariable int limit) {
        int capped = Math.min(Math.max(limit, 0), 10000);
        boolean[] composite = new boolean[capped + 1];
        List<Integer> primes = new ArrayList<>();
        for (int i = 2; i <= capped; i++) {
            if (!composite[i]) {
                primes.add(i);
                for (int j = i * i; j <= capped && j > 0; j += i) {
                    composite[j] = true;
                }
            }
        }
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("limit", capped);
        body.put("count", primes.size());
        body.put("primes", primes);
        return body;
    }

    @Post("/stats")
    public Map<String, Object> stats(@Body StatsInput input) {
        List<Double> values = (input != null && input.values() != null) ? input.values() : List.of();
        double sum = 0.0;
        double min = Double.POSITIVE_INFINITY;
        double max = Double.NEGATIVE_INFINITY;
        for (Double v : values) {
            if (v == null) continue;
            double d = v;
            sum += d;
            if (d < min) min = d;
            if (d > max) max = d;
        }
        int n = values.size();
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("count", n);
        body.put("sum", sum);
        body.put("mean", n > 0 ? sum / n : 0.0);
        body.put("min", n > 0 ? min : null);
        body.put("max", n > 0 ? max : null);
        return body;
    }
}
