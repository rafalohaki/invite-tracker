/** Accepts a bare code or a full Discord invite URL and returns the bare code. */
export function normalizeInviteCode(input: string): string {
    return input
        .trim()
        .replace(/^(https?:\/\/)?(www\.)?(discord\.gg|discord\.com\/invite|discordapp\.com\/invite)\//i, '')
        .replace(/\/+$/, '');
}
