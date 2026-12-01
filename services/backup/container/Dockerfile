# syntax=docker/dockerfile:1
FROM golang:1.25-bookworm AS build
RUN apt-get update && apt-get install -y --no-install-recommends libzstd-dev && rm -rf /var/lib/apt/lists/*
WORKDIR /src
COPY services/backup/go.mod ./
COPY services/backup/src ./src
RUN CGO_ENABLED=0 GOPROXY=off go build -trimpath -o /out/observe-supervisor ./src/application/observe && \
    GOPROXY=off go build -trimpath -o /out/backup-admission ./src/application/admission && \
    GOPROXY=off go build -trimpath -o /out/backup-helper ./src/application/bootstrap && \
    GOPROXY=off go build -trimpath -o /out/backup-workspaces ./src/application/workspaces && \
    GOPROXY=off go build -trimpath -o /out/backup-disk ./src/application/disk && \
    GOPROXY=off go build -trimpath -o /out/backup-hosted ./src/application/hosted && \
    GOPROXY=off go build -trimpath -o /out/backup-assets ./src/application/assets

FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends libzstd1 && rm -rf /var/lib/apt/lists/*
COPY --from=build /out/ /usr/local/bin/
ENV GOMEMLIMIT=192MiB GOMAXPROCS=2
USER 1000:1000
ENTRYPOINT ["/usr/local/bin/backup-helper"]
