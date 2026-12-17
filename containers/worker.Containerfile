FROM registry.fedoraproject.org/fedora:45 AS worker-base
RUN dnf -y install nodejs26-bin nodejs26-npm-bin git-core util-linux shadow-utils ca-certificates && dnf clean all

FROM worker-base AS app
WORKDIR /build
COPY package.json package-lock.json tsconfig.json tsconfig.build.json ./
RUN npm ci
COPY src ./src
COPY schemas ./schemas
RUN ./node_modules/.bin/tsc -p tsconfig.build.json --outDir /build/compiled

FROM worker-base
RUN groupadd --gid 12001 autoworker-acp \
    && useradd --uid 12001 --gid 12001 --home-dir /var/lib/opencode/home --no-create-home --shell /sbin/nologin autoworker-acp \
    && groupadd --gid 12002 autoworker-check \
    && useradd --uid 12002 --gid 12002 --no-create-home --shell /sbin/nologin autoworker-check \
    && install -d -m 0710 -g 12001 /var/lib/opencode \
    && install -d -m 0700 -o 12001 -g 12001 /var/lib/opencode/home \
    && install -d -m 0755 /opt/autoworker /var/lib/autoworker /usr/local/libexec \
    && install -d -m 0700 /opt/autoworker/npm-seed \
    && chown 12001:12001 /opt/autoworker/npm-seed

USER 12001:12001
WORKDIR /opt/autoworker
RUN HOME=/opt/autoworker/npm-seed npm_config_cache=/opt/autoworker/npm-seed \
    npx --yes --package=@opencode/cli@2.5.1 -- /usr/bin/true

USER 0:0
RUN chown -R 0:0 /opt/autoworker/npm-seed && chmod 0755 /opt/autoworker/npm-seed \
    && ln -s /opt/autoworker/npm-seed/_npx/*/node_modules/.bin/opencode /usr/local/bin/opencode \
    && test -x /usr/local/bin/opencode
COPY --chmod=0755 src/runner/git-credential.mjs /usr/local/libexec/autoworker-git-credential
COPY --chmod=0755 containers/git-hooks/pre-push /usr/local/libexec/autoworker-hooks/pre-push
WORKDIR /opt/autoworker/app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY --from=app /build/compiled/src ./src
COPY db ./db
COPY schemas ./schemas
RUN chmod 0755 src/cli/main.js && ln -s /opt/autoworker/app/src/cli/main.js /usr/local/bin/autoworker
ENTRYPOINT ["node", "/opt/autoworker/app/src/runtime/services.js"]
CMD ["worker"]
