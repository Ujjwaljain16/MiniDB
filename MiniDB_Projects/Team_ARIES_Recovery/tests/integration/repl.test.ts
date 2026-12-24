import { spawn } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { pathToFileURL } from 'url';

describe('shell with piped input', () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'minidb-repl-'));
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  /** Everything is written, and the pipe closed, before the database can have opened. */
  const run = (input: string) => new Promise<{ code: number | null; output: string }>((resolve, reject) => {
    const tsx = pathToFileURL(require.resolve('tsx')).href;
    const shell = spawn(process.execPath, ['--import', tsx, path.resolve('src/shell/REPL.ts')], { cwd: dir });
    let output = '';
    shell.stdout.on('data', chunk => { output += chunk; });
    shell.stderr.on('data', chunk => { output += chunk; });
    shell.on('error', reject);
    shell.on('close', code => resolve({ code, output }));
    shell.stdin.end(input);
  });

  it.each([
    ['ends', ''],
    ['asks to exit', '\\exit\n'],
  ])('runs every line and closes cleanly when the input %s', async (_name, last) => {
    const { code, output } = await run(
      `CREATE TABLE t (id INT);\nBEGIN;\nINSERT INTO t VALUES (1);\nROLLBACK;\nINSERT INTO t VALUES (42);\nSELECT * FROM t;\n${last}`);
    expect(output).not.toContain('[ERROR]');
    expect(output).toMatch(/id\n--\n42\n\n\(1 row\(s\)\)/);
    expect(code).toBe(0);
    expect(fs.existsSync(path.join(dir, 'data', 'clean_shutdown'))).toBe(true);
  }, 30000);
});
