package io.micronaut.core.order;

public interface Ordered {
    default int getOrder() { return 0; }
}
