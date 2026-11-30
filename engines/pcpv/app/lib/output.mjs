// Output of the CLI scripts.
//
// Default (text): the human-readable lines the standalone tool's tool/server.mjs parses – unchanged, byte for byte.
// --ndjson (or env PCPV_NDJSON=1): every stdout line is ONE JSON object, for the harness (server/tools/impl/pcpv_*):
//   {"v":1,"type":"log",   "step":"play","level":"info"|"warn","msg":"…"}
//   {"v":1,"type":"round", "step":"play"|"verify_session","data":{…}}   one played / one verified round
//   {"v":1,"type":"report","step":"…","kind":"…","path":"<absolute path>"}
//   {"v":1,"type":"result","step":"…","data":{…}}                       the step's outcome, at most once
//   {"v":1,"type":"error", "step":"…","msg":"…","code":1|2}             the step failed (exit code = code)
// In ndjson mode console.log/info/debug become "log" info and console.warn/error "log" warn, so stray lines from
// libraries never break the stream; an uncaught error becomes an "error" event and exit code 1.
//
// Exit codes (both modes):
//   0  the step ran to the end. FAIL / ERROR verdicts of rounds are results, not process errors.
//   1  runtime error: the step could not finish (browser, network, upload, play stopped, uncaught exception).
//   2  bad input / precondition found by the script: usage, not a JS package, every transaction from another module.
// A step killed from outside (Stop) has no exit code of its own; the caller knows it killed it.
import util from 'node:util';

export const EXIT = Object.freeze({ OK: 0, ERROR: 1, INPUT: 2 });
export const NDJSON_VERSION = 1;

// Thrown by fail() in ndjson mode: unwinds through try/finally (browsers get closed), then the process exits with
// `code` once stdout has been flushed (process.exit right after a write can cut a piped line off).
class ExitSignal extends Error { constructor(code) { super(`exit ${code}`); this.exitCode = code; } }

export function createOutput(step, { argv = process.argv, env = process.env, stdout = process.stdout } = {}) {
  const i = argv.indexOf('--ndjson');
  const ndjson = i >= 0 || env.PCPV_NDJSON === '1';
  if (i >= 0) argv.splice(i, 1); // the scripts read positional arguments: the flag must not shift them
  const raw = console.log.bind(console); // text mode keeps the original console
  const emit = (type, fields) => stdout.write(JSON.stringify({ v: NDJSON_VERSION, type, step, ...fields }) + '\n');
  const text = (line) => { if (line !== null && line !== undefined) raw(line); };
  const exitAfterFlush = (code) => { process.exitCode = code; stdout.write('', () => process.exit(code)); };

  if (ndjson) {
    const toLog = (level) => (...a) => emit('log', { level, msg: util.format(...a) });
    console.log = console.info = console.debug = toLog('info');
    console.warn = console.error = toLog('warn');
    const crash = (e) => {
      if (e instanceof ExitSignal) return exitAfterFlush(e.exitCode);
      emit('error', { msg: String(e?.message ?? e).split('\n')[0], code: EXIT.ERROR });
      exitAfterFlush(EXIT.ERROR);
    };
    process.on('uncaughtException', crash);
    process.on('unhandledRejection', crash);
  }

  return {
    ndjson,
    /** progress / diagnostics */
    log(msg, level = 'info') { if (ndjson) emit('log', { level, msg: String(msg) }); else text(msg); },
    /** one round; `line` = the legacy text line */
    round(data, line) { if (ndjson) emit('round', { data }); else text(line); },
    /** a file the step wrote that a person opens (or the caller needs); `line` = legacy text line */
    report(kind, file, line) { if (ndjson) emit('report', { kind, path: String(file) }); else text(line); },
    /** the step's outcome; `line` = legacy text line (null: none) */
    result(data, line = null) { if (ndjson) emit('result', { data }); else text(line); },
    /** report an error without stopping (the step still cleans up, e.g. play saves its video); sets the exit code */
    error(msg, { code = EXIT.ERROR, line } = {}) { process.exitCode = code; if (ndjson) emit('error', { msg: String(msg), code }); else text(line ?? msg); },
    /** stop the script now with `code` (text mode: process.exit, as before; ndjson: after stdout is flushed) */
    exit(code = EXIT.OK) { if (!ndjson) process.exit(code); throw new ExitSignal(code); },
    /** report an error and stop the script with `code` (text mode: process.exit, as before) */
    fail(msg, { code = EXIT.ERROR, line } = {}) {
      this.error(msg, { code, line });
      this.exit(code);
    },
  };
}
