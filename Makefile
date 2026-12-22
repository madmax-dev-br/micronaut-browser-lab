# Micronaut Browser Lab
# make start    -> builds dist/ if needed, starts the lab page (127.0.0.1:8772) and local relay (127.0.0.1:8788)
# make relay    -> starts only the local relay (PORT=8788 SERVICE_PORT=8080)
# make serve    -> serves dist/ on 127.0.0.1:8772
# make build    -> builds dist/
# make fixtures -> compiles the real Micronaut 4 shadow JAR examples
# make test     -> runs all automated tests
# make oracle   -> compares real OpenJDK 21 `java -jar` vs Micronaut Browser Lab + relay

.PHONY: start relay serve build fixtures test oracle check

ifeq ($(origin PORT),command line)
export RELAY_PORT := $(PORT)
endif
ifeq ($(origin SERVICE_PORT),command line)
export RELAY_SERVICE_PORT := $(SERVICE_PORT)
endif
ifeq ($(origin LAB_PORT),command line)
export MICRONAUT_LAB_PORT := $(LAB_PORT)
endif

start:
	@node relay/scripts/start.mjs --with-lab

relay:
	@node relay/scripts/start.mjs

serve:
	@node scripts/serve.mjs

build:
	@node scripts/build-web.mjs

fixtures:
	@bash fixtures/build-fixtures.sh

test:
	@npm test

oracle:
	@node scripts/check-oracle.mjs

check:
	@npm run check
