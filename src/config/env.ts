import { z } from 'zod';

const csvSchema = z
    .string()
    .optional()
    .transform((raw) =>
        (raw ?? '')
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean),
    );

const boolSchema = z
    .string()
    .optional()
    .transform((raw) => raw === 'true' || raw === '1');

const envSchema = z.object({
    DISCORD_TOKEN: z.string().min(1, 'DISCORD_TOKEN is required'),
    CLIENT_ID: z.string().min(1, 'CLIENT_ID is required'),
    TEST_GUILD_ID: z.string().optional(),

    ADMIN_IDS: csvSchema,
    ADMIN_PUBLIC_URL: z.string().url().optional(),

    LOG_LEVEL: z.enum(['DEBUG', 'INFO', 'WARN', 'ERROR']).default('INFO'),

    DATABASE_PATH: z.string().default('./invites.db'),

    LOCALE_LANG: z.enum(['en', 'pl', 'custom']).default('en'),

    VALIDATION_PERIOD_DAYS: z.coerce.number().int().min(0).max(365).default(7),
    VALIDATION_CHECK_INTERVAL_MINUTES: z.coerce.number().int().min(1).max(1440).default(60),

    ANTI_CHEAT_WINDOW_DAYS: z.coerce.number().int().min(0).max(365).default(30),

    /** Joins from accounts younger than this many days are flagged as fake. 0 = disabled. */
    MIN_ACCOUNT_AGE_DAYS: z.coerce.number().int().min(0).max(365).default(0),

    PERFORM_GUILD_DELETE_CLEANUP: boolSchema,
});

export type Env = z.infer<typeof envSchema>;

/** Validate a single setting value against the same zod schema used at boot. */
export function validateEnvSetting(key: string, value: string): string | null {
    const schema = envSchema.shape[key as keyof typeof envSchema.shape];
    if (!schema) return `unknown setting: ${key}`;
    const result = schema.safeParse(value);
    if (result.success) return null;
    return result.error.issues[0]?.message ?? 'invalid value';
}

let cached: Env | undefined;

/**
 * Parse process.env on first access. Fail-fast in production (`bun src/index.ts`
 * touches env at boot); lazy means test code that never reads env (repository tests,
 * pure unit tests) can run without requiring DISCORD_TOKEN/CLIENT_ID.
 */
function parseEnv(): Env {
    const result = envSchema.safeParse(process.env);
    if (!result.success) {
        const issues = result.error.issues.map((i) => `  - ${i.path.join('.') || '(root)'}: ${i.message}`).join('\n');
        console.error(`FATAL: Invalid environment variables:\n${issues}`);
        process.exit(1);
    }
    return result.data;
}

export const env: Env = new Proxy({} as Env, {
    get(_target, key: string) {
        cached ??= parseEnv();
        return cached[key as keyof Env];
    },
    has(_target, key: string) {
        cached ??= parseEnv();
        return key in cached;
    },
    ownKeys() {
        cached ??= parseEnv();
        return Reflect.ownKeys(cached);
    },
    getOwnPropertyDescriptor(_target, key: string) {
        cached ??= parseEnv();
        return Reflect.getOwnPropertyDescriptor(cached, key);
    },
});
