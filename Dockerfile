FROM node:26-slim AS build
RUN apt-get update && apt-get install -y --no-install-recommends dumb-init
WORKDIR /usr
COPY package.json package-lock.json tsconfig.json tsconfig.build.json ./
RUN npm ci --fund=false
COPY src ./src
RUN npm run build
RUN npm prune --omit "dev"

# avifenc of libavif 1.4 or later, and the helper on its libraries: they encode the HDR photos with their gain map, which
# sharp cannot (ORIGINAL_AVIF_HDR)
FROM node:26-slim AS avifenc
ARG LIBAVIF_VERSION=v1.4.2
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        git ca-certificates cmake ninja-build g++ nasm pkg-config \
        libaom-dev libjpeg-dev libxml2-dev libpng-dev libyuv-dev libsharpyuv-dev
RUN git clone --depth 1 --branch ${LIBAVIF_VERSION} https://github.com/AOMediaCodec/libavif /libavif \
    && cmake -S /libavif -B /libavif-build -G Ninja -DCMAKE_BUILD_TYPE=Release -DBUILD_SHARED_LIBS=OFF \
        -DAVIF_CODEC_AOM=SYSTEM -DAVIF_JPEG=SYSTEM -DAVIF_LIBXML2=SYSTEM -DAVIF_LIBYUV=SYSTEM -DAVIF_LIBSHARPYUV=SYSTEM \
        -DAVIF_BUILD_APPS=ON \
    && cmake --build /libavif-build --target avifenc
COPY tools/avif-gainmap.c /tools/avif-gainmap.c
RUN gcc -O2 -Wall -I/libavif/include -I/libavif/apps/shared /tools/avif-gainmap.c -o /libavif-build/avif-gainmap \
        -L/libavif-build -lavif_apps -lavif_internal -laom -ljpeg -lpng -lxml2 -lyuv -lsharpyuv -lz -lm -lpthread -lstdc++

FROM node:26-slim
ARG VERSION
ENV npm_package_version=${VERSION}
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        fontconfig \
        fonts-liberation \
        fonts-dejavu \
        ttf-bitstream-vera \
        texlive-fonts-recommended \
        gsfonts \
        gsfonts-x11 \
        fonts-roboto \
        fonts-noto \
        fonts-linuxlibertine\
        fonts-inconsolata \
        fonts-cantarell \
        fonts-crosextra-carlito \
        fonts-crosextra-caladea \
        fonts-comic-neue \
        libaom3 libjpeg62-turbo libxml2 libpng16-16t64 libyuv0 libsharpyuv0 \
    && apt-get clean \
    && rm -rf /var/lib/apt/lists/*
# the fonts named by the SVGs of the site and not installed: the closest free ones
COPY fonts/local.conf /etc/fonts/local.conf
COPY --from=build /usr/bin/dumb-init /usr/bin/dumb-init
COPY --from=avifenc /libavif-build/avifenc /libavif-build/avif-gainmap /usr/local/bin/
WORKDIR /usr/bin/app
COPY --from=build --chown=node:node /usr/package.json ./
COPY --from=build --chown=node:node /usr/node_modules ./node_modules
COPY --from=build --chown=node:node /usr/dist ./
ENV NODE_ENV=production
# glibc creates a memory pool per thread: with the threads of libvips, the memory grows and is not given back (sharp's
# recommendation). Measured with the backfill on large SVGs: 590 MB, 360 MB with 2 pools.
ENV MALLOC_ARENA_MAX=2
ENV DEBUG="c2c_images:*"
ENV SERVICE_PORT=8080
ENV METRICS_PORT=8081
EXPOSE 8080 8081
USER node
# no curl in the slim image: Node checks the health endpoint
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch('http://localhost:' + process.env.SERVICE_PORT + '/ping').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
# --single-child: SIGTERM goes to Node only, which waits for its work in progress (shutdown.ts). By default dumb-init
# also sends it to avifenc and to the helper, which would stop the HDR encodes in progress.
CMD ["dumb-init", "--single-child", "node", "server.js"]
