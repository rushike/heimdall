#!/usr/bin/env node
import { spawnSync } from 'node:child_process';

/**
 * Generates a Kerberos/SPNEGO Negotiate base64 token using whatever Kerberos
 * binding is already installed on the user's machine (no mandatory npm addon).
 *
 * Usage:
 *   node scripts/kerberos-token.mjs <spn> [challengeBase64]
 *
 * Prints the base64 token to stdout on success, exits non-zero with a clear
 * error on stderr otherwise.
 */
async function main() {
  const spn = process.argv[2] || '';
  const challenge = process.argv[3] || '';

  if (!spn) {
    console.error('Usage: kerberos-token.mjs <spn> [challengeBase64]');
    process.exit(2);
  }

  // 1) Try an already-installed `kerberos` npm package if present on the machine
  try {
    const kerberos = await import('kerberos');
    if (kerberos && typeof kerberos.initializeClient === 'function') {
      const client = await kerberos.initializeClient(spn);
      const token = await client.step(challenge);
      if (token) {
        process.stdout.write(token.trim());
        return;
      }
    }
  } catch {
    // Fall through to system Python GSSAPI check
  }

  // 2) Try system python3 with `gssapi` or `kerberos`
  const pyScript = [
    'import base64, sys',
    'spn = sys.argv[1]',
    'chal = sys.argv[2] if len(sys.argv) > 2 else ""',
    'try:',
    '    import gssapi',
    '    name = gssapi.Name(spn, name_type=gssapi.NameType.hostbased_service)',
    '    ctx = gssapi.SecurityContext(name=name, usage="initiate")',
    '    in_tok = base64.b64decode(chal) if chal else None',
    '    out_tok = ctx.step(in_tok)',
    '    if out_tok:',
    '        sys.stdout.write(base64.b64encode(out_tok).decode("ascii"))',
    '    sys.exit(0)',
    'except ImportError:',
    '    pass',
    'try:',
    '    import kerberos',
    '    _, ctx = kerberos.authGSSClientInit(spn)',
    '    kerberos.authGSSClientStep(ctx, chal)',
    '    tok = kerberos.authGSSClientResponse(ctx)',
    '    if tok:',
    '        sys.stdout.write(tok)',
    '    sys.exit(0)',
    'except ImportError:',
    '    sys.stderr.write("No system kerberos binding found (install python gssapi/kerberos or configure upstreamProxy.tokenCommand)\\n")',
    '    sys.exit(3)',
  ].join('\n');

  const candidates = Array.from(
    new Set(['python3', '/usr/bin/python3', '/usr/local/bin/python3', '/opt/homebrew/bin/python3']),
  );

  const errors = [];
  for (const pyBin of candidates) {
    const pyRes = spawnSync(pyBin, ['-c', pyScript, spn, challenge], {
      encoding: 'utf8',
      timeout: 10000,
    });

    if (pyRes.error) {
      continue;
    }
    if (pyRes.status === 0 && pyRes.stdout && pyRes.stdout.trim()) {
      process.stdout.write(pyRes.stdout.trim());
      return;
    }
    const errText = (pyRes.stderr || '').trim();
    if (errText) {
      errors.push(`${pyBin}: ${errText}`);
    }
  }

  const detail =
    errors.length > 0
      ? errors.join(' | ')
      : 'Ensure you have an active ticket (kinit) or configure upstreamProxy.tokenCommand.';
  console.error(`Kerberos token generation failed for "${spn}": ${detail}`);
  process.exit(1);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
