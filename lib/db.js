import mongoose from 'mongoose';
import dns from 'dns';
import config from '../config.js';

try {
    dns.setServers(['8.8.8.8', '1.1.1.1']);
} catch (_) {}

/**
 * Connect to MongoDB database with production-hardened options.
 * autoIndex is disabled in production for performance (indexes managed via syncIndexes.js).
 */
export const connectDB = async (retryCount = 0) => {
    const maxRetries = config.isProduction ? 3 : 1;

    try {
        mongoose.connection.on('connected', () => {
            console.log(`[Database] MongoDB Connected successfully to database: ${config.DB_NAME}`);
        });

        mongoose.connection.on('error', (err) => {
            console.error('[Database] MongoDB runtime connection error:', err.message);
        });

        mongoose.connection.on('disconnected', () => {
            console.log('[Database] MongoDB connection disconnected.');
        });

        await mongoose.connect(config.MONGODB_URI, {
            dbName: config.DB_NAME,
            serverSelectionTimeoutMS: 5000,
            maxPoolSize: 10,
            autoIndex: !config.isProduction
        });
    } catch (error) {
        console.error(`[Database] MongoDB connection failure (attempt ${retryCount + 1}/${maxRetries}):`, error.message);
        if (retryCount + 1 < maxRetries) {
            console.log('[Database] Retrying connection in 2 seconds...');
            await new Promise((r) => setTimeout(r, 2000));
            return connectDB(retryCount + 1);
        }

        if (config.isProduction) {
            console.error('[FATAL] Failed to connect to MongoDB in production. Exiting process so container can restart.');
            process.exit(1);
        } else {
            console.warn('[Database] Continuing in offline/degraded mode for local development.');
        }
    }
};

/**
 * Cleanly disconnects from MongoDB for graceful shutdown.
 */
export const disconnectDB = async () => {
    if (mongoose.connection.readyState !== 0) {
        await mongoose.disconnect();
        console.log('[Database] Clean MongoDB disconnection completed.');
    }
};