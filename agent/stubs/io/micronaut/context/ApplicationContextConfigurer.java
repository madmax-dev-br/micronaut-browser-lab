package io.micronaut.context;

import io.micronaut.core.order.Ordered;

public interface ApplicationContextConfigurer extends Ordered {
    default void configure(ApplicationContextBuilder builder) {}
    default void configure(ApplicationContext context) {}
}
