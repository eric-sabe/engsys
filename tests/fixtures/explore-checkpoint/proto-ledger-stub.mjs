// A stand-in for core/scripts/proto-ledger.mjs (CT-IG-75): explore-checkpoint.test.mjs copies the scripts beside it, with
// this file as proto-ledger.mjs, to see whether the checkpoint calls the ledger. It logs each call and writes nothing.
import fs from 'node:fs';

export async function main(argv, { env = process.env, cwd, tip } = {}) {
  fs.appendFileSync(env.PROTO_LEDGER_STUB_LOG, `${JSON.stringify({ argv, cwd, tip })}\n`);
  return 0;
}
