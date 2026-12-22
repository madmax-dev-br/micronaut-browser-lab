#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OUT_DIR="$ROOT_DIR/fixtures/jars"
mkdir -p "$OUT_DIR"

GRADLE_WRAPPER_SRC="${GRADLE_WRAPPER_SRC:-$ROOT_DIR/../apk-lab-micronaut-service}"

build_fixture() {
  local name="$1"
  local dir="$ROOT_DIR/fixtures/$name"
  if [ ! -x "$dir/gradlew" ] && [ -x "$GRADLE_WRAPPER_SRC/gradlew" ]; then
    cp "$GRADLE_WRAPPER_SRC/gradlew" "$dir/gradlew"
    mkdir -p "$dir/gradle/wrapper"
    cp "$GRADLE_WRAPPER_SRC/gradle/wrapper/gradle-wrapper.jar" "$dir/gradle/wrapper/"
    cp "$GRADLE_WRAPPER_SRC/gradle/wrapper/gradle-wrapper.properties" "$dir/gradle/wrapper/"
    chmod +x "$dir/gradlew"
  fi
  echo "==> Building real Micronaut 4 JARs for $name..."
  if [ -x "$dir/gradlew" ]; then
    (cd "$dir" && ./gradlew --no-daemon jar shadowJar)
  else
    (cd "$dir" && gradle --no-daemon jar shadowJar)
  fi
  cp "$dir/build/libs/${name}-1.0.0-all.jar" "$OUT_DIR/${name}-all.jar"
  cp "$dir/build/libs/${name}-1.0.0.jar" "$OUT_DIR/${name}-thin.jar"
  echo "    Built: $OUT_DIR/${name}-all.jar ($(du -h "$OUT_DIR/${name}-all.jar" | awk '{print $1}'))"
  echo "    Built: $OUT_DIR/${name}-thin.jar ($(du -h "$OUT_DIR/${name}-thin.jar" | awk '{print $1}'))"
}

build_fixture "micronaut-tasks-demo"
build_fixture "micronaut-calculator-demo"

echo "==> Done building fixtures in $OUT_DIR"
