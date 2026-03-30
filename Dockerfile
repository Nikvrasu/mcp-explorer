FROM node:20-slim

RUN apt-get update && apt-get install -y git grep && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json ./
RUN npm install --production

COPY index.js ./

ENV PORT=3000
EXPOSE 3000

CMD ["node", "index.js"]
