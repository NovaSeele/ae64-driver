export function parseTarget(argv: string[]): string | null;

export function packPortableZip(options: {
  root: string;
  targetArg?: string | null;
  env?: Record<string, string | undefined>;
  runZip?: (params: { exe: string; zip: string }) => void;
}): { exe: string; zip: string; targetDir: string };
