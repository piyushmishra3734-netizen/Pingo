# The MovieBox proxy, as a container.
#
# Runs anywhere Docker runs. The CDN blocks AWS and Cloudflare egress with 426,
# so the host has to be GCP or a non-AWS VPS — see README.md.
#
#   docker build -t pingo-moviebox services/moviebox-proxy
#   docker run -p 8080:8080 -e PORT=8080 pingo-moviebox
#
# No TMDB token is needed: the service borrows Supabase's `tmdb` function for
# the title lookup, and only the film's bytes go through this container.

FROM node:20-alpine

WORKDIR /app

COPY server.mjs package.json ./

ENV PORT=8080
EXPOSE 8080

CMD ["node", "server.mjs"]
