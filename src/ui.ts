const useColor = process.stdout.isTTY && !process.env.NO_COLOR;

const wrap = (code: string) => (s: string) => (useColor ? `\x1b[${code}m${s}\x1b[0m` : s);

export const c = {
  bold: wrap('1'),
  dim: wrap('2'),
  red: wrap('31'),
  green: wrap('32'),
  yellow: wrap('33'),
  blue: wrap('34'),
  magenta: wrap('35'),
  cyan: wrap('36'),
};

const agentColors = [c.magenta, c.cyan, c.blue, c.yellow, c.green];
const assigned = new Map<string, (s: string) => string>();

export function agentTag(name: string): string {
  let color = assigned.get(name);
  if (!color) {
    color = name === 'claude' ? c.magenta : name === 'codex' ? c.cyan : name === 'deepseek' ? c.blue : name === 'gemini' ? c.green : agentColors[assigned.size % agentColors.length];
    assigned.set(name, color);
  }
  return color(`[${name}]`);
}

export function oneLine(s: string, max = 160): string {
  const flat = s.replace(/\s+/g, ' ').trim();
  return flat.length > max ? flat.slice(0, max - 1) + '…' : flat;
}

export function info(msg: string): void {
  console.log(c.dim('›') + ' ' + msg);
}

export function ok(msg: string): void {
  console.log(c.green('✔') + ' ' + msg);
}

export function warn(msg: string): void {
  console.log(c.yellow('!') + ' ' + msg);
}

export function fail(msg: string): void {
  console.error(c.red('✖') + ' ' + msg);
}

export function heading(msg: string): void {
  console.log('\n' + c.bold(msg));
}

export function statusColor(status: string): string {
  switch (status) {
    case 'ready':
      return c.green(status);
    case 'running':
      return c.yellow(status);
    case 'failed':
    case 'rejected':
      return c.red(status);
    case 'merged':
      return c.dim(status);
    default:
      return status;
  }
}
