# Build stage
FROM rust:1-slim AS build
WORKDIR /src
COPY Cargo.toml ./
COPY src ./src
RUN cargo build --release

# Runtime stage: no shell, no files other than the binary
FROM gcr.io/distroless/cc-debian12
COPY --from=build /src/target/release/throw-signaling /usr/local/bin/throw-signaling
ENV BIND_ADDR=0.0.0.0:8080
EXPOSE 8080
USER nonroot
ENTRYPOINT ["/usr/local/bin/throw-signaling"]
