# ghcr.io/trezor/electrs:latest is published for linux/amd64 only, so on Apple Silicon it runs emulated.
# This rebuilds the same thing natively: Debian bullseye, Bitcoin Core v23.0, electrs v0.9.7, same entrypoint.
FROM debian:bullseye-slim AS bitcoin
# Bullseye is end of life and deb.debian.org no longer serves all of it
RUN rm -f /etc/apt/sources.list.d/* && printf "deb http://archive.debian.org/debian bullseye main\ndeb http://archive.debian.org/debian-security bullseye-security main\n" > /etc/apt/sources.list
RUN apt-get update -qq && apt-get install -qqy --no-install-recommends \
      build-essential libtool autotools-dev automake pkg-config bsdmainutils python3 \
      libevent-dev libboost-dev libsqlite3-dev git ca-certificates
RUN git clone -q --depth 1 --branch v23.0 https://github.com/bitcoin/bitcoin.git /build/bitcoin
WORKDIR /build/bitcoin
RUN ./autogen.sh \
 && ./configure --disable-tests --disable-bench --disable-fuzz-binary --disable-man --disable-zmq \
      --without-gui --without-bdb --with-sqlite=yes --without-miniupnpc --without-natpmp \
 && make -j"$(nproc)" \
 && strip src/bitcoind src/bitcoin-cli

FROM rust:1.61-bullseye AS electrs
RUN rm -f /etc/apt/sources.list.d/* && printf "deb http://archive.debian.org/debian bullseye main\ndeb http://archive.debian.org/debian-security bullseye-security main\n" > /etc/apt/sources.list
RUN apt-get update -qq && apt-get install -qqy --no-install-recommends clang cmake librocksdb-dev
RUN git clone -q --depth 1 --branch v0.9.7 https://github.com/romanz/electrs.git /build/electrs
WORKDIR /build/electrs
# Link Debian's rocksdb like the published image does, instead of compiling a bundled one
RUN ROCKSDB_INCLUDE_DIR=/usr/include ROCKSDB_LIB_DIR="/usr/lib/$(gcc -dumpmachine)" cargo build -q --locked --release \
 && strip target/release/electrs

FROM debian:bullseye-slim
RUN rm -f /etc/apt/sources.list.d/* && printf "deb http://archive.debian.org/debian bullseye main\ndeb http://archive.debian.org/debian-security bullseye-security main\n" > /etc/apt/sources.list
RUN apt-get update -qq && apt-get install -qqy --no-install-recommends \
      librocksdb-dev libevent-2.1-7 libevent-pthreads-2.1-7 libsqlite3-0 jq \
 && rm -rf /var/lib/apt/lists/*
COPY --from=bitcoin /build/bitcoin/src/bitcoind /build/bitcoin/src/bitcoin-cli /usr/bin/
COPY --from=electrs /build/electrs/target/release/electrs /usr/bin/electrs
COPY entrypoint.sh /root/entrypoint.sh
RUN chmod a+x /root/entrypoint.sh && bitcoind -version && electrs --version
CMD ["/root/entrypoint.sh"]
