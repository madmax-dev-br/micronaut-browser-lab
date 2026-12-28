package io.micronaut.context;

public interface BeanContext extends BeanDefinitionRegistry {
    ClassLoader getClassLoader();
    <T> T getBean(Class<T> beanType);
}
