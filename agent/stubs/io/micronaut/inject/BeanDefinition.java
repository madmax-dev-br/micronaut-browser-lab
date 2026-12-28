package io.micronaut.inject;

public interface BeanDefinition<T> {
    Class<T> getBeanType();
}
