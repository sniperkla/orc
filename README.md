# Telegram Multi-Group Image Logger

A backend API bot that listens to multiple Telegram groups, saves images locally by group name, and backups them to Cloudflare Images.

## Setup

1. **Clone/Copy** the project.
2. **Install dependencies**:
   ```bash
   npm install
   ```
3. **Configure Environment**:
   - Rename `.env.example` to `.env`.
   - Fill in `BOT_TOKEN_1`, `BOT_TOKEN_2`, and `BOT_TOKEN_3` with your unique Telegram bot tokens.
   - Fill in your Cloudflare credentials.
4. **Customizing Bot Names**:
   - Open `src/config.js`.
   - You can change the `name` of each bot in the `bots` array. These names will be used for the local folder names and Cloudflare metadata.

## Local Storage
Images are stored in `./data/images/{bot_name}/`.

## Cloudflare Backup
Images are uploaded to Cloudflare Images with metadata `{ "group": "group_name" }`.

## Docker Deployment

1. **Build and start**:
   ```bash
   docker-compose up -d --build
   ```
2. **Nginx Configuration**:
   The `nginx.conf` is set up for `upload.eaqdragon.com`. It serves the images directly from the `./data/images` folder at the `/images/` path for maximum efficiency.

## OCR Ready
The images are saved as high-quality `.jpg` files, ready to be fetched by an AI for OCR processing.
# orc
