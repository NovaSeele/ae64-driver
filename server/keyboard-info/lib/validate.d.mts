export function validateSwitchReport(input: unknown): { ok: true; report: Record<string, unknown> } | { ok: false; error: 'invalid_report' };
