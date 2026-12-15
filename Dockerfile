FROM node:24-alpine
WORKDIR /app
COPY package.json server.js ./
COPY public ./public
RUN mkdir -p /data && chown -R node:node /app /data
USER node
ENV NODE_ENV=production PORT=3000 DATA_FILE=/data/db.json
EXPOSE 3000
VOLUME ["/data"]
CMD ["node", "server.js"]
