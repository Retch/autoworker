FROM registry.fedoraproject.org/fedora:45 AS base
RUN dnf -y install nodejs26-bin nodejs26-npm-bin git-core ca-certificates && dnf clean all

FROM base AS build
WORKDIR /build
COPY package.json package-lock.json tsconfig.json tsconfig.build.json ./
RUN npm ci
COPY src ./src
COPY schemas ./schemas
RUN ./node_modules/.bin/tsc -p tsconfig.build.json --outDir /build/compiled

FROM base
WORKDIR /opt/autoworker/app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY --from=build /build/compiled/src ./src
COPY db ./db
COPY schemas ./schemas
RUN chmod 0755 src/cli/main.js && ln -s /opt/autoworker/app/src/cli/main.js /usr/local/bin/autoworker
USER 0:0
ENTRYPOINT ["node", "/opt/autoworker/app/src/runtime/services.js"]
CMD ["dispatcher"]
