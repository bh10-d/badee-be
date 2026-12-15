FROM ubuntu:24.04

# Optimized Headless OrcaSlicer CLI Worker (Zero GUI, Zero X11 window, full 531-parameter JSON support)
# Extracts only the CLI binary + runtime libraries and strips GUI assets/locales/unrelated vendor profiles
# to keep the Docker image lean while supporting Elegoo CC1/CC2 and Anycubic Kobra X natively.
ARG ORCA_VERSION=2.5.3
ARG ORCA_APPIMAGE_URL=https://github.com/OrcaSlicer/OrcaSlicer/releases/download/v${ORCA_VERSION}/OrcaSlicer_Linux_AppImage_Ubuntu2404_V${ORCA_VERSION}.AppImage

ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update && \
    apt-get install -y --no-install-recommends \
      ca-certificates curl nodejs \
      libgl1 libglu1-mesa libglib2.0-0 libgtk-3-0 libwebkit2gtk-4.1-0 \
      libdbus-1-3 libexpat1 libfontconfig1 libfreetype6 libgomp1 \
      libx11-6 libxext6 libxrender1 libxtst6 libxi6 xvfb && \
    rm -rf /var/lib/apt/lists/*

# Extract AppImage and strip GUI-only bloat (images, web UI, locales, calibration models, unused vendors)
RUN mkdir -p /opt/orcaslicer && \
    curl -fsSL "$ORCA_APPIMAGE_URL" -o /tmp/orca.AppImage && \
    chmod +x /tmp/orca.AppImage && \
    cd /opt/orcaslicer && /tmp/orca.AppImage --appimage-extract && \
    rm -f /tmp/orca.AppImage && \
    rm -rf \
      /opt/orcaslicer/squashfs-root/resources/images \
      /opt/orcaslicer/squashfs-root/resources/web \
      /opt/orcaslicer/squashfs-root/resources/i18n \
      /opt/orcaslicer/squashfs-root/resources/calib \
      /opt/orcaslicer/squashfs-root/resources/fonts \
      /opt/orcaslicer/squashfs-root/resources/shaders \
      /opt/orcaslicer/squashfs-root/usr/share/doc \
      /opt/orcaslicer/squashfs-root/usr/share/man

# Recent AppImages extract a root-only directory; the unprivileged worker needs read/execute access.
RUN chmod -R a+rX /opt/orcaslicer/squashfs-root && useradd -m -u 10001 slicer
WORKDIR /app
COPY server.mjs slice-runner.mjs threemf-builder.mjs gcode-templates.mjs profile-builders.mjs /app/
RUN mkdir -p /tmp/slicer-jobs && chown -R slicer:slicer /app /tmp/slicer-jobs

USER slicer
ENV PORT=6010
ENV SLICER_ENGINE=orca-slicer
ENV SLICER_BIN=/opt/orcaslicer/squashfs-root/bin/orca-slicer
ENV LD_LIBRARY_PATH=/opt/orcaslicer/squashfs-root/lib/orca-runtime:/opt/orcaslicer/squashfs-root/bin
ENV DISPLAY=""
ENV WAYLAND_DISPLAY=""
ENV QT_QPA_PLATFORM=offscreen
ENV LC_ALL=C.UTF-8
ENV SLICER_CONCURRENCY=2
ENV SLICER_THREADS_PER_JOB=2
ENV SLICER_TIMEOUT_MS=90000

EXPOSE 6010
HEALTHCHECK --interval=10s --timeout=3s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:6010/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "/app/server.mjs"]
