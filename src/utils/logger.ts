import { env } from '@/config/env.ts';

const LOG_LEVELS = { DEBUG: 1, INFO: 2, WARN: 3, ERROR: 4 } as const;
type LogLevelName = keyof typeof LOG_LEVELS;

let cachedLevel: number | undefined;
function activeLevel(): number {
    cachedLevel ??= LOG_LEVELS[env.LOG_LEVEL];
    return cachedLevel;
}

function shouldLog(level: LogLevelName): boolean {
    return activeLevel() <= LOG_LEVELS[level];
}

export const logDebug = (...args: unknown[]): void => {
    if (shouldLog('DEBUG')) console.debug('[DEBUG]', ...args);
};
export const logInfo = (...args: unknown[]): void => {
    if (shouldLog('INFO')) console.info('[INFO]', ...args);
};
export const logWarn = (...args: unknown[]): void => {
    if (shouldLog('WARN')) console.warn('[WARN]', ...args);
};
export const logError = (...args: unknown[]): void => {
    if (shouldLog('ERROR')) console.error('[ERROR]', ...args);
};

export function configuredLogLevel(): LogLevelName {
    return env.LOG_LEVEL;
}
