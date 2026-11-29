FROM node:20-alpine

WORKDIR /app

COPY server.js ./

EXPOSE 7860

ENV PORT=7860 HOST=0.0.0.0

CMD ["node", "server.js"]
