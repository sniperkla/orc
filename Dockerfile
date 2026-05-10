# Use Node.js LTS version
FROM node:18-slim

# Create app directory
WORKDIR /usr/src/app

# Install app dependencies
COPY package*.json ./

RUN npm install --production

# Bundle app source
COPY . .

# Create directory for images
RUN mkdir -p data/images

# Expose port (Internal documentation)
EXPOSE 3000

# Health check (Uses environment variable or default 3000)

CMD ["node", "index.js"]
