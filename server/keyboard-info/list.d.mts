export function runList(
  argv: string[],
  env?: Record<string, string | undefined>,
): { exitCode: number; stdout?: string; stderr?: string };
