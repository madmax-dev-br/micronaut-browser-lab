plugins {
    id("com.gradleup.shadow") version "9.1.0"
    id("io.micronaut.application") version "4.6.2"
}

version = "1.0.0"
group = "lab.demo.tasks"

repositories {
    mavenCentral()
}

dependencies {
    annotationProcessor("io.micronaut:micronaut-http-validation")
    implementation("io.micronaut:micronaut-jackson-databind")
    implementation("io.micronaut:micronaut-http-server-netty")
    runtimeOnly("ch.qos.logback:logback-classic")
    runtimeOnly("org.yaml:snakeyaml")
}

application {
    mainClass.set("lab.demo.tasks.Application")
}

java {
    sourceCompatibility = JavaVersion.toVersion("21")
    targetCompatibility = JavaVersion.toVersion("21")
}

tasks.withType<JavaCompile>().configureEach {
    options.encoding = "UTF-8"
    options.compilerArgs.add("-parameters")
}

micronaut {
    version(providers.gradleProperty("micronautVersion").get())
    runtime("netty")
    processing {
        incremental(true)
        annotations("lab.demo.tasks.*")
    }
}
