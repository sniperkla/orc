const winston = require('winston');

const logger = winston.createLogger({
  level: process.env.LOG_LEVEL || 'info',
  format: winston.format.combine(
    winston.format.timestamp(),
    winston.format.json()
  ),
  transports: [
    new winston.transports.Console({
      format: winston.format.combine(
        winston.format.colorize(),
        winston.format.simple()
      )
    })
  ]
});

// Helper to mask sensitive strings (like API keys)
logger.mask = (str) => {
  if (!str || typeof str !== 'string') return str;
  if (str.length < 8) return '****';
  return `${str.substring(0, 4)}...${str.substring(str.length - 4)}`;
};

module.exports = logger;
