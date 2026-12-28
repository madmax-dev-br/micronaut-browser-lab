package io.micronaut.inject;

public interface BeanDefinitionReference<T> {
    Class<T> getBeanType();
    String getBeanDefinitionName();
}
