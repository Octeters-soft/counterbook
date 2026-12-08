// SPDX-License-Identifier: MIT
import type { Logger } from './plugin.js';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error' | 'silent';

const order: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40, silent: 99 };

export function consoleLogger(
  level: LogLevel = 'info',
  bindings: Record<string, unknown> = {},
): Logger {
  const write = (lvl: Exclude<LogLevel, 'silent'>, message: string, data?: object) => {
    if (order[lvl] < order[level]) return;
    const line = JSON.stringify({
      level: lvl,
      time: new Date().toISOString(),
      message,
      ...bindings,
      ...data,
    });
    if (lvl === 'error' || lvl === 'warn') console.error(line);
    else console.log(line);
  };
  return {
    debug: (m, d) => {
      write('debug', m, d);
    },
    info: (m, d) => {
      write('info', m, d);
    },
    warn: (m, d) => {
      write('warn', m, d);
    },
    error: (m, d) => {
      write('error', m, d);
    },
    child: (b) => consoleLogger(level, { ...bindings, ...b }),
  };
}
