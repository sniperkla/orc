const logger = require('../logger');

class TaskTracker {
    constructor() {
        this.activeTasks = 0;
    }

    startTask() {
        this.activeTasks++;
    }

    endTask() {
        this.activeTasks--;
    }

    async waitForTasks(timeoutMs = 10000) {
        if (this.activeTasks === 0) return;

        logger.info(`⏳ Waiting for ${this.activeTasks} active tasks to finish...`);
        const start = Date.now();
        
        while (this.activeTasks > 0 && (Date.now() - start) < timeoutMs) {
            await new Promise(r => setTimeout(r, 500));
        }

        if (this.activeTasks > 0) {
            logger.warn(`⚠️ Shutdown timed out with ${this.activeTasks} tasks still active.`);
        } else {
            logger.info('✅ All tasks finished.');
        }
    }
}

module.exports = new TaskTracker();
