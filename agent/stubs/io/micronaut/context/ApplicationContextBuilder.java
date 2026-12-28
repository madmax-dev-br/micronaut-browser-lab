package io.micronaut.context;

public interface ApplicationContextBuilder {
    ApplicationContextBuilder beanDefinitions(RuntimeBeanDefinition<?>... definitions);
}
