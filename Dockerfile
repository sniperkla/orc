# Use Node.js LTS version
FROM node:18-slim

# Create app directory
WORKDIR /usr/src/app

# Install app dependencies
# A wildcard is used to ensure both package.json AND package-lock.json are copied
COPY package*.json ./

RUN npm install --production

# Bundle app source
COPY . .

# Create directory for images
RUN mkdir -p data/images

# Expose port (if you add a web API later)
EXPOSE 3000

# Start the bot
CMD [ "node", "index.js" ]
